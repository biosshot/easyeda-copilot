# Schematic verification

Check the affected page before finishing or continuing to PCB work. Reuse current readback; call `get_schematic` when exact components or connectivity have not yet been confirmed after the edit.

- Confirm intended parts, values, packages, pins and net names. Trace changed connections through the functional circuit, including supply and return connections and intentionally unconnected pins.
- Confirm that unrelated circuitry and functional page ownership are preserved.
- After beautify, confirm every current-page component belongs to exactly one functional block and that electrical connectivity is preserved. Inspect the presentation when visual organization was requested.
- Review extraction's `sheetSpace`; below `10%` free is a reason to put substantial independent circuitry on another functional page.

## When the netlist export fails

`get_schematic` (without `include_geometry` or `netlist`) normally takes pin nets from the project netlist. If every export fails, it takes them from the page geometry instead and adds `warnings` that start with `netlist export failed`:

- Wires that share a vertex, or where one ends on another, are one net. A pin or a flag/port belongs to a wire only at a wire vertex, a zero-length wire included. A flag on a pin with no wire under it, two touching pins, or two crossing wires do not join.
- A net is named by its flags, ports and wire labels; wires with the same name are one net. Unnamed nets are `$geo1`, `$geo2`, ... (`$geo<page>_<n>` with `get_full_schematic`), and a pin on no wire has `""`. Two names on one net are reported in `warnings`.
- Each page is read on its own: nets on other pages join only by name, and an unnamed net never spans pages.

Treat these nets as a reading of the drawing, not EasyEDA's netlist. `extract_circuit_on_current_page`, `beautify_schematic_on_current_page` and `make_pcb_layout` still fail without a netlist.

## Geometry readback

Read geometry instead of rendering the page. `get_schematic({ include_geometry: true })` returns the current page as a SchematicScene v1 (JSON, usually saved to a file because it exceeds 8 KiB):

- `parts`: designator, value, origin, `rotation`, `mirror`, `bbox` (symbol body and pins, without texts) and `pins` with number, name, absolute `x`/`y`, `net`, `noConnect` and the `side` the pin leaves the body;
- `wires`: one entry per polyline (`id`, or `id#k` when a wire holds several), with `points` and `net`;
- `netSymbols`: power and ground flags, net ports, off-page connectors and visible wire net labels, with net, position, rotation and `bbox` where known;
- `texts`: visible designators, values, other attributes, net-label texts and free texts with a `bbox`; `approx: true` marks a box estimated from font size and length;
- `sheet`: the frame `bbox`, the standard title block and the page size;
- `warnings`: what could not be read exactly, such as part boxes estimated from pins.

Coordinates are EasyEDA schematic API units (10 mil), Y up, rounded to 0.01. A pin is connected only when it sits on a wire vertex, a net symbol or a no-connect flag. Pass `region: { x0, y0, x1, y1 }` to keep only objects whose box meets that rectangle, for example to check one block. Geometry covers the current page only and cannot be combined with `get_full_schematic`.

Use the scene to check overlaps, wires through parts, dangling wire ends, unconnected pins and objects outside the sheet. Render a picture only for a question the scene cannot answer, and treat boxes listed in `warnings` as estimates.

## Native schematic DRC

`check_schematic_drc()` runs EasyEDA's strict schematic DRC without opening its panel and returns `status` (`pass`, `warnings`, `errors` or `unknown`), `counts` and a `note`:

- `counts` is keyed by the native type, for example `{ "fatalError": 2, "warn": 5 }`. EasyEDA leaves out types without findings, so `{}` is a pass. `info` rows never fail the check; any type other than `warn` or `info` with a count makes `status` `errors`. A count given as a numeric string is read as a number, and a row that names its `type` but has no `count` counts as one finding of that type.
- EasyEDA returns counts only: no messages, objects or positions. Open the DRC panel in EasyEDA to see which rows they are. A result row that is not a `{ type, count }` pair is returned in `details` (up to `limit`, `other_rows` gives the total).
- `unknown` means some rows had no usable type or count (`unread_rows` gives how many). It is never a pass: read `details`, or open the DRC panel.
- The counts cover the whole project; the result is the same from every page. Run it from a schematic page or its linked PCB (active, `document_uuid` or `pin_document`); from a PCB tab the schematic's first page is opened for the check and the PCB tab is restored.
- A pass does not prove connectivity. A flag or port that touches no pin is not always reported: check unconnected pins and the `warnings` of the geometry readback as well.

## Project netlist and before/after diff

`get_schematic({ netlist: true })` returns the whole project netlist from one EasyEDA-format export, with a schematic page or its linked PCB active (the PCB tab is restored afterwards):

- `netlist.parts[designator]`: `name`, `value`, `supplier_part`, `manufacturer_part`, `footprint`, `device`, `unique_id` and `pins` (pin number -> net). Units of a multi-part designator are merged. `null` is a pin on no net; EasyEDA writes `''` for each of those, and each is its own net, never one shared net.
- `save: true` writes the digest to a JSON file and returns `saved_to` with part and pin counts instead of the digest, so the path stays in the response; read the file for the digest.
- `compare_to: "<saved_to>"` returns `diff` from that saved digest to now instead of the digest: `parts_added`, `parts_removed`, `prop_changes`, `pins_added`/`pins_removed` (on kept parts), `pin_moves` (pins that left the net most of their old peers stayed on, and pins that went between no net and a named net, grouped by before and after net, with a few peers for context) and `renamed_nets`. Connectivity is compared by which pins share a net, not by net name, so automatic `$` names that EasyEDA renumbers are no change, while a named rename is. A part added onto a net is reported once under `parts_added`, not as a change of every pin on that net.
- `allow_pins: ["R1.2"]` and `allow_parts: ["C9"]` move expected changes under `allowed`; `unchanged` is true when nothing else is left.

The usual check around an edit: `get_schematic({ netlist: true, save: true })` before it, then `get_schematic({ netlist: true, compare_to: <saved_to>, allow_parts: [...] })` after it.

Repair a concrete omission or wrong connection on the affected page, then reread it. Use [recovery](../recovery.md) when the applied result is invalid and a safe local repair is unavailable. A purely aesthetic preference follows the user's requested style.

Report the affected pages, what was checked and any remaining issue. Schematic readback verifies the captured design; it does not establish electrical ratings, stability or other behavior that needs a datasheet or simulation.
