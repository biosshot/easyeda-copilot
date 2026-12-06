# Workflow

Every stage can start and finish independently.

```text
SCOPE -> SELECT INSTANCE -> OPEN DOCUMENT -> INSPECT -> MUTATE -> WAIT -> VERIFY -> DECIDE -> STOP
```

- Reuse known project and document IDs. Do not repeat unchanged discovery calls.
- Prefer coherent batched mutations, but split work when an intermediate check reduces risk.
- Call `sync_current_document` only when the editor state is stale; it saves, closes, and reopens the document.
- Use `cancel_operation` only when pending work is obsolete.
- After the stage's verification, choose `keep`, a focused repair, or checkpoint restore under [recovery](recovery.md). Report the decision.

The standard Copilot tools and DSL remain the starting point. [File Source editing](execution/file-source.md) through `execute_js` is also available for a scoped change; it is an alternative, not a required stage or a prohibited method. It uses the same document identification, checkpoint and stage-verification workflow.

## Full project

Use this composition only when the user requests a complete schematic-to-PCB workflow:

1. Read the project tree and plan functional schematic pages.
2. Create, name, and populate each requested page.
3. Beautify completed or structurally changed pages and perform [schematic verification](schematic/verification.md).
4. Create or open the linked BOARD and PCB documents. If both are missing, create the PCB first, then create the BOARD with the schematic UUID and returned PCB UUID. Reuse existing documents instead of duplicating them.
5. Open the target PCB when synchronization is needed, list the changes with `import_pcb_changes({ dry_run: true })`, then call `import_pcb_changes`.
6. **Stop**, unless `auto_apply` was used or the result reports `alreadyInSync: true`. Tell the user that EasyEDA opened an import dialog and ask them to confirm it. Continue only after the user confirms completion. Use `auto_apply: true` only when the user authorized synchronization; it clicks Apply Changes and can be irreversible. Continue only if `applyClicked` and `dialogClosed` are true; otherwise follow the returned `message`.
7. Call `get_schematic_groups({ get_full_schematic_groups: true })`, then call `get_schematic({ get_full_schematic: true })` once. Use the suggested groups and direct pin connections to seed functional blocks and local passive ownership, then confirm them against the complete connectivity. Reopen the target PCB and derive a provisional placement-and-routing plan: logical signal paths, power flow, thermal needs, layer/via strategy, escape directions, and routing corridors. Then select the placement preservation mode.
8. If mechanics are affected, run the mechanical preview and obtain user approval.
9. If a functional block's quality is uncertain, first use `solver({ previewBlock: "name" })` and inspect its image and diagnostics. It runs the complete local search with or without `localLayout`, without packing the board, and returns no assembly `layoutId`. Remove `previewBlock`, run full placement and perform [placement verification](pcb-layout/verification.md), including pad-level proximity and routing feasibility. Obtain final placement approval under the placement guide's authorization rules, then assemble the final `layoutId`.
10. Verify the live placement. Correct clear local defects autonomously, preserving the accepted placement elsewhere and following the [iteration loop](pcb-layout/instructions.md#iterative-local-corrections). Use [execute_js](execution/instructions.md) when a local move or block arrangement is clearly simpler to express directly or the DSL cannot achieve it. Continue while measurable improvements justify further work.
11. Plan layer count, DRC rules, critical circuits and their return paths for the whole board. Follow the [routing strategy](pcb-routing/instructions.md#plan-globally-route-in-manageable-transactions) to choose a complete single-call attempt or scoped passes. Use pours for ordinary ground connections, provide required critical return segments with their circuits, and repair remaining GND connections only after verifying the fill and trying appropriate pour/via corrections. If placement is the bottleneck, return to placement within the requested scope instead of repeating the same routing attempt.
12. Perform [routing verification](pcb-routing/verification.md) after final ground completion, including whole-board connectivity, actual filled copper, differential-pair geometry and current native DRC. Stop at the requested boundary.

If the user requests only one stage, start there and do not perform later stages.

## Create a linked BOARD and PCB

Use exact UUIDs returned by the tools:

```text
create_doc({ doc: { doc_type: "pcb", board_name: "MainBoard" } }) -> PCB_UUID
create_doc({ doc: { doc_type: "board", schematic_uuid: SCHEMATIC_UUID, pcb_uuid: PCB_UUID } })
get_current_project_info() -> verify the BOARD links both documents
```

If a suitable PCB or BOARD already exists, link or reuse it rather than creating another one. BOARD is the project relation; open the PCB document itself before placement, inspection, or routing.
