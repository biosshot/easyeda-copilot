# Managed operation results

MCP annotations describe effects on the connected EasyEDA project and session selection. Read-only inspection/search/preview tools and checkpoint snapshots have `readOnlyHint: true`; document edits, checkpoint restoration and arbitrary JavaScript have `readOnlyHint: false`. Saving a checkpoint does not edit the document, but creates a snapshot and may prune older snapshots. Annotations are hints, not permissions or guarantees of rollback.

Managed mutations are `extract_circuit_on_current_page`, `beautify_schematic_on_current_page`, `assemble_pcb_layout_on_current_pcbdoc`, `annotate_designators`, `edit_schematic`, `edit_pcb`, and `execute_js`. They wait up to **50 seconds** initially. A quick result keeps its normal fields and adds `operation_id`; a slower call returns `status: "running"` and `operation_id`. Use `wait_operation` for the final result. The ID is returned even for quick successful completion. Input errors before registration have no operation ID.

`save_checkpoint_for_current_page` and `restore_checkpoint_for_current_page` remain direct commands: they return their normal result without `operation_id`. Restoring changes the document, but its short, reversible action does not use Operation Manager. MCP request cancellation applies directly to these commands.

`extract_circuit_on_current_page` changes only the current schematic page; it is not an extraction/read tool. `component_search` only searches the component catalog and has no current-page mutation. Beautify also operates on the current schematic page. `annotate_designators` retains its existing multi-page scope. `edit_schematic` changes only the current schematic page. `edit_pcb` changes only the open PCB, or the PCB given by `document_uuid`.

`run_pcb_analysis` uses the `pcb-analysis:` operation kind. It captures and analyzes the selected PCB without modifying it. Only one PCB analysis can run per MCP process. Terminal results include scenario status, diagnostics and local JSON and PNG paths.

`run_pcb_router_dsl` is already managed and defaults to a 50-second initial wait; read-only `make_pcb_layout` keeps its configurable initial wait. Document management (`open_document`, `save_doc`, `sync_current_document`, `modify_name`, `create_doc`, `delete_doc`), instance selection and the native import dialog (`import_pcb_changes`) remain direct commands. `apply_operation` reuses an existing operation and waits up to 50 seconds rather than creating another job.

Cancelling an initial MCP request or `wait_operation` stops only that wait after the operation has registered. Use `list_operations` to recover IDs after an interrupted initial wait; it returns tool/kind, status, stage and target metadata for active and retained operations. Use `cancel_operation` to request cancellation of the operation itself. Cancellation remains cooperative at every stage, including application; it is not deferred until assembly finishes. Native actions may outlive cancellation. Do not retry or restore while the outcome is unknown.

Operations are bound to their original EasyEDA instance and document. Open the original document before application or retry; a different active document is rejected. Concurrent application calls share one execution, and the document resource remains reserved during application. Routing application has its own 300-second command budget, independent of time spent waiting or routing. Automatic schematic/PCB assembly and routing results include `checkpointId`.

Use the exact `operation_id` returned by the tool, in the same MCP process. IDs and prepared results are held in memory; restarting the server loses them. Finished operations may be evicted after newer operations accumulate.

| Response | Next action |
|---|---|
| `status: "running"` | Call `wait_operation({ operation_id, wait_ms: 30000 })`. Repeat while running. Do not submit the same job again. |
| Placement returns a final `layoutId` | Inspect the preview and diagnostics; assemble only the approved final layout. A mechanical preview is never assembled. |
| Router returns `status: "complete"` or `"partial"`, `applied: true` | Copper is already applied. Read `routing`, `drc`, and `diagnostics`; verify the requested scope. `partial` can be useful but is not full-board completion. |
| `cancel_operation` returns `"cancel_requested"` | Cancellation is pending. Wait for the terminal cancellation result, then inspect the PCB before another mutation. Cancellation is not rollback. |
| Calculation completed but applying its prepared result failed | Establish that application has finished, inspect the current document, then use `apply_operation` only when replaying that saved result is still valid for this document. |
| `apply_operation` returns `"applied"` or `"already_applied"` | Inspect `apply_result` and current PCB checks. It does not rerun calculation. A later `wait_operation` may still report the original application error. |
| MCP error / `isError: true` | Read the message. Failed and cancelled operations are reported as errors, not necessarily JSON status objects. A failure may occur after edits; inspect before retrying. |
| `Operation not found` | Check the ID and MCP process. After a restart or eviction, inspect actual document state before deciding to calculate again. |

`wait_ms` (1,000–55,000 ms) controls how long a call waits for a reply, not the total calculation time. Keep the target document open throughout the operation. Avoid competing mutations, including from another MCP client.

## Page leases (several agents)

Several MCP clients can share one EasyEDA: the first MCP process owns the local bridge and later ones join it as proxies. A page lease lets one of them claim a document so the others cannot change it underneath.

- `lock_page({ document_uuid?, ttl_s?, reason })` leases a schematic page or PCB. `document_uuid` defaults to the active document of the selected instance. `ttl_s` defaults to 600 and is at most 3600. Calling it again renews your lease and updates its reason.
- `unlock_page({ document_uuid? })` releases your lease. It returns `released: false` when there was none. Another agent's lease is reported as `page_locked` and kept.
- `list_page_locks()` lists every lease on the bridge with holder, reason and expiry. `mine: true` marks your own.

The holder is one MCP process. It is identified by a random client ID chosen at start-up and by the MCP client name from the initialize handshake. A lease ends on `unlock_page`, when it expires, or when its MCP process disconnects from the bridge owner.

While another client holds a lease, these requests from other clients are refused at once and never reach the editor queue: managed mutations, `execute_js`, `restore_checkpoint_for_current_page`, router application, `import_pcb_changes`, `delete_doc` and `modify_name` on that document. `annotate_designators` changes every page, so any lease held by another client on the instance refuses it. Reads, checkpoint saves, `open_document`, `save_doc`, `sync_current_document` and `create_doc` are always allowed. The refusal is a tool error whose text is JSON:

```json
{ "error": "page_locked", "document_uuid": "…", "instance_id": "…",
  "locked_by": { "client_id": "…", "client_name": "claude-code" },
  "reason": "rewiring the clock section", "expires_at": "2026-11-20T12:00:00.000Z", "message": "…" }
```

Managed mutations check before any calculation; if a lease appears while one is running, it is refused at the edit and returns the same error with its `operation_id`. Do not retry the edit until the lease is gone. Local SDK sessions pass through the same broker. Every SDK call is an `execute-js` request, reads included, so a session on a page leased by another client is refused completely; the `SdkError` carries that JSON and the session stays usable. To use the SDK on a page you lease, pass your lease's `locked_by.client_id` as `connect({ clientId })` (Python `client_id`); see the [local SDK](execution/local-sdk.md#lifetime-and-failures). A lease taken through `easyeda-copilot-cli` lasts as long as that CLI daemon.

Enforcement details and limits:

- The owner bridge enforces leases on every request it routes, including requests from SDK sessions and from older proxies, which count as anonymous clients.
- Most commands act on the active tab. When a lease held by another client exists on the instance, the bridge first asks the editor which document is active and pins the command to it, so a tab switch in between is rejected. That question waits in the editor's command queue like any other command, so a refusal can arrive only after another agent's long command finishes. If the active document cannot be determined, the mutation is refused. Without leases, the editor receives exactly the same requests as before. A proxy process adds one lease lookup at the bridge owner before each managed mutation or routing run.
- Leases are cooperative. `execute_js` code is checked against its target document only; code that edits other pages through the API is not detected. Deleting or renaming a whole schematic, or a board by `board_name`, does not check the leases of its pages.
- Leases live in memory in the bridge owner. If the owner process exits, the surviving processes elect a new owner and re-take their own unexpired leases. Until a holder has done so, mutations from other clients are not blocked. If the owner process's own MCP client disconnects while the process keeps serving as broker, that client's leases are released.
- Mixed versions: an owner from an older release does not support leases. `lock_page` then fails with a clear error and nothing is enforced; restart all MCP clients on the same version.

When an editor command times out, or the editor reports a full command queue, the bridge owner adds how many earlier requests to that window were still pending and how many came from other MCP clients. Treat this as an approximate queue position.

While routing is running, `wait_operation` includes `progress` when a router log is available: `log_file`, `updated_at`, and up to 10 recent `log_tail` lines. Read this tail to follow the current stage, ongoing work and remaining connections when the engine reports them. There is no separate guaranteed percentage or remaining-count field; do not infer one from elapsed time. Missing or unchanged log output is not proof of failure. Read a specific log section only when needed for diagnosis; do not repeatedly dump the full log or cancel a job solely because one wait interval produced no new lines.

Router completion describes the selected routing scope. It does not prove whole-board connectivity or native DRC success. `drc: "passed"` is the returned native check; `"failed"` requires reviewing violations (with `drc_summary`), `"unavailable"` means the copper was applied but native DRC failed or timed out (`drc_error`), and `"not-run"` is missing evidence. Inspect `artifacts_directory` when diagnostics or net names are omitted from the compact response; read selected fields from `routing-result.json` rather than dumping it.

MCP `execute_js` is a managed mutation because arbitrary code can edit the document. Its script budget ends 2 seconds before the 60-second bridge deadline, so a timeout still returns a structured reply; the initial wait is 50 seconds. The local Node/Python SDK has its own direct-call lifecycle and does not return MCP operation IDs. A finished `execute_js` operation whose script was still running at its timeout stays open for news: each `wait_operation` keeps asking the editor until the script finishes or `wait_ms` ends and, once it has finished, replaces the result with the late one (`completed_after_timeout: true`). Until then `wait_operation` returns the provisional result with `awaiting_late_result: true`, and `list_operations` marks such operations the same way. An `execute_js` started with `background: true` works the same way from the start: it completes at once with `still_running.background`, does not hold the document for other operations, and `cancel_operation` on it revokes the script's `eda` ([background runs](execution/instructions.md#background-runs)). Such operations are kept after finished ones when old operations are dropped. For unknown outcomes follow [execution recovery](execution/instructions.md#errors-and-timeout).
