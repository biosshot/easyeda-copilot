# Projects and schematic pages

EasyEDA tools act on a connected project and the currently opened document, unless a schematic tool is given `document_uuid` (see [Address a page by UUID](#address-a-page-by-uuid)).

## Project selection

Use `get_all_projects` when the target project UUID is unknown. It returns an array of team nodes, each with nested `folders` and `projects`. Personal projects are represented by EasyEDA as a team too.

Project creation through `create_doc` is experimental because EasyEDA's underlying `createProject` API is beta. It creates a project but does not open it:

```json
{
  "doc": {
    "doc_type": "project",
    "project_friendly_name": "RP2040 Sensor Board",
    "project_name": "rp2040-sensor-board",
    "team_uuid": "OPTIONAL_TEAM_UUID",
    "folder_uuid": "OPTIONAL_FOLDER_UUID",
    "description": "Optional project description"
  }
}
```

Omit `project_name` to let EasyEDA generate it. Omit `team_uuid` for a personal project; `folder_uuid` and `description` are optional. To continue in the new project, explicitly call `open_document` with the returned UUID:

```json
{
  "project_uuid": "PROJECT_UUID"
}
```

Before switching projects, `open_document` saves every open schematic, PCB, and panel tab. The switch is aborted if any document cannot be saved. Use `save_doc` to save only the currently active document. After switching, wait for EasyEDA to finish and call `get_current_project_info`; do not assume that a document is open.

## Functional pages

New or substantially expanded schematics must be divided into functional pages such as `Power`, `MCU`, `USB`, `Sensors`, or `MotorDriver`.

- Keep one coherent subsystem on each page.
- Keep an IC with its local decoupling and closely related support components.
- Split a page when it contains independent functions or is no longer easy to understand.
- Do not create one page per small IC or passive network.
- Use stable, explicit signal names across pages. Do not add unused future signals.
- Do not silently reorganize a user's existing schematic during a small unrelated edit.

## Tools

1. If needed, use `get_all_projects` and `open_document({ project_uuid })` to select the project, then call `get_current_project_info` to find schematic and page UUIDs.
2. Use `create_doc({ doc: { doc_type: "schematic" } })` only when a schematic does not exist.
3. Use `create_doc({ doc: { doc_type: "schematic_page", schematic_uuid } })` for each additional functional page.
4. Give each page a short functional name with `modify_name`. Check `verified`. EasyEDA can refuse to rename a page it just created for a while (`native_refused: true`, the native rename returns false even after a save) and accept the same rename later. Carry on with the page by its UUID, and call `modify_name` again later or rename it in the project tree.
5. Call `open_document` with the target page UUID before reading or modifying it, or pass that UUID as `document_uuid` to each schematic tool (or `pin_document` it once).

`delete_doc` is destructive. Use it only when deletion is explicitly requested and the exact target was verified.

## Address a page by UUID

Another agent or the user can switch the active tab between two of your calls. A tool without `document_uuid` then reads or edits whatever page is active. To stay on your page, address it:

- Pass `document_uuid` to `get_schematic`, `get_schematic_groups`, `extract_circuit_on_current_page`, `beautify_schematic_on_current_page`, `annotate_designators`, `execute_js`, `save_checkpoint_for_current_page`, `restore_checkpoint_for_current_page` or `check_schematic_drc`.
- Or call `pin_document({ document_uuid })` once. Those tools then use the pinned document when `document_uuid` is omitted; an explicit `document_uuid` still wins. `pin_document({ document_uuid: null })` unpins. The pin belongs to this MCP process, is checked against the open project, and is cleared by `select_easyeda_instance` choosing another window. PCB tools, `open_document` and `list_checkpoints` ignore it.
- PCB read tools (`get_current_pcb`, `check_pcb_drc`, `inspect_net`, `inspect_component`, `preview_pcb`, `get_pcb_stack_layers`, `get_pcb_drc_rules`) take a PCB UUID as `document_uuid`, but never the pin: without `document_uuid` they read the active tab. `sync_current_document` has no `document_uuid`; make the PCB active with `open_document` first.

For one command, EasyEDA opens the document, waits up to 5 seconds until it is active, checks its type, runs the command and returns to the previous tab. This happens inside one slot of the editor's serial command queue, so no other agent's command runs in between. Managed operations (extract, beautify, annotate, `execute_js`) lock and check that document instead of the active tab, and each of their EasyEDA requests switches separately.

- The user sees the tab switch briefly. A tab opened this way stays open; Copilot never closes tabs, because closing discards unsaved edits.
- Use a schematic **page** UUID for page tools. A schematic UUID, a PCB UUID for a page tool, or a UUID from another project fails with an error naming the document; nothing runs.
- With `get_full_schematic` or `get_full_schematic_groups`, any page of the schematic selects which schematic is read. `annotate_designators` and `check_schematic_drc` also accept a linked PCB.
- If a command times out or is cancelled, EasyEDA stays on the addressed document rather than switching under the next command.
- `document_uuid` needs an extension with the same change. An older extension refuses addressed commands with "Operation target document changed" unless the document is already active; it never acts on the wrong page.
