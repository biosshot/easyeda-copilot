# Batch PCB edits: `edit_pcb`

`edit_pcb` applies a list of native edits to the open PCB in one call and one checkpoint, all or nothing. Use it for local corrections after placement or routing: moving, turning or flipping a part, adding or deleting a track or via, moving a track end, resizing a via, or drawing silkscreen, document or outline lines. It doesn't route, refill pours or re-run placement.

```json
{ "ops": [
  { "op": "place", "target": "U4", "x": 31.75, "y": 12.7, "rotation": 90 },
  { "op": "track", "net": "SPI_CLK", "layer": "TOP", "points": [[30.1, 14.2], [33.0, 14.2], [34.5, 15.7]], "width": 0.2 },
  { "op": "via", "net": "GND", "x": 34.5, "y": 17.0, "diameter": 0.6, "drill": 0.3 },
  { "op": "set_track", "id": "e1f2", "end": [40.0, 15.7] },
  { "op": "delete", "ids": ["a91c", "b02d"] },
  { "op": "polyline", "layer": "TOP_SILKSCREEN", "points": [[28, 10], [36, 10], [36, 16], [28, 16]], "width": 0.15, "closed": true }
] }
```

Pass `ops` inline, or `file_path` to a JSON file holding either an ops array or `{ "ops": [...], "dry_run": true }`. Don't pass both. A batch holds at most 500 ops.

## Units, frame and target

- Every length and coordinate is **mm**, in the native PCB frame with **Y up**: the frame `get_current_pcb` and `inspect_component` report. The extension converts to mil (`1 mil = 0.0254 mm`) and rounds to 4 decimals of a mil, as EasyEDA stores them.
- Rotation is in degrees, the value the part reads back. A bottom part has its footprint mirrored in its own Y and then rotated: pad = origin + rotate(rotation)(x, -y).
- Layers are names (`TOP`, `BOTTOM`, `INNER_1`..`INNER_30`, `TOP_SILKSCREEN`, `BOTTOM_SILKSCREEN`, `BOARD_OUTLINE`, `DOCUMENT`, `CUSTOM_1`.., ...) or native layer ids.
- The command runs on the active PCB, or on `document_uuid` when given. The `pin_document` pin is not used, because it usually names a schematic page.

## How a batch runs

1. **Validate.** Every op is resolved against the board as it is before the batch: ids are typed (track, arc, via, polyline), designators are found, layers are checked. All problems are reported together. If there is any problem, nothing is applied and no checkpoint is made.
2. **`dry_run: true`** stops here and returns `plan`, one line per op.
3. **Apply.** One checkpoint named `Before edit_pcb` is saved. Ops then run in order, and every write is read back.
4. **On failure**, the board is rolled back to the checkpoint through the guarded rollback: if something outside the batch changed since the checkpoint, the rollback is refused (`ROLLBACK_REFUSED ...`) and the board is left as it is. The error names the failed op: `op 3 (via: ...) failed: ...; all edits rolled back to checkpoint <id>`. A restore that loses data, such as a region's rule assignment, adds `restore_mismatch: ...`; reapply what it names. `restore_check_error: ...` means the read-back failed, the active tab changed, or the board differs in records not named. When lost region rules were written back from the checkpoint, `region_rules_reapplied: ...` says how many fields are back and how many still differ ([recovery](../recovery.md)). If the restore itself fails, the error says `ROLLBACK FAILED` and gives the id to restore by hand.
5. **On cancel or timeout** the batch stops between native calls and is **not** rolled back, as with the other managed mutations. Read the board, then restore `Before edit_pcb` from `list_checkpoints` if needed.

Result:

```json
{ "applied": 6,
  "created": { "1": ["L1", "L2"], "2": ["V7"], "5": ["P3"] },
  "changed": { "0": ["cmpU4"], "3": ["e1f2"] },
  "deleted": ["a91c", "b02d"],
  "placed": { "0": { "id": "cmpU4", "designator": "U4", "x": 31.75, "y": 12.7, "rotation": 90, "side": "top",
                     "pads": [{ "number": "1", "x": 30.1, "y": 14.2, "net": "SPI_CLK", "layer": "TOP" }] } },
  "warnings": [], "checkpointId": "..." }
```

- `created` and `changed` are keyed by op index. `deleted` lists every id that is gone.
- Track ids are **not** stable. EasyEDA merges a new collinear same-net track of the same width that touches an old one into one line: EasyEDA Pro 3.2 gives the merged line a new id (in `created`) and deletes the old id (in `deleted`); if a version keeps the old id instead, it is in `changed`. Collinear tracks of different widths are not merged, and a track that lies inside a wider same-net line creates nothing (a warning names that line). EasyEDA also splits a track drawn through a pad, and can split a track on `modify`. For every track op the extension compares the lines on that net and layer before and after the write, so `created`, `changed` and `deleted` show what really happened. Take the ids for later edits from the result, not from the request.
- `placed` holds the read-back pose and the pads of each `place` op in mm. Attached tracks don't follow a moved part; reroute or `set_track` them.

## Ops

| Op | Fields | Native calls and checks |
|---|---|---|
| `track` | `net, layer (copper), points[[x,y]...], width` | One `pcb_PrimitiveLine.create(net, layer, x1, y1, x2, y2, width)` per segment. Segments shorter than 0.05 mil are dropped with a warning. Each requested segment must be covered by same-net lines on that layer after the write. EasyEDA keeps the old width when it merges a new track into a line: when lines of the requested width (within 1 mil) do not cover the segment, a warning names the width and ids of the copper it merged into (`set_track` them to change the width). |
| `via` | `net, x, y, diameter, drill` | `pcb_PrimitiveVia.create(net, x, y, drill, diameter, VIA)`, read back by position (0.01 mil), net and size. EasyEDA rounds via sizes to 0.1 mil: a difference under 1 mil is a warning, a larger one fails. |
| `polyline` | `layer (non-copper), points, width, closed=false` | `pcb_PrimitivePolyline.create('', layer, polygon, width)`. Copper, multi-layer and ratline layers are refused: use `track` for copper. `pcb_PrimitiveLine` can't draw on silkscreen or document layers, so this is the way to draw there. |
| `delete` | `ids[]` | The type of each id is read first, and the matching `delete` is called (a line delete of a via id returns true and does nothing). Every id is checked gone with `getAllPrimitiveId()`. Parts and the pads and vias of a footprint (`<partId>e<n>`) are refused. |
| `set_track` | `id, start?, end?, width?` | Re-reads the track (it may have been merged or split by an earlier op), then `pcb_PrimitiveLine.modify`, then the same before/after comparison as `track`. A `width` that reads back more than 1 mil off fails the op; a smaller difference (rounding) is a warning. |
| `set_via` | `id, x?, y?, diameter?, drill?, net?` | `pcb_PrimitiveVia.modify`, read back as for `via`. |
| `set_polyline` | `id, points?, closed, width?` | `pcb_PrimitivePolyline.modify(id, {polygon, lineWidth})`. A new id from the modify is reported in `created`. |
| `place` | `target (designator or id), x?, y?, rotation?, side?` | `pcb_PrimitiveComponent.modify(id, {x, y, rotation, layer})`; x and y go together. The pose is read back and must match; the pads come from `getAllPinsByPrimitiveId`. |

An id that an earlier op in the same batch deleted is refused at validation. An id that an earlier op merged away natively fails when its op runs (`track ... is gone (merged or split by an earlier op)`), and the batch is rolled back.

## After an edit

- Pours are not rebuilt. A new or moved via, track or part needs a rebuild of every pour it crosses, inner planes included; see [native PCB write traps](../execution/instructions.md#native-pcb-write-traps).
- Run `check_pcb_drc` and follow [placement verification](verification.md) or [routing verification](../pcb-routing/verification.md).
