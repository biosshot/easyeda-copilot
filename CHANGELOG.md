# Changelog

## Unreleased

### Schematic editing

- Add `edit_schematic`: a batch of native edits on one schematic page in one checkpoint, all or nothing. Ops are `move`, `move_by`, `rotate`, `delete` (parts, wires, net flags, net ports, texts by id or exact content), `wire` (orthogonal, one segment per native call), `flag` (power or ground, optional stub wire), `port`, `no_connect`, `label`, `set_net`, `set_prop` (designator, value, DNP, part numbers, properties), `page_size` and `add`. Pins are addressed as `U4.12` or `U4.REF_SEL`. Every op is validated before anything changes; `dry_run` returns the resolved plan; ops can come from a JSON file with `file_path`, and `document_uuid` addresses a page that is not the active tab. Any failure restores the checkpoint and names the failed op. Net flags and ports, which the native modify refuses, are moved and turned by recreating them. Covers deleting text and placing net symbols (#86).
- `label` draws a stub from a pin, names it and reads the name back. A left stub defaults to twice the text width, because EasyEDA starts a wire's net text at the wire's midpoint. `set_net` renames the net of a flag or port (optionally with a new kind or direction) or names a wire.
- `add` places a library part by LCSC number or device id (`library_uuid: "lcsc"` or `"system"` maps to the system library), clears the no-connect markers it arrives with and returns its pins. `unit` (a sub-part name or `".N"`) places one unit of a multi-unit device, checked against the library's sub-parts and read back; several units of one device can share a designator, each unit once, also across batches.
- `wire` checks its path against every part pin. A corner or segment that would cross another pin takes the other corner order (with a warning) or is refused, instead of shorting the pin.
- A flag or port on a pin connects only through the zero-length wire EasyEDA adds under it. That wire is never deleted; flag and port ops warn when it is missing, when a moved flag or port lands on no wire or pin, and when a moved one leaves its old wire behind with no symbol on it.
- `rotate` and `add` treat rotation as the value EasyEDA reads back and verify every write. EasyEDA's create calls turn 90 and 270 the other way from `modify`, so a new part is corrected once; any other mismatch, or a mirror that does not stick, fails the batch. Results include `rotations` and `placed[].rotation`.
- `set_prop` writes part numbers to the component state fields and reads them back; `page_size` reads the sheet size back. `delete` accepts the wire run ids (`id#k`) that `get_schematic` geometry returns.
- A pin reference that matches several pins with the same number is refused with their positions, asking for `[x, y]` (wire end) or `at` (flag, port).
- A failed `delete` no longer has its automatic rollback refused because of the zero-length wires its own flags and ports took with them. A delete counts as done once `get(id)` no longer finds the target, even while `getAllPrimitiveId()` still lists it (EasyEDA can keep a stale list after a quick run of deletes). A target still found after three delete calls is re-read for about 2 s more before the op fails.

### Schematic reads and checks

- `get_schematic` takes `include_geometry: true` (and an optional `region`) and returns the page as SchematicScene v1 (`shared/types/schematic-scene.ts`): parts with boxes and absolute pin coordinates, nets, no-connect flags and pin sides; wire polylines with nets; power and ground flags, net ports and net labels; designator, value, attribute and free-text boxes; the sheet frame and title block. Boxes come from the native `getPrimitivesBBox` when it returns a plausible one, otherwise they are estimated. `warnings` list estimated boxes, flags touching a pin with no wire under them, zero-length wires with no symbol, wires on no-connect pins and pins off the integer grid. A failed read gives a partial scene with `warnings` instead of an error. Without `include_geometry` the output is unchanged.
- `get_schematic({ netlist: true })` returns a project netlist digest, also with a PCB tab active (the linked schematic is opened for the export and the tab restored). `save` writes it to a file; `compare_to` diffs a saved digest with the current one by which pins share a net, so renumbered automatic nets count as no change.
- When every netlist export fails, `get_schematic` takes pin nets from the page's wires, flags and ports (`$geo<n>` for unnamed nets) and says so in `warnings`, instead of failing. A flag or port joins its pin through the zero-length wire under it. Extract, beautify and `make_pcb_layout` still need a netlist. "Failed export netlist" carries the native error, and the export falls back to the EasyEDA format.
- `get_schematic` with `get_full_schematic`, `get_schematic_groups` with `get_full_schematic_groups` and `make_pcb_layout` export the project netlist once per read instead of once per page.
- New `check_schematic_drc` tool: runs EasyEDA's schematic DRC without its panel and returns the counts per type with a `pass`, `warnings` or `errors` status, or `unknown` when a row cannot be read (never a pass). It takes `document_uuid` or the pin and works from a schematic page or its linked PCB. EasyEDA supplies counts only, no messages.
- `component_search` resolves an LCSC part number (`C…`) that the keyword search misses through the library (`match: "lcsc_code"`), or adds a hint when it cannot.
- The unused-symbol sweep after removing components reads each symbol on its own, so one unreadable id no longer stops the cleanup.

### PCB reads

- `get_current_pcb({ include_geometry: true })` writes a per-primitive dump of the PCB to a JSON file and returns `saved_to` with counts: tracks, non-copper lines, arcs, vias, parts with bbox and pads, free pads, pours, fills, rule regions, the board outline and every other polyline (silkscreen, document and the like), all with primitive ids, in mm in the native frame with native layer ids. `bbox`, `layers` and `nets` narrow it. A native read that fails leaves its section empty with a warning naming the call. The new `geometry_dump.py` example turns the dump into a `copper_check.py` snapshot and carries the dump's warnings through to the result.
- `get_pcb_drc_rules`, `check_pcb_drc`, `inspect_net`, `inspect_component`, `get_current_pcb`, `get_pcb_stack_layers` and `preview_pcb` accept `document_uuid`. They act on that PCB or on the active tab, and ignore a `pin_document` pin.
- `check_pcb_drc` rows carry `pos` in mm, `obj_type`, `min_distance` and `should_be` when EasyEDA supplies them; nested native findings are no longer dropped. A `bbox` input filters findings by position, and `all_rows_file` writes every finding to a JSON file.
- `check_pcb_drc`, `inspect_net` and the DRC after routing share one native DRC run per PCB. A call waits at most `wait_s` (default 45 s, at most 120 s) and returns `status: "done"`, `"running"` (call again to collect the same run) or `"aborted"` (the check hung; the reply names the recovery steps). A call never starts a second native check while one is running, `sync_current_document` forgets the run (the recovery step for a hung check), and a finished result is not served after 3 minutes. **The reply is now an object with `status`, not a bare category array.**
- `get_current_pcb` and `inspect_component` report each component's `x` and `y` to 0.0001 mm (they were rounded to 0.1 mm), `rotate` and `primitive_id`; `inspect_component` adds its `bbox` in mm and `pad_positions`.
- `get_pcb_component_sizes` lists components it could not size (`unresolved`) and designators missing from the schematic.
- `get_pcb_stack_layers` reports each layer's `inactive_transparency` and warns when the multi-layer or hole layer is fully transparent, which hides vias and holes.
- `preview_pcb` renders a PCB that has no board outline, framed on its copper and parts, with a note.
- Pad hole offsets from `pcb_PrimitivePad` are read as mil, like the hole size; they were scaled ten times too far. The Node and Python SDK unit tables gain the 10-mil hole scale and the DRC position scale.
- The `check_pcb_drc` docs warn that connection counts are stale until the PCB is synced, that a ratline end is not a violation location, and that every pour new vias cross must be rebuilt.

### PCB editing

- Add `edit_pcb`: a batch of native PCB edits in one checkpoint, all or nothing, in mm in the native frame (Y up). Ops are `track` (copper, one native line per segment), `via`, `polyline` (silkscreen, outline, document and other non-copper layers), `delete` (tracks, arcs, vias and polylines by id; parts and footprint pads and vias are refused), `set_track`, `set_via`, `set_polyline` and `place` (move, turn or flip a part; returns its read-back pose and pads in mm). Every op is validated first; `dry_run` returns the plan. Every write is read back, so tracks EasyEDA merges or splits are reported as `created`, `changed` and `deleted` ids, and a delete that returns true without deleting fails. A track merged into copper of another width gives a warning; a `set_track` width that reads back more than 1 mil off fails the op. A failure rolls back through the guarded rollback, names the failed op and appends what the restore read-back reports. Takes `document_uuid` (a PCB) but not the `pin_document` pin. Pours are not refilled.

### PCB routing

- `run_pcb_router_dsl` cleanup removes only routing copper (tracks, arcs, fills and polylines on copper layers). Silkscreen, document and mechanical graphics, keep-out and rule regions, and footprint pad vias are kept. Every delete is read back; a delete EasyEDA reports as done but does not perform fails the transaction. A `clearRouting(...)` cleanup reports what it deleted in `copper.cleared`.
- Routed copper that breaks the effective rules (forbidden layers, narrow tracks, small vias, or the router's own diagnostics) is refused before anything is written, unless `apply_rule_violations: true` is passed; applied violations are listed in `rule_violations_applied`.
- Track points are normalised to EasyEDA's resolution and near-duplicate vertices are merged (`copper.segments_dropped`); a create failure names the track, net, layer and segment.
- Applied copper is kept when native DRC fails or does not finish in time (`drc: "unavailable"` with `drc_error`). `drc_summary` gives `violation_count`, `by_category` and the first rows that name routed or still-open nets.
- A PCB without a board outline gives a clear "no board outline" error.
- The docs explain `KRT_FIXED_COPPER_CHANGED`, that `runRouting()` refuses rules weaker than the board DRC (use `runAll()`), and list native PCB write traps. The Shapely examples grow filled pour rings to the real copper edge and add offline copper checks (connectivity islands, clearance including region overrides, hole clearances, same-net seams).

### PCB changes import

- `import_pcb_changes` takes `dry_run: true`: it opens the Import Changes dialog, reads its change rows (`group|action|object|before|after|ticked`, for example `C1|Add Component|C1|-|C1|true`), closes it with Cancel and imports nothing. It returns the rows, the groups, whether "Contains Design Rules" is ticked and a `verdict` checked against `allow` (regular expressions every row must match) and `expect_count`. No dialog is reported as `status: "no_dialog"`, never as zero rows. `dry_run` and `auto_apply` cannot be combined, and unknown keys are refused, so a misspelt `dry_run` never starts a real import.
- Opening the dialog can still change the PCB: EasyEDA 3.2 fills an empty "Unique ID" on PCB components even when the dialog is cancelled. The dry run compares the PCB source before and after and reports a difference as `source_changed` with a note; restoring a checkpoint saved before the dry run undoes it.

### Checkpoints and rollback

- Automatic rollback after a failed operation no longer wipes changes made on the page by someone else since the checkpoint. Before restoring, the checkpoint is compared record by record with the current page; changes outside the failed operation's own records make the rollback refuse and leave the page untouched, ending the error with `ROLLBACK_REFUSED {...,"checkpointId":...}` so the agent can restore explicitly. Unknown record formats refuse rather than restore.
- Automatic rollback always restores by explicit checkpoint ID instead of the last checkpoint taken. `restore_checkpoint_for_current_page` remains an unguarded, explicit restore, and now refuses unknown keys (a misspelt `checkpoint_id` used to restore the newest checkpoint).
- The restore read-back names what still differs (`restore_mismatch`, or `restore_check_error` when the read-back failed), in the restore result and at the end of every automatically rolled-back error. Rewrites EasyEDA makes whenever it loads a source (key order, layer colours, default rule entries, the `zIndex` of schematic attributes, which loading rewrites) do not count as a difference.
- PCB checkpoints keep the PCB's region rules. When a restore loses region rule fields (EasyEDA Pro 3.2 keeps them in the region's `RULE_SELECTOR` record), they are written back with `overwriteRegionRules` and `region_rules_reapplied` reports the outcome. A restore that writes region rule assignments returns `region_rules_warning`, because EasyEDA can still drop them at the next save. Nothing is compared or written after a tab switch.
- Repeated read-only `execute_js` calls on an unchanged document reuse the newest stored checkpoint instead of storing a new one each time. New checkpoints store a fingerprint that leaves out the page header fields EasyEDA rewrites on every read.

### Multiple agents

- `document_uuid` on `get_schematic`, `get_schematic_groups`, `extract_circuit_on_current_page`, `beautify_schematic_on_current_page`, `annotate_designators`, `execute_js`, `save_doc` and the checkpoint tools. Within one queued command the extension opens that document, checks its type, runs the command and returns to the previous tab, so another agent's tab switch no longer redirects a request. An extension that does not support this rejects the command instead of reading the active tab. `pin_document` sets a per-MCP-process default. Without `document_uuid` or a pin, behaviour is unchanged.
- Page leases: `lock_page`, `unlock_page` and `list_page_locks`. The bridge owner keeps the leases, so every MCP process and SDK session on it sees them. While another client holds a lease, edits to that document are refused at once with a structured `page_locked` error naming the holder, reason and expiry. This covers managed mutations, `execute_js`, checkpoint restore, router application, PCB import, document delete and rename, and project-wide annotation. Reads stay allowed. Leases expire after `ttl_s` (default 600 s, at most 3600 s) and end when the holding process disconnects. The Node.js and Python SDK `connect` accept `clientId` / `client_id` to act as an agent's lease holder.
- Bridge timeouts and "command queue is full" errors say how many earlier requests to the same EasyEDA window were still pending, and how many came from other MCP clients.

### JavaScript execution

- `execute_js` returns the script's console output as `logs: [{level, text}]`, also on errors and timeouts (at most 200 entries or 32 KiB; `logs_omitted` counts the rest and `logs_artifact` holds all of them). The global `console` is never replaced.
- A timeout reports its phase (`checkpoint`, `execute` or `serialize`), the checkpoint and the logs so far. If the script was still running, a later `wait_operation` returns the real late outcome (`completed_after_timeout: true`); `wait_operation` keeps polling until `wait_ms` ends.
- `background: true` runs a long read-only script after the usual checkpoint and returns at once with `still_running`. `wait_operation` collects its result and logs, and `cancel_operation` revokes its `eda` so its next call fails. It runs on the active tab only.
- `input_files` values can be a bare absolute path, and `encoding: "json"` parses the file on the MCP host; malformed JSON fails before any checkpoint, naming the input.
- Artifacts with a generic MIME type are recognised as PDF, PNG, JPEG or zip by their signature. A binary value nested inside the result is reported with its path.
- Errors after a timeout or cancellation revoked `eda` say so (`revoked: true`) instead of a bare TypeError, and a script that fails on `undefined` while reading a missing input gets a hint.
- The extension answers `execute_js` status queries before the command queue. Short settle delays and write loops wait through a MessageChannel tick that EasyEDA does not throttle in a background window.
- The docs list the runtime rules (throttled timers, shared `globalThis`, enums not defined inside `execute_js`) and the schematic and PCB API traps for hand-written scripts.

### Other fixes

- `modify_name` checks a page rename against the project tree, polling while the tree lags. If the rename did not take, it saves the page and retries, then refreshes the parent schematic and retries. The result says whether it was `verified`, and `native_refused: true` when EasyEDA refused the rename.
- SIGINT and SIGTERM end a CLI daemon that `stop` left in broker-only mode.

### PCB fixes

- Clear only copper in `clearRouting(...)`. Tracks and zones are limited to copper layers and rule regions are no longer cleared as zones, so `clearRouting({ nets: "all" })` keeps rule regions and the lines, arcs, polylines and fills on silkscreen and other non-copper layers. Selected-net scopes clear the same copper as before.

### PCB changes import

- Report actual PCB component state before and after import instead of treating EasyEDA's early return value as proof of application. Add opt-in `auto_apply` dialog confirmation; default remains manual.

### PCB fixes

- Pass pad drills to the router. EasyEDA's autoroute JSON has no drill or plating data and exports a free NPTH pad as its copper dot only, so `run_pcb_router_dsl` could route a track through a tooling hole. The routing export now also reads drilled pads (not the full V2 capture) and sets `RoutingPad.hole` with EasyEDA's plating flag: KRT receives PTH pads as through-hole pads and NPTH pads as non-plated drills. Free pads and footprint pads are both read. A drill that matches no pad, a failed hole read (with its error) or an extension that returns no holes is reported as a warning. The EasyEDA WASM pass ignores holes until a router release adds them.

### Checkpoints

- Verify checkpoint restores. After `setDocumentSource` accepts the checkpoint, the extension reads the document back and compares it record by record, ignoring record order, tickets and regenerated `DOCHEAD` fields. A mismatch is written once more; if it persists, `restore_checkpoint_for_current_page` returns `restored: false` with `attempts` and `verification.difference` (missing, unexpected and changed records by type) instead of `restored: true`.

### PCB fixes

- Assemble layouts where they were placed on PCBs whose outline is not centered on (0, 0). Placement coordinates are relative to the outline's bounding-box center, but assembly wrote them as absolute EasyEDA positions, so every moved component, designator, pad and via landed offset by minus that center; with `preserve({ board: true })` they could end up off the kept outline. The extension now returns the center as `origin` with the existing placement, and the MCP keeps it with the layout and adds it to every assembled coordinate (pad hole offsets stay relative). A new outline therefore replaces an existing one in place. Without `origin` (older extensions) assembly stays around (0, 0).
- Write router rules into EasyEDA's Safe Spacing table cell by cell. Net, class, default and zone presets replaced every number in the table with one clearance, Board Outline and Hole rows included, so a run that only added a `diffPair` lowered the pair's board-outline clearance to the copper clearance, and the next routing run applied that edge clearance to the whole board. Track and via to copper now take `clearanceMm`, Board Outline to track and via takes `edgeClearanceMm`, and zone presets set only Copper/Plane Zone to copper; every other cell keeps its value. A table without row and column labels is left unchanged with an `EASYEDA_SAFE_SPACING_UNLABELLED` warning.

## 1.3.3 - 2026-11-24

### PCB preview

- Preserve native rounded-outline rotation and precision, and render centered, offset and polygon-pad drills. Correct preview rectangle/Bezier/arc parsing, retain small and nested copper cutouts, include through pads/vias on inner-layer previews and preserve polygon stroke widths.

### PCB analysis

- Add `run_pcb_analysis` as a beta for simple boards with supported geometry and explicit inputs. Physical accuracy has not been independently verified. The tool captures a read-only RoutingBoardV2 snapshot, runs as a cancellable background operation, and saves local JSON reports and PNG previews.

- Ship the `pcb-analysis` skill with example DC-to-thermal, channel and PI scenarios, status guidance and measured runtime and memory ranges.

### PCB analysis export

- Ignore the EasyEDA API phantom hole on TOP/BOTTOM `POLYGON` pads in V2, with a pad-specific diagnostic. Preserve raw capture evidence, multilayer pad drills and vias.
- Export native stitching vias (`SUTURE`) and resolve blind/buried via spans from the selected EasyEDA rule's start/end layers in V2. Preserve physical layer order and reject unresolved ranges without assuming a through connection; V1 is unchanged.
- Add opt-in RoutingBoard V2 export with native pads, holes, copper IDs and Pour/Poured/Fill evidence. `export_pcb_routing_board` saves the board, native capture and diagnostics for auditing. Existing V1 routing requests and preview reads retain their defaults; no routing or refill runs during V2 export. The release pins `eda-copilot-backend@0.5.0` and `eda-copilot-router@0.3.2`.

### Schematic groups

- Keep the designer's `PCB Block`, `PCB Module`, `PCB Attach` and `PCB Role` when `beautify_schematic_on_current_page` or source-path `replace_components` rebuilds a component; `block_name` only fills a missing `PCB Block`. `declaration_errors` entries now carry a stable `code` (with `component`, `block` or `property`), a conflicting block attribute stays omitted across pages and is listed in `conflicts`, and declaration read errors reach PCB validation even when no declared block remains.
- Declare PCB blocks with component properties: `PCB Block`, `PCB Module`, `PCB Attach` and `PCB Role`. Circuit assembly writes `PCB Block` from each component's `block_name` on both assembly paths, per instance and keeping other properties; a failed write is logged and never fails assembly or skips a component. `get_schematic_groups` returns `declared_blocks`, `declared_modules` and `declaration_errors` next to the heuristic groups, merging a block across pages in full mode; conflicting block attributes are reported and omitted, and a package whose sections are declared in different blocks is reported and left out of them. Copies of a component already on the page never inherit its PCB declarations. Without declarations the result is unchanged. PCB validation receives the declarations separately from heuristic groups, so declaration problems never mark those incomplete.

### PCB layout

- Honor explicit `PCB_LAYOUT_SUBTREE_WORKERS`, `PCB_BOARD_PACKER_THREADS` and `PCB_POST_PLACE_THREADS` values up to the number of logical cores instead of clamping them to the default. The default stays at half the logical cores, at most 8. Requires a backend that applies the same rule.

### PCB fixes

- Read `ARC`/`CARC` segments in board outlines and copper polygons as sweep angle plus end point and flatten them into points on the arc. The sweep angle was read as a coordinate, so outlines with rounded corners came back with stray points and diagonal edges in `get_current_pcb`, the preview and router regions such as `board()`.
### Schematic fixes

- Keep net ports, net flags and short-circuit flags that were already unconnected before `extract_circuit_on_current_page` ran. The final cleanup removed every short symbol on the page that touched no wire, including the designer's own unattached ports; it now only removes symbols that lost their connection during this assembly.

## 1.3.2 - 2026-10-16

### Schematic fixes

- Import each multipart device once per project and derive its section templates from that shared import, keeping Device and Symbol references consistent across sections. Reuse matching devices already present on the current page.
- Preserve component Unique IDs directly in the rebuilt document source during schematic beautification, including native seeds and cached clones.
- Preserve a removed component's Unique ID when it is recreated with the same base designator, including all sections of a multipart package.
- Correct standard drawing frames whose symbol name disagrees with their actual dimensions, then select and persist the smallest standard sheet that fits the beautified schematic. Keep custom frames and disabled automatic resizing unchanged.
- Allow cached multipart imports with explicit section names when library metadata is unavailable; continue validating names when metadata is available.

### Compatibility

- Keep existing MCP tool schemas and the legacy schematic assembly path unchanged. Retain backend 0.4.0 and router 0.3.2; publish MCP 1.3.2 with matching extension version metadata.

## 1.3.1 - 2026-10-14

### Compatibility and fixes

- Restore missing runtime APIs in the JLCEDA background sandbox before dependencies initialize, including abort handling, UUID generation and timers. Return MCP errors when command dispatch fails instead of leaving requests waiting for a timeout.
- Remove unused checkpoint secondary indexes, including the full document-content index, to prevent excessive IndexedDB/LevelDB growth.
- Normalize pad and hole rotations for PCB previews on EasyEDA versions newer than 3.2.149 while preserving the earlier radians convention.
- Lower the PCB preview cutout density threshold from 25% to 5% so valid copper clearance contours remain visible.
- Inherit board solder mask rules when creating placement and routing vias.
- Bound source schematic port creation and component commit waits to 20 seconds. Warn and retain named wires when a net symbol cannot be created, instead of aborting assembly.

### Dependencies

- Target `eda-copilot-backend` 0.4.0 for edition-aware component resolution and the updated placement tools. Retain the published `eda-copilot-router` 0.3.2 with its compatible Hybrid/KRT integration, routing DSL and documentation.

### Block placement

- Support backend block-only preview through `make_pcb_layout` with `solver({ previewBlock })`: return image paths, block coordinates and diagnostics without storing an assembly `layoutId`. Add `block.fixed` documentation and synchronized DSL declarations for precise whole-family positioning after ordinary local search. Both features work without `localLayout`; recommend a block preview when its quality is uncertain. Backend 0.4.0 supplies the updated implementation.

### PCB intent validation

- Add read-only `validate_pcb_dsl({ file })` to MCP and CLI, calling backend `validatePcbLayoutIntent` with the DSL file and the current schematic/PCB context read automatically from EasyEDA. Share input capture with `make_pcb_layout` and return English error/warning/info diagnostics without running placement.
- Include validation guidance and a pre-placement validation step in the generated skill.
- Always read full suggested schematic groups and direct-wire islands for PCB DSL validation, keeping the file-only LLM schema. Parse symbol-section and actual pin references locally into the backend's shared `PcbSchematicGroups` contract; do not forward the editor transport shape. Group/ownership differences and incomplete reads remain info; placement tools and schematic grouping itself are unchanged.

### JLCEDA compatibility

- Detect the connected edition with guarded `isJLCEDAProEdition()` and pass it explicitly to backend component, schematic and PCB resolution. Default missing metadata to international EasyEDA; keep concurrent instances separate.

### Release automation

- Wait for the tested npm version and SHA-512 integrity to become visible before publishing its MCP Registry entry.
- Retry temporary registry/network failures and npm propagation delays, verify the active published manifest, and reconcile already accepted writes without duplicating publication.
- Recover partially published releases from the original tag's CI archives after verifying all eight integration gates; preserve the tag and publish the full changelog as GitHub release notes.

## 1.3.0 - 2026-09-26

### CLI and local SDK

- Add `easyeda-copilot-cli` with daemon IDs, `start`, `status`, tool discovery, schema help, tool calls and `stop`/`stop --force`.
- Support omitted arguments as `{}`, JSON files, inline JSON and raw MCP responses. CLI daemons retain independent EasyEDA window selection and coexist with stdio MCP through the existing local bridge.
- Cancel abandoned CLI requests when their calling process closes; keep registered managed operations available for explicit recovery or cancellation.
- Add local standalone skill builds derived from the compiled MCP package and the same documentation: lightweight builds install production dependencies from npm, while optional bundled builds include platform-specific native dependencies.
- Give Node.js SDK connections one automatic checkpoint scope for the script, with an explicit opt-out. Explicit scopes can share that baseline, and closing the session releases the scope.
- Report extension/runtime version mismatches through CLI and MCP diagnostics, and limit optional version diagnostics to ten seconds so they cannot block a tool result indefinitely.

### MCP operations and editor execution

- Add explicit effect annotations to all exposed tools, distinguishing document mutations, read-only inspection, checkpoint snapshots and session selection.
- Run schematic extraction/beautification, PCB assembly, designator annotation and arbitrary JavaScript as discoverable managed mutations. Quick results include `operation_id`; slower calls return an operation that can be waited on.
- Add `list_operations` to recover IDs and target metadata after an interrupted initial wait. Retain `wait_operation`, `cancel_operation` and `apply_operation` for observing, cancelling or applying prepared work.
- Bind operations and application to their original EasyEDA instance and document; reject changes of target and share one application execution between concurrent callers.
- Separate cancellation of an MCP wait from cancellation of its registered operation. Propagate direct request aborts and timeouts to the matching editor command; use `cancel_operation` to stop managed work cooperatively.
- Unify MCP, CLI, SDK and extension command budgets: 120 seconds for ordinary commands, 300 seconds for long editor commands, 60 seconds for JavaScript and a 50-second initial managed-mutation wait.
- Bound the extension command queue, reject expired queued commands, release the queue after timeout and suppress late success replies from abandoned work.
- Add cancellation checks throughout schematic/PCB assembly, designator annotation and checkpoint saving to stop subsequent mutation steps after an abort.
- Keep checkpoint save/restore as direct commands and reuse the shared checkpoint and DRC handling paths.
- Rename `get_current_page_schematic_groups` to `get_schematic_groups`; current-page and full-schematic inspection use the same tool with `get_full_schematic_groups`.
- Refresh the connected project name and extension version in heartbeat metadata. Tolerate incomplete board-to-schematic/PCB links when reading project trees.

### Component libraries and symbol previews

- Accept library-qualified EasyEDA parts as `{ uuid, libraryUuid }` alongside legacy LCSC UUIDs, and expose library discovery through `library_list`.
- Preserve the original library reference on placed components and recover public device references from project-local device metadata when reading an existing design.
- Default omitted circuit modification lists to empty arrays or `null`, so callers can submit only the requested changes; synchronize MCP schemas with extension handling.
- Add automatic local PNG previews for components with ambiguous pin names. Skip single-pin parts, ordinary two-pin resistors, simple inductors/ferrites/fuses and components whose pin names are clear; capacitors are not exempt.
- Return preview file paths instead of attaching images to every search response. Report preview errors alongside the component without dropping the search result.
- Add `preview_component` for explicit symbol inspection, including multipart symbols. Move pin labels outside leads, separate vertical names from numbers, reserve room between columns and prevent PNG enlargement beyond symbol scale.

### Schematic assembly, ports and drawing sheets

- Preserve the base designator and section identity of multipart source components during assembly.
- Render per-connection `in`, `out` and `bi` net ports, preserve existing port styles during readback/reassembly and use bidirectional ports by default, with legacy fallback.
- Exclude net symbols from detached-component pin recovery and remove obsolete replacement short symbols that no longer have connections.
- Finalize source-assembled components after placement and preserve coordinate conventions for cached templates, including components whose source Y coordinate is zero.
- Force missing cross-page signal ports during extraction and beautification. Treat cross-page lookup as an optional hint so a lookup failure does not stop current-page assembly.
- Report unresolved port counts and actionable pin/net details, keep error messages bounded and tolerate schematic save failures without obscuring the assembly result.
- Beautify named-wire port stubs with consistent preferred lengths, label-dependent spacing, inward label alignment and short-stub/vertical fallbacks.
- Automatically choose the smallest standard drawing sheet that fits the layout inside its frame and title block, allowing both shrinking and growth. Preserve custom sheet sizes when they already fit.
- Respect cancellation while replacing a drawing sheet and avoid continuing assembly after a cancelled resize.
- Add an execution example for replacing a custom drawing sheet and update schematic/operation guidance for these workflows.

### PCB placement, backend and release validation

- Update the pinned `eda-copilot-backend` dependency from 0.2.0 to 0.3.5; retain `eda-copilot-router` 0.3.2.
- Include backend improvements to independent schematic block placement, deterministic refinement, long-link routing, short connectors, dense pin/wire-label clearance, resistor pull banks, passive ladders and power branches.
- Enable parallel PCB subtree placement and complete native Rust post-placement refinement, with one native call for the search and parallel candidate evaluation.
- Cap process/native placement concurrency at half available CPUs and at most eight workers; environment overrides can reduce concurrency.
- Adapt native refinement to component/pad complexity with a 3–16-pass limit and a cooperative 30-second budget, retaining the best completed placement.
- Hide Windows console windows for placement workers through backend 0.3.5.
- Align installed-package preview regressions with the selective-preview policy; run component preview and optional cross-page lookup tests in the mandatory MCP check.
- Keep the timeout regression fixture alive on Node 20 while its deliberately unresponsive version check waits for an unreferenced abort timer.
- Synchronize root, extension, MCP and registry metadata at 1.3.0 and verify published dependency versions, extension builds and isolated MCP installation before publication.

## 1.2.0 - 2026-09-19

- Use separately published backend and router packages, with native backend binaries and local dependency switching for development.
- Move the editor extension into its own workspace while retaining root build commands.
- Include the root README, changelog, logo and banner metadata in the packaged
  `.eext` archive for extension registries.
- Add checkpoint-backed `execute_js` with local input files and bounded tool-result artifacts.
- Add local Node.js and Python EasyEDA proxy SDKs with checkpoint scopes, unit helpers and Shapely geometry examples.
- Add named checkpoints without migrating existing checkpoint records.
- Add native PCB preview, compact net inspection and DRC output, routing progress, refill verification and conservative native pad-arc handling.
- Add compact read-only schematic group inspection for the current page or complete schematic, including multipart components, partial-result diagnostics and ground-island filtering.
- Add standalone SPICE simulation and DataSheets skills and adapt the EasyEDA API reference for Copilot.
- Verify packaged MCP installation, documentation and simulations across Windows, Linux and macOS with Node 20/24.
- Select native AGND/PGND symbols by net name, keep their cached templates separate, and handle missing ground pins safely.
- Reject document-specific MCP commands early when the required schematic or PCB document is not open.

## 1.1.9 - 2026-09-08

- Use native EasyEDA ground and power symbols, and native net ports in desktop mode, with consistent rotations when creating and cloning schematic components.
- Preserve global net names from flags and ports when reading schematics, including names absent from wire attributes.
- Refine the schematic modification guide and refresh the English, Russian, and Chinese documentation with new examples and demos.

## 1.1.8 - 2026-09-01

- Improved automatic PCB component placement and added `refineGroup` support for controlled post-placement refinement.
- Improved autorouting stability and integrated the npm-published Copilot Router, significantly expanding routing support with differential pairs, stackup-aware impedance-controlled traces, coplanar gaps, and matched-length groups.
- Added topology-aware schematic patterns for more consistent component placement and cleaner generated schematics.
- Expanded and refined the MCP skill documentation, improving the reliability and quality of schematic, PCB placement, routing, and general MCP workflows.
