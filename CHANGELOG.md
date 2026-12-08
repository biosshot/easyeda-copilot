# Changelog

## Unreleased

### Schematic

- Add `replace_component_device`. Swaps the device (symbol + footprint) of already-placed components while preserving position, rotation, mirror, designator, BOM/PCB flags and unique id, and moving connecting wires when a pin shifts slightly. Built on the `ComponentReplacer` already used by circuit assembly, so it inherits the same refusals: differing pin counts, no pin correspondence, or a pin outside coordinate tolerance leave the old component untouched. The PCB is intentionally not modified — a footprint change must go through `import_pcb_changes` and a human confirmation, because footprints with matching pad coordinates can still carry reversed pin numbering. See [docs/schematic/replace-component.md](mcp/docs/schematic/replace-component.md).

### MCP connection

- Report a missing `External Interactions` permission instead of failing silently. EasyEDA throws from `sys_WebSocket.register` while the permission is off; the error escaped the connection attempt, so the startup scan never armed its retry timer, logged nothing, and the first `Copilot -> MCP` click paused the half-started scan. The extension now logs the error once with a hint to enable `External Interactions` (and shows a toast when the scan is started from the menu), and keeps retrying, so it connects on its own once the permission is enabled.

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
