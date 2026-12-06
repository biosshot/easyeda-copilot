# Batch schematic edits: `edit_schematic`

`edit_schematic` applies a list of native edits to the **current schematic page** in one call and one checkpoint. Use it for local corrections that `extract_circuit_on_current_page` and `beautify_schematic_on_current_page` can't express: moving or turning a part, drawing a wire between two pins, adding a rail flag, marking unused pins, deleting stray text, renaming a part or resizing the sheet. It doesn't re-lay out the page.

```json
{ "ops": [
  { "op": "move", "target": "R12", "x": 640, "y": 410 },
  { "op": "wire", "from": "U4.REF_SEL", "to": "R12.1" },
  { "op": "flag", "pin": "R12.2", "kind": "ground", "net": "GND", "stub": 10 },
  { "op": "no_connect", "pins": ["U4.17", "U4.18"] },
  { "op": "set_prop", "target": "C31", "dnp": true },
  { "op": "delete", "targets": [{ "text": "TODO" }, "e3f1c0a2"] }
] }
```

Pass `ops` inline, or `file_path` to a JSON file holding either an ops array or `{ "ops": [...], "dry_run": true }`. Don't pass both. A batch holds at most 500 ops.

## How a batch runs

1. **Validate.** Every op is resolved against the page as it is before the batch: parts, pins, flags, texts, ambiguity, deleted targets and no-connect markers. All problems are reported together. If there is any problem, nothing is applied and no checkpoint is made.
2. **`dry_run: true`** stops here and returns `plan`, one line per op with the resolved coordinates. A pin of a part moved earlier in the batch shows its shifted position; a pin after a `rotate` shows `(after rotate)`.
3. **Apply.** One checkpoint named `Before edit_schematic` is saved. Ops then run in order. Pin coordinates are read again when each op runs, so `move U4` followed by `wire U4.12` uses the moved pin.
4. **On failure**, the checkpoint is restored by its id. The error names the failed op (`op 3 (flag: ...) failed: ...; all edits rolled back to checkpoint <id>`). When the page read back after the restore still differs from the checkpoint, the error adds `restore_mismatch: ...` or `restore_check_error: ...` ([recovery](../recovery.md#restore-verification)); check the named records before going on. If the restore itself fails, the error says `ROLLBACK FAILED` and gives the id to restore by hand.
5. **On cancel or timeout** the batch stops between native calls and is **not** rolled back. This matches the other managed mutations. Read the page, then restore the `Before edit_schematic` checkpoint from `list_checkpoints` if needed.

Result:

```json
{ "applied": 6, "created": { "1": ["w1", "w2"], "2": ["f9", "w3"] }, "deleted": ["t4", "e3f1c0a2"], "warnings": [], "checkpointId": "..." }
```

- `created` is keyed by op index. A wire gives one id per segment. A flag or port gives its id, or `[symbolId, stubWireId...]` when it has a stub. A moved, turned or renamed (`set_net`) flag or port gives the id of its replacement.
- `deleted` lists every removed primitive, including replaced flags and ports.
- `rotations` (by op index) holds the read-back rotation of each part `rotate` or `add` turned or placed, and of each flag or port that `flag`, `port`, `move`, `move_by`, `rotate` or `set_net` created or recreated (a moved part gets none); `placed` (by op index, for `add`) lists the new part's id, read-back `rotation` and pins.

## Addressing

| What | Form | Notes |
|---|---|---|
| Pin | `"U4.12"`, `"U4.REF_SEL"` | Matches the pin number first, then the exact pin name, then the name ignoring case. A name used by several pins (`GND`) is refused: use the number. When several pins share one number (two shield pins both numbered `5`), the error lists their positions: give the one you mean as `[x, y]` for a wire end or `at` for a flag or port. All units of a multi-part designator are searched. |
| Part | `"R5"` | Designator, or base designator for multi-part units (`U1` for `U1.1`, `U1.2`). `move` and `rotate` need one unit; give a primitive id for a single unit. `set_prop` and `delete` act on all units. |
| Flag, port, wire, text | primitive id | From `get_schematic({ include_geometry: true })` (`netSymbols[].id`, `wires[].id`, `texts[].id`) or earlier `created` results. A wire run id `id#k` names its whole wire. |
| Text | `{ "text": "TODO" }` | In `delete`: every free text with exactly this content. |

Coordinates are schematic units, Y up, as the native API uses them.

## Ops

| Op | Fields | Native calls |
|---|---|---|
| `move` | `target, x, y` | Part: `sch_PrimitiveComponent.modify(id, {x, y})`. Flag/port: recreate (below). |
| `move_by` | `target, dx, dy` | Same as `move`. |
| `rotate` | `target, rotation (0/90/180/270), mirror?` | Part: `modify(id, {rotation, mirror})`, read back with `getState_Rotation()` and corrected once (see notes). No call when the part already reads `rotation`. Flag/port: recreate. |
| `delete` | `targets[]` | `sch_PrimitiveComponent/Wire/Text.delete(id)` one id at a time, checked with `getAllPrimitiveId()` and `get(id)` (after a quick run of deletes EasyEDA can keep listing an id that `get` no longer finds; that id counts as deleted); ids still present are deleted again (twice at most), then re-read for about 2 s more without deleting. An id still listed after that fails the op with "still listed after 3 delete calls"; EasyEDA may still finish such a delete late, so re-read the page before retrying. The drawing sheet is refused. |
| `wire` | `from, to` (pin or `[x, y]`), `via?`, `prefer: h-first\|v-first` | One `sch_PrimitiveWire.create([x1, y1, x2, y2])` per segment, **no net argument**. |
| `flag` | `pin` or `at`, `kind: power\|ground\|analog_ground\|protect_ground`, `net`, `rotation=0`, `stub?`, `stub_dir?` | Optional stub wire, then `createNetFlag(kind, net, x, y, rotation, false)`, read back like a recreated flag. On a pin with no stub, EasyEDA puts a zero-length wire under the flag. That wire is the connection; keep it. If no wire is found under the flag, the result warns. |
| `port` | `pin` or `at`, `net`, `direction=BI`, `rotation=0`, `mirror=false`, `stub?` + `stub_dir` | Optional stub wire, then `createNetPort(direction, net, x, y, rotation, mirror)`. |
| `label` | `pin`, `net`, `stub?`, `stub_dir` | Stub wire from the pin, then `sch_PrimitiveWire.modify(id, {net})`, read back with `getState_Net()` and retried once. The usual way to join a net across pages. EasyEDA starts the net text at the wire's midpoint and runs it to the right, so a left stub defaults to 2 x (4.6 per character + 5), rounded up to 5 (105 for a 10-character name); other directions default to 20. If you pass a shorter `stub` to the left, the text lands on the pin. |
| `add` | `lcsc` (`"C25744"`) or `device {library_uuid, uuid}` (32 hex), `designator`, `unit?`, `x, y`, `rotation=0`, `mirror=false`, `dnp=false` | `lib_Device.getByLcscIds([lcsc])` at validation; a `library_uuid` of `"lcsc"` or `"system"` is replaced by `lib_LibrariesList.getSystemLibraryUuid()` at validation (create with the alias hangs), and refused when that returns nothing. With `unit`, `lib_Device.get(uuid, libraryUuid)` at validation for the device's `subPartNames`. Then `sch_PrimitiveComponent.create(device, x, y, unit, rotation, mirror, !dnp, true)` (`unit` is the resolved sub-part name, else `undefined` for the default unit), `modify({designator})`, the rotation read back and corrected with one `modify` when the create turned the other way, stray no-connect markers cleared. The result's `placed[index]` lists the read-back `rotation` and the pins. |
| `no_connect` | `pins[]` or `pin`, `value=true` | `pin.toAsync().setState_NoConnected(value)`, then `done()`, then a re-read. |
| `set_prop` | `target`, `designator?`, `value?`, `dnp?`, `add_into_pcb?`, `props?` | `modify(id, {designator, name, addIntoBom, addIntoPcb, otherProperty})`. |
| `set_net` | `target` (flag, port or wire id; `id#k` names its whole wire), `net`, `flag_kind?`, `port_direction?` | Flag/port: recreate (below) at the same point, rotation and mirror with the new net; the kind and direction are kept unless given. Wire: `sch_PrimitiveWire.modify(id, {net})`, read back and retried once like `label`; the name shows as a net label on that wire. A symbol already on `net` makes no call, unless `flag_kind` or `port_direction` asks for another kind, which recreates it. |
| `page_size` | `size: A4…A0\|Custom`, `width?`, `height?` | `sheet.toAsync().setState_OtherProperty({..., 'Page Size', Width, Height})`, then `done()`. |

### Behaviour worth knowing

- **Writes are read back.** `move` and `set_prop` re-read the part after `modify` and retry once, because back-to-back native writes can report success and drop the change. A write that still doesn't show fails the batch.
- **Wires don't follow moved parts.** `modify({x, y})` moves the symbol only. When wire ends sit on the part's pins at that moment, the result has a warning. Delete those wires before the move and redraw them after it, in the same batch.
- **Wires carry no net name.** A net argument on `sch_PrimitiveWire.create` shows the name as a label on the wire. The net comes from the pins, flags and ports the wire touches.
- **Corners.** Two points that don't line up get one corner: horizontal first by default, `prefer: "v-first"` for vertical first. Use `via` for any other route. Repeated and collinear points are dropped. No obstacle avoidance is done.
- **Flags and ports can't be modified** (modify answers "仅当器件类型为元件时…"). Moving or turning one creates a replacement at the new pose with the same net, read-back rotation and mirror, checks the replacement's read-back rotation, then deletes the original. A replacement that reads back the 90/270 partner is deleted and created once more with the other value; the batch remembers which value worked and tries it first on the next symbol. The replacement uses EasyEDA's default flag or port symbol. The kind is read from the symbol name, then the net (`GND` → ground, `AGND` → analog ground, `+3V3`/`VCC` → power). Ports read their direction from a `Netport-IN/OUT/BI` name. Give `flag_kind` or `port_direction` when they can't be read.
- **`rotation` is the read-back value.** `rotate` and `add` take the rotation that `getState_Rotation()` and `get_schematic` report, and check it after the write. In EasyEDA 3.2 the create calls (`sch_PrimitiveComponent.create`, `createNetFlag`, `createNetPort`) turn the other way from `modify`: created at 90, a part reads back 270 and its pins sit where `modify({rotation: 270})` puts them. `modify` and the read-back agree. So `add` corrects a wrong read-back with one `modify` to the asked value, `rotate` makes one write, and a recreated flag or port is created once more with the 90/270 partner. Should a `modify` itself read back the partner, the op writes the partner once; anything else fails the batch. A requested `mirror` is read back too and written once more when it did not stick. The turn must leave the origin where it was: if x/y drift, they are written back. Pins left off the 0.01 grid after the turn give a warning. `rotations[index]` (and `placed[index].rotation` for `add`) holds the final read-back value. To keep a part's turn, pass the rotation `get_schematic` shows; that makes no call.
- **Zero-length wires.** Never sweep them. A flag or port on a pin is connected only through the zero-length wire under it, and deleting the symbol also deletes that wire. Moving, turning or renaming (`set_net`) such a symbol recreates it, so check the result for the "took its zero-length wire with it" warning; a symbol at the end of a stub keeps its connection. The delete does not always take that wire: when a moved flag or port leaves it on the old point with no other symbol there, the result warns with its id ("zero-length wire ... left at the old position"). It may still carry the old net; delete it in the next batch if the pin should leave that net. The op never deletes it itself. `get_schematic include_geometry` reports flags that touch a pin with no wire, zero-length wires with no symbol on them, and pins off the integer grid.
- **Flag direction.** `rotation` on `flag` and `port` is the read-back value too. Power at 0 points up; ground at 0 points down; 180 reverses them. For 90 and 270: the create call turns clockwise (create 90 points ground left and power right), and EasyEDA 3.2 reads that flag back as 270. So read-back 270 is ground left, power right. `stub` without `stub_dir` goes the way the flag points, from the create value actually used; at 90/270 the flag is placed and read back first, then the stub is drawn from the pin to it. Ports always need `stub_dir`. `rotations[index]` gives the final read-back value.
- **No-connect.** A wire, flag or port ending on a pin with a no-connect marker makes the native create fail, so validation refuses it. Clear the marker with `no_connect value:false` earlier in the same batch. Freshly placed LCSC parts can arrive with markers set. `setState_NoConnected` is declared on `ISCH_PrimitiveComponentPin` in `@jlceda/pro-api-types` 0.2.30 but not in the online API reference, so the op checks that the runtime has it.
- **Pins after a turn.** A modify whose rotation reads back right can still leave the pins where they were; the op warns when no pin moved. Symbols differ in their rot-0 pin layout, so read the pins (`placed`, or `get_schematic include_geometry`) before wiring a turned part.
- **Multi-unit devices.** Without `unit`, `add` places the device's default unit. `unit` takes the sub-part name (`"BSS138DW.2"`) or `".N"`, resolved through the library's `subPartNames`. A unit the device does not list is refused, and so is any `unit` on a device whose list is empty (a single-unit device). When the library entry cannot be read, `".N"` is refused and a full name is taken as given. After create the part's `getState_SubPartName()` is read back, again with a fresh `get` when the object create returns does not show it yet, and must match, or the batch fails and rolls back. Units of one device may share a designator: a second `add` with the same `designator` is allowed when it gives a `unit`, the device is the same, and that unit is not placed yet, in this batch or already on the page. A placed unit counts only when its sub-part reads back and its device is known: its `getState_Component().uuid` is a short page-level id, so it is matched by its supplier part (LCSC number) or a stored part reference instead; a placed unit with neither is refused (add all units of such a device in one batch). Every other repeated designator is refused. `placed[index].unit` holds the sub-part name.
- **`add` and the rest of the batch.** Ops are resolved before anything is applied, so a part added in a batch can't be wired in the same batch. Wire it in the next one, using the pin positions in `placed`. Symbols differ in orientation at rotation 0 (some 0402 caps are vertical with pin 2 on top), so read `placed` rather than assuming a layout.
- **`set_prop` part numbers.** `props` keys `Manufacturer`, `Manufacturer Part`, `Supplier` and `Supplier Part` are written to the part's own fields (`manufacturer`, `manufacturerId`, `supplier`, `supplierId`) and read back from there.
- **`set_prop.value`** follows `get_schematic`: when the part name shows `{Value}`, the `Value` property is written, otherwise the name. A replaced name template gives a warning. `dnp: true` sets `addIntoBom: false`. Write a DNP name out in full (`"DNP 100nF"`); `"DNP " + {Value}` renders literally. `props` is merged into the existing properties. A designator that another part already uses is refused.
- **`page_size`** uses the standard sizes (A4 1170×825, A3 1655×1170, A2 2338×1652, A1 3304×2338, A0 4676×3304); `width`/`height` override them. The frame grows from the bottom-left, so parts keep their coordinates. The sheet is read back after a short settle; a warning is given when it still shows a different size.
- Net flags, ports, wires and texts (other than by content) are addressed by primitive id. `get_schematic({ include_geometry: true })` gives them: `parts[].id`, `netSymbols[].id`, `wires[].id` and, for free texts (`kind: "free"`), `texts[].id`. `id#k` marks one run of a wire that holds several; `delete` and `set_net` accept it and act on the whole wire, all its runs, with a warning.
