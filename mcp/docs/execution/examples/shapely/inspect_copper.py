"""Read-only: Python inspect_copper.py --document UUID --poured-mm-per-unit 0.254 --pour-stroke-mm 0.2032.

Set PYTHONPATH to MCP_ROOT/dist/lib/python and install Shapely 2.x in this Python.
The supplied scales must already have been checked against known editor geometry.
With --out snapshot.json (and --primitive-mm-per-unit 0.0254) it also writes a
copper snapshot in mm for copper_check.py: pads, tracks, vias and the poured fills.
"""
import argparse
import asyncio
import json
import sys
sys.dont_write_bytecode = True
from shapely.geometry import mapping
from shapely.ops import unary_union
from easyeda_copilot import connect
from eda_geometry import pad_geometry, source_geometry

TOP, BOTTOM = 1, 2
INNER_1, INNER_30 = 15, 44


def is_copper_layer(layer):
    """EPCB_LayerId copper layers: TOP, BOTTOM and INNER_1..INNER_30."""
    return layer in (TOP, BOTTOM) or (isinstance(layer, int) and INNER_1 <= layer <= INNER_30)


async def pour_fills(eda, args):
    """Yield (pour_id, net, layer, copper, fill_count, repairs) per poured primitive.

    The poured result has no net or layer of its own; both come from its pour.
    """
    owners = {}
    if args.out:
        for pour in await eda.pcb_PrimitivePour.getAll():
            pid, net, layer = await asyncio.gather(pour.getState_PrimitiveId(), pour.getState_Net(), pour.getState_Layer())
            owners[pid] = (net, layer)
    for item in await eda.pcb_PrimitivePoured.getAll():
        pour_id, fills = await asyncio.gather(item.getState_PourPrimitiveId(), item.getState_PourFills())
        net, layer = owners.get(pour_id, (None, None))
        sources = await asyncio.gather(*(f['path'].getSource() for f in fills))
        diagnostics = []
        geometries = [source_geometry(src, mm_per_unit=args.poured_mm_per_unit, filled=f['fill'], line_width=f['lineWidth'],
                                      max_error_mm=args.error_mm, repair_invalid=args.repair_invalid,
                                      diagnostics=diagnostics, stroke_mm=args.pour_stroke_mm)
                      for f, src in zip(fills, sources)]
        yield pour_id, net, layer, unary_union(geometries), len(fills), diagnostics


async def snapshot(eda, args, fills, skipped=None):
    unit = args.primitive_mm_per_unit
    skipped = {} if skipped is None else skipped

    def skip(kind):
        skipped[kind] = skipped.get(kind, 0) + 1

    tracks = []
    for line in await eda.pcb_PrimitiveLine.getAll():
        layer = await line.getState_Layer()
        if not is_copper_layer(layer):
            # pcb_PrimitiveLine.getAll() also returns silkscreen, document and
            # outline lines; they are not copper and would show up as clearance rows.
            skip('non-copper line')
            continue
        pid, net, x1, y1, x2, y2, width = await asyncio.gather(
            line.getState_PrimitiveId(), line.getState_Net(), line.getState_StartX(),
            line.getState_StartY(), line.getState_EndX(), line.getState_EndY(), line.getState_LineWidth())
        tracks.append({'id': pid, 'net': net or '', 'layer': layer, 'width': width * unit,
                       'points': [[x1 * unit, y1 * unit], [x2 * unit, y2 * unit]]})
    vias = []
    for via in await eda.pcb_PrimitiveVia.getAll():
        pid, net, x, y, diameter, drill = await asyncio.gather(
            via.getState_PrimitiveId(), via.getState_Net(), via.getState_X(), via.getState_Y(),
            via.getState_Diameter(), via.getState_HoleDiameter())
        vias.append({'id': pid, 'net': net or '', 'x': x * unit, 'y': y * unit, 'diameter': diameter * unit, 'drill': drill * unit})
    pads = []
    for component in await eda.pcb_PrimitiveComponent.getAll():
        component_id, designator = await asyncio.gather(component.getState_PrimitiveId(), component.getState_Designator())
        for pin in await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(component_id) or []:
            number, net, layer, x, y, rotation, shape = await asyncio.gather(
                pin.getState_PadNumber(), pin.getState_Net(), pin.getState_Layer(), pin.getState_X(), pin.getState_Y(),
                pin.getState_Rotation(), pin.getState_Pad())
            try:
                geometry = pad_geometry(shape, x, y, rotation or 0, mm_per_unit=unit, max_error_mm=args.error_mm)
            except (TypeError, ValueError):
                skip('pad shape')
                continue
            # Pad holes are left out: check their scale separately (see pcb-units.md) and add hole_diameter.
            pads.append({'id': f'{designator}.{number}', 'net': net or '',
                         'layers': [layer] if layer in (TOP, BOTTOM) else None,
                         'x': x * unit, 'y': y * unit, 'geometry': mapping(geometry)})
    return {'units': 'mm', 'pads': pads, 'tracks': tracks, 'vias': vias, 'fills': fills,
            'skipped': skipped,
            'not_exported': ['arcs', 'polylines', 'explicit fills', 'free board pads', 'pad holes', 'board outline']}


async def collect_fills(eda, args, skipped, report=print):
    """Print one summary per pour; with --out also return its fills for the snapshot."""
    fills = []
    async for pour_id, net, layer, copper, count, diagnostics in pour_fills(eda, args):
        report(json.dumps({'pour_id': pour_id, 'area_mm2': copper.area, 'bounds_mm': copper.bounds, 'fill_count': count,
                           'approximation_error_mm': args.error_mm, 'pour_stroke_mm': args.pour_stroke_mm,
                           'repairs': diagnostics}))
        if not args.out or copper.is_empty:
            continue
        if layer is None:
            # No pour with this id: without a layer the fill cannot be checked.
            skipped['fill without pour'] = skipped.get('fill without pour', 0) + 1
            continue
        fills.append({'id': pour_id, 'net': net or '', 'layer': layer, 'geometry': mapping(copper)})
    return fills


async def main(args):
    async with await connect(document_uuid=args.document, instance_id=args.instance) as session:
        eda = session.eda
        skipped = {}
        fills = await collect_fills(eda, args, skipped)
        if args.out:
            with open(args.out, 'w') as handle:
                json.dump(await snapshot(eda, args, fills, skipped), handle)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--document', required=True); parser.add_argument('--instance')
    parser.add_argument('--poured-mm-per-unit', type=float, required=True); parser.add_argument('--error-mm', type=float, default=.005)
    parser.add_argument('--pour-stroke-mm', type=float, help='Pour stroke width in mm; filled rings are grown by half of it to the real copper edge (verify the value per editor)')
    parser.add_argument('--repair-invalid', action='store_true', help='Explicitly repair invalid contours and report topology changes; no editor edits')
    parser.add_argument('--out', help='Also write a copper snapshot in mm for copper_check.py')
    parser.add_argument('--primitive-mm-per-unit', type=float, help='Scale of track, via and pad fields (required with --out)')
    parsed = parser.parse_args()
    if parsed.out and not parsed.primitive_mm_per_unit:
        parser.error('--out needs --primitive-mm-per-unit (checked against known geometry)')
    if parsed.out and not parsed.pour_stroke_mm:
        print('warning: --out without --pour-stroke-mm writes fill rings, not the copper edge', file=sys.stderr)
    asyncio.run(main(parsed))
