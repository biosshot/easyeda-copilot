# Local PCB geometry with Shapely

**Shapely 2.x is recommended for local Python PCB geometry calculations**: distances,
clearance envelopes, intersections, unions, islands and spatial indexing. It is an
optional example dependency; the core SDK has no Shapely dependency. Install it in
the Python environment running your script, for example `python -m pip install
"shapely>=2,<3"`. Examples were checked with Shapely 2.1.1 and Python 3.11.

Read [PCB units and compatibility checks](pcb-units.md) first. EasyEDA API scales
can change; specify and verify units before calculating or applying edits.

Shapely is planar. Keep net and layer metadata alongside geometry; an XY overlap
between different copper layers does not establish a connection. See the
[Shapely manual](https://shapely.readthedocs.io/en/stable/manual.html) and
[STRtree](https://shapely.readthedocs.io/en/stable/strtree.html).

## Native geometry to millimetres

Copy/import [eda_geometry.py](examples/shapely/eda_geometry.py) beside your task
script. It is an example module, not part of the stable native EDA API. It supports
RECT/ELLIPSE/OVAL pads, L, signed ARC/CARC, cubic C, CIRCLE, and unrotated/unrounded R
contours. Other forms fail explicitly. Pad geometry describes the copper outline;
it does not include drill subtraction, hole offsets, mask expansion or custom pads.

```python
from eda_geometry import pad_geometry, source_geometry
from shapely.geometry import LineString, Point
from easyeda_copilot.units import mil_to_mm

pad = pad_geometry(shape, x, y, rotation, mm_per_unit=.0254)
track = LineString([(mil_to_mm(x1), mil_to_mm(y1)),
                    (mil_to_mm(x2), mil_to_mm(y2))]).buffer(mil_to_mm(width) / 2)
via = Point(mil_to_mm(via_x), mil_to_mm(via_y)).buffer(mil_to_mm(diameter) / 2)

# `fill` is a native getState_PourFills() record; .254 must be verified first.
source = await fill['path'].getSource()
copper = source_geometry(source, mm_per_unit=.254,
                         filled=fill['fill'], line_width=fill['lineWidth'],
                         stroke_mm=POUR_STROKE_MM,
                         max_error_mm=.005, fill_rule='evenodd')
```

A filled pour ring is not the copper edge. EasyEDA stores it as the centre line of
the pour's stroke, and the filled entry itself has `lineWidth` 0, so `lineWidth`
does not describe it. Pass the stroke as `stroke_mm`: the polygon is grown by half
of it with round joins (holes shrink by the same amount). Observed on EasyEDA Pro
3.2.x: the ring sits 4 mil (0.1016 mm) inside the copper edge, a 0.2032 mm stroke;
confirm the value on your editor against a known pour before relying on it. Without
`stroke_mm`, clearances to pour copper read about 0.1 mm too large and narrow
strips look like slivers. Stroked spokes (`fill=False`) already use their own
`lineWidth` and are not changed by `stroke_mm`.

Filled complex contours use explicit even/odd parity, preserving holes and nested
islands. A record with `fill=False` is a stroked path with width, not an empty area
and not a implicitly closed filled polygon. Do not confuse the pour source outline
with its rebuilt fill.

Curves are approximated with an explicit error in mm. Increase clearance margins
to cover errors in both compared outlines; a passing approximate calculation near
a limit is not a native DRC result. Invalid contours raise by default. Optional
`repair_invalid=True` emits warnings and may change topology; inspect the result
before using it. Repair retains polygonal area and explicitly warns about discarded
line/point residues. Pass a `diagnostics` list to record the cause, area before/after
and discarded types. The module does not silently call `buffer(0)` to repair input.

[inspect_copper.py](examples/shapely/inspect_copper.py) is a runnable read-only
example: it reads remote native paths through the Python SDK and prints compact
area/bounds summaries. It neither rebuilds nor changes copper:

```text
python inspect_copper.py --document PCB_UUID --poured-mm-per-unit 0.254 --pour-stroke-mm 0.2032
```

Set `PYTHONPATH` as described in [SDK setup](local-sdk.md#locate-and-run). Use the
scale argument only after its basic verification. No intermediate JSON is required
for SDK transport; local JSON reports are optional audit artifacts.

If a real native contour self-intersects, the default run fails. Inspect that
contour, then explicitly use `--repair-invalid` for a diagnostic conversion. This
prints repair details and does not modify the editor. One such contour was observed
on the test controller PCB; successful repair alone does not certify connectivity.

## Check connectivity and clearance

[copper_check.py](examples/shapely/copper_check.py) runs three offline checks on a
copper snapshot in mm and has no board constants. Write the snapshot with
`inspect_copper.py --out`, from a [geometry dump](#dump-the-board-with-get_current_pcb),
or build the same JSON yourself (the format is in the module docstring):

```text
python inspect_copper.py --document PCB_UUID --poured-mm-per-unit 0.254 \
    --pour-stroke-mm 0.2032 --primitive-mm-per-unit 0.0254 --out snapshot.json
python copper_check.py snapshot.json rules.json
```

- `connectivity(items, tol=0.002)` joins same-net items that share a layer and come
  closer than `tol` (vias and plated pads span every layer) and returns the islands
  per net with their pads. A net with more than one island is reported in
  `split_nets`.
- `clearance(items, rules)` lists gaps below the rules: different-net copper on a
  shared layer against the larger class clearance of the two nets, replaced by a
  region's clearance when the region covers the middle of the gap; hole to foreign
  track or fill; hole to hole; and copper to the outline when the snapshot has one.
- `same_net_seams(items, max_gap=0.05)` finds same-net fill pieces on one layer that
  come within `max_gap` without touching, a gap native DRC does not report.

Take the rule values from the board's DRC (`get_pcb_drc_rules`); the region test is
a simplification of the native rule scope. The exporter writes tracks on copper layers, vias, component
pads with RECT, ELLIPSE or OVAL shapes and the poured fills grown by the stroke. It
leaves out arcs, polylines, explicit fills, free board pads, pad holes (check their
scale first, see [PCB units](pcb-units.md)) and the board outline, so a net that
uses them can show as split. It counts what it skipped (lines on non-copper layers,
pads of other shapes, fills whose pour it could not find) in `skipped`. Results point at places to
inspect; confirm fixes with native DRC.

## Dump the board with `get_current_pcb`

`get_current_pcb({ include_geometry: true })` reads the board's lines, arcs,
polylines, vias, parts with their pads, free pads, pours, poured and explicit fills
and regions once and writes them to a JSON file (texts, images, dimensions and the
footprints' own graphics are not read); the result holds `saved_to`, `filter` (the `bbox`, `layers` and
`nets` applied), `counts` and `warnings`. No
`execute_js` script is needed. Narrow it with `bbox` (`{x, y, width, height}` in mm,
lower-left corner, native frame), `layers` (names or ids) and `nets`:

- `bbox` keeps primitives that reach the window. Parts are read only when their
  origin lies within 10 mm of it (each part costs two native calls, read in batches
  of 8), and then kept when their bbox reaches the window. A part whose origin is
  further out is not read, so its pads are left out even where they reach the window;
  `warnings` counts them. Widen `bbox` for large parts. The board outline is always kept.
- `layers` keeps those layers; multi-layer pads and vias stay with any copper layer.
- `nets` keeps copper on those nets and the parts with a pad on them. Regions and
  the outline stay; non-copper lines go.

Turn the dump into a copper snapshot with
[geometry_dump.py](examples/shapely/geometry_dump.py), then run the checks:

```text
python geometry_dump.py DUMP.json --pour-stroke-mm 0.2032 --out snapshot.json
python copper_check.py snapshot.json rules.json
```

A native read that fails (a busy editor, an editor without that call) leaves its
section empty and adds a warning that names the call; a part whose pins can't be read
has no pads. `geometry_dump.py` keeps the dump's warnings as `dump_warnings` in the
snapshot and prints them, and `copper_check.py` copies them into its result (and
prints them). Read them before you take an empty section, or a clean
`copper_check.py` result, as a clean board.

Unlike `inspect_copper.py`, the dump also carries arcs (converted to track
polylines), polylines (`geometry_dump.py` turns those on copper layers into tracks
along their path and leaves the others out), explicit fills, free board pads, round
pad holes and the board outline.
`skipped` counts pads with other shapes and non-round holes.

Dump format `pcb-geometry/1`. Every length and coordinate is mm in the native frame
(Y up); `layer` is the native layer id (`layers` maps the ids used to names);
polygon `sources` are native source token arrays with their coordinates in mm (command
names, arc angles and flags as read), one array per ring, for
`source_geometry(sources, mm_per_unit=1)`.

| Key | Records |
|---|---|
| `tracks` | `{id, net, layer, width, points: [[x1, y1], [x2, y2]]}`, copper layers only, the copper_check track form |
| `lines` | the same, on non-copper layers (silkscreen, document, outline) |
| `arcs` | `{id, net, layer, width, start, end, angle}`; `angle` in degrees, signed as read |
| `vias` | `{id, net, x, y, diameter, drill}` |
| `components` | `{id, designator, x, y, rotation, layer, side, bbox?, pads}`; pads come from the part's own pins |
| `components[].pads`, `pads` | `{id, number, net, layer, x, y, rotation, shape, hole?, hole_diameter?}`; `shape` is RECT/ELLIPSE/OVAL in mm for `pad_geometry(shape, x, y, rotation, mm_per_unit=1)`, or `['POLYGON', sources]` (outline in mm, frame as read, which `pad_geometry` does not take and `geometry_dump.py` counts as skipped), else `null` with `shape_native` as read; `hole` is `{kind, width, height?, offset_x?, offset_y?, rotation?}` and `hole_diameter` is set for round holes. Top-level `pads` are board pads that belong to no part. |
| `pours` | `{id, net, layer, name?, priority?, line_width_native?, sources}`: the pour outline as drawn; `line_width_native` is the pour stroke as read, unit not verified |
| `fills` | `{pour_id, net, layer, fill, line_width, sources}`, one per rebuilt fill record, converted from the 10-mil poured units |
| `explicit_fills` | `{id, net, layer, sources}` |
| `regions` | `{id, layer, name?, rule_types, sources}`; `rule_types` are `EPCB_PrimitiveRegionRuleType` values (7 = no pours) |
| `outline` | `{id, sources}` for each board-outline polyline |
| `polylines` | `{id, net, layer, width, sources}` for every other polyline (silkscreen, document, mechanical, copper...); `sources` is the path, closed when it ends where it starts |

`fill_ring_is_stroke_centerline: true` is a reminder: filled `fills` rings are the
centre line of the pour stroke, not the copper edge (see above). The dump does not
grow them; pass `stroke_mm` (or `--pour-stroke-mm`) when you build the geometry.

## Check a proposed via

```python
from shapely.geometry import Point
from shapely.ops import unary_union

candidate = Point(x_mm, y_mm).buffer(via_diameter_mm / 2)
# Include foreign copper on every layer spanned by the via.
foreign_copper = unary_union(foreign_objects)
clear = candidate.distance(foreign_copper) >= clearance_mm + geometry_margin_mm
inside = board.covers(candidate.buffer(board_clearance_mm))
off_pads = all(candidate.distance(pad) >= soldering_gap_mm for pad in pads)
outside_keepouts = all(not candidate.intersects(area) for area in keepouts)
joins_fill = top_ground.covers(candidate.centroid) and bottom_ground.covers(candidate.centroid)
```

This is a candidate filter. Also inspect drill spacing, thermal connections and
whether the two fills lead to useful ground. Hole centres alone are not enough for
clearance. Read actual rule values; do not copy illustrative dimensions into a new
board. Rebuild fills and verify native whole-board DRC after edits.

## Find islands and nearby obstacles

```python
from shapely import STRtree
from shapely.ops import unary_union

ground = unary_union(ground_polygons_on_one_layer)
islands = list(ground.geoms) if ground.geom_type == 'MultiPolygon' else [ground]
tree = STRtree(obstacles)
nearby_indices = tree.query(candidate.buffer(clearance_mm), predicate='intersects')
```

The tree indexes the input snapshot: rebuild it after geometry changes. Determine
electrical joins between layers using actual plated pads/vias, then confirm native
connectivity. Do not inflate geometry until a desired connection appears.

## Check automatic track merging

```python
new_copper = unary_union(current_tracks_on_same_net_and_layer)
old_segment = old_track_polygon
covered = new_copper.buffer(numeric_tolerance_mm).covers(old_segment)
```

Use this for an identified merge inside the authorized edit area. Check surrounding
objects independently; do not accept arbitrary missing primitive IDs merely because
the net remains connected. Keep the tolerance small and justified. Native returned
IDs can become stale after later automatic merging, so reread the affected region.

Other native writes change geometry behind the returned ids as well: a track drawn
through a pad is split there, `modify` can split a track, and two abutting same-net
pours can keep a hairline seam (about 0.03 mm, observed on EasyEDA Pro 3.2.x)
instead of joining; native DRC does not report it. Grow the fills by the pour
stroke first (see above) and keep the connectivity tolerance far below such a gap,
or a seam passes for a join; [copper_check.py](#check-connectivity-and-clearance)
reports seams directly. See
[native PCB write traps](instructions.md#native-pcb-write-traps).
