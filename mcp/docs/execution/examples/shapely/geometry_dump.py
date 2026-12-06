"""Optional Shapely 2.x example: turn a get_current_pcb geometry dump into a copper_check snapshot.

    python geometry_dump.py dump.json --pour-stroke-mm 0.2032 --out snapshot.json
    python copper_check.py snapshot.json rules.json

Read-only and editor-free. The dump comes from get_current_pcb({include_geometry: true}),
which writes it to the path in saved_to. It is already in mm (format pcb-geometry/1), so
every scale here is 1; poured fill rings are stroke centre-lines and are grown by
pour_stroke_mm to the copper edge (verify that value per editor, see pcb-units.md).
"""
import argparse
import json
import sys
sys.dont_write_bytecode = True
from shapely.geometry import mapping
from shapely.ops import unary_union
from eda_geometry import pad_geometry, path_points, source_geometry

FORMAT = 'pcb-geometry/1'
TOP, BOTTOM = 1, 2
INNER_1, INNER_30 = 15, 44


def is_copper_layer(layer):
    return layer in (TOP, BOTTOM) or (isinstance(layer, int) and INNER_1 <= layer <= INNER_30)


def to_snapshot(dump, *, pour_stroke_mm=None, max_error_mm=.005, repair_invalid=False):
    """Dump dict -> copper_check snapshot dict (pads, tracks, vias, fills, outline) plus `skipped` counts.

    The dump's own `warnings` (a native read that failed and left a section empty, parts
    the window left unread) are kept as `dump_warnings`: an empty section is not a clean board.
    """
    if dump.get('format') != FORMAT:
        raise ValueError(f'expected a {FORMAT} dump, got {dump.get("format")!r}')
    skipped = {}

    def skip(kind):
        skipped[kind] = skipped.get(kind, 0) + 1

    pads = []

    def add_pad(pad, label):
        if not pad.get('shape'):
            skip('pad shape')
            return
        try:
            geometry = pad_geometry(pad['shape'], pad['x'], pad['y'], pad.get('rotation') or 0, mm_per_unit=1, max_error_mm=max_error_mm)
        except (TypeError, ValueError):
            skip('pad shape')
            return
        record = {'id': label, 'net': pad.get('net') or '', 'layers': [pad['layer']] if is_copper_layer(pad['layer']) else None,
                  'x': pad['x'], 'y': pad['y'], 'geometry': mapping(geometry)}
        if pad.get('hole_diameter'):
            record['hole_diameter'] = pad['hole_diameter']
        elif pad.get('hole'):
            skip('non-round pad hole')
        pads.append(record)

    for component in dump.get('components', []):
        for pad in component.get('pads', []):
            add_pad(pad, f"{component.get('designator') or component['id']}.{pad.get('number')}")
    for pad in dump.get('pads', []):
        add_pad(pad, 'pad:' + pad['id'])

    tracks = [dict(track) for track in dump.get('tracks', [])]
    for arc in dump.get('arcs', []):
        if not is_copper_layer(arc['layer']):
            continue
        points = path_points([*arc['start'], 'ARC', arc['angle'], *arc['end']], mm_per_unit=1, max_error_mm=max_error_mm)
        tracks.append({'id': arc['id'], 'net': arc.get('net') or '', 'layer': arc['layer'], 'width': arc['width'],
                       'points': [list(p) for p in points]})
    # A polyline drawn on a copper layer is copper: a track along its path.
    for polyline in dump.get('polylines', []):
        if not is_copper_layer(polyline['layer']):
            continue
        for ring in polyline['sources']:
            points = path_points(ring, mm_per_unit=1, max_error_mm=max_error_mm)
            if len(points) >= 2:
                tracks.append({'id': polyline['id'], 'net': polyline.get('net') or '', 'layer': polyline['layer'],
                               'width': polyline['width'], 'points': [list(p) for p in points]})

    fills = []
    by_pour = {}
    for fill in dump.get('fills', []):
        by_pour.setdefault(fill['pour_id'], []).append(fill)
    for pour_id, entries in by_pour.items():
        geometry = unary_union([source_geometry(entry['sources'], mm_per_unit=1, filled=entry['fill'], line_width=entry['line_width'],
                                                stroke_mm=pour_stroke_mm, max_error_mm=max_error_mm, repair_invalid=repair_invalid)
                                for entry in entries])
        if not geometry.is_empty:
            fills.append({'id': pour_id, 'net': entries[0]['net'], 'layer': entries[0]['layer'], 'geometry': mapping(geometry)})
    for fill in dump.get('explicit_fills', []):
        geometry = source_geometry(fill['sources'], mm_per_unit=1, max_error_mm=max_error_mm, repair_invalid=repair_invalid)
        if is_copper_layer(fill['layer']) and not geometry.is_empty:
            fills.append({'id': fill['id'], 'net': fill.get('net') or '', 'layer': fill['layer'], 'geometry': mapping(geometry)})

    snapshot = {'units': 'mm', 'pads': pads, 'tracks': tracks, 'vias': [dict(via) for via in dump.get('vias', [])],
                'fills': fills, 'skipped': skipped}
    if dump.get('warnings'):
        snapshot['dump_warnings'] = list(dump['warnings'])
    rings = [path_points(ring, mm_per_unit=1, max_error_mm=max_error_mm)
             for outline in dump.get('outline', []) for ring in outline['sources']]
    if rings:
        # The largest ring is the board edge; inner outline rings are cut-outs copper_check does not model.
        snapshot['outline'] = [list(p) for p in max(rings, key=_ring_area)]
    return snapshot


def _ring_area(points):
    return abs(sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1]))) / 2


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('dump')
    parser.add_argument('--out', required=True)
    parser.add_argument('--pour-stroke-mm', type=float, help='Pour stroke width in mm; filled rings are grown by half of it (verify per editor)')
    parser.add_argument('--error-mm', type=float, default=.005)
    parser.add_argument('--repair-invalid', action='store_true')
    args = parser.parse_args()
    if not args.pour_stroke_mm:
        print('warning: without --pour-stroke-mm the fills are the stroke centre-lines, not the copper edge', file=sys.stderr)
    with open(args.dump) as handle:
        result = to_snapshot(json.load(handle), pour_stroke_mm=args.pour_stroke_mm, max_error_mm=args.error_mm, repair_invalid=args.repair_invalid)
    for text in result.get('dump_warnings', []):
        print(f'dump warning: {text}', file=sys.stderr)
    with open(args.out, 'w') as handle:
        json.dump(result, handle)
    print(json.dumps({key: len(value) for key, value in result.items() if isinstance(value, list)} | {'skipped': result['skipped']}))
