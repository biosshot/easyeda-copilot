import {
    PCB_GEOMETRY_FORMAT,
    type PcbGeometryDump,
    type PcbGeometryPad,
    type PcbGeometryRequest,
    type PcbGeometrySources,
    type PcbGeometryWindow,
} from "@copilot/shared/types/pcb/geometry";
import { isCopperLayerId, pcbLayerName } from "@copilot/shared/types/pcb/shared";
import { polygonSourceToPoints, rawSourcesFromComplex } from "./pcb";
import { milToMm, round, safeString } from "./utils";

/** Parts are read in batches of this size: each one costs a getPrimitivesBBox and a getAllPinsByPrimitiveId call. */
const PART_READ_CONCURRENCY = 8;
/** A part is read when its origin lies within this distance of the window; its bbox then decides. */
const PART_WINDOW_MARGIN_MM = 10;
const MULTI_LAYER = 12;
const BOARD_OUTLINE_LAYER = 11;
const BOTTOM_LAYER = 2;

type Box = { minX: number; minY: number; maxX: number; maxY: number };

/** Poured fill coordinates and stroke widths are in 10-mil units. */
const pouredToMm = (value: number) => round(value * 0.254);
/** Pad holes from getAllPinsByPrimitiveId are in 10-mil units; from pcb_PrimitivePad.getAll() in mil. */
const pinHoleToMm = pouredToMm;
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** Run a getter that an older editor may lack; a missing method throws synchronously. */
async function attempt<T>(read: () => T | Promise<T>): Promise<T | undefined> {
    try {
        return await read();
    } catch {
        return undefined;
    }
}

async function inBatches<T, R>(items: T[], size: number, read: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let index = 0; index < items.length; index += size) {
        out.push(...await Promise.all(items.slice(index, index + size).map(read)));
    }
    return out;
}

function windowBox(window: PcbGeometryWindow, margin = 0): Box {
    return { minX: window.x - margin, minY: window.y - margin, maxX: window.x + window.width + margin, maxY: window.y + window.height + margin };
}

function overlaps(a: Box, b: Box) {
    return a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;
}

function pointBox(x: number, y: number, radius = 0): Box {
    return { minX: x - radius, minY: y - radius, maxX: x + radius, maxY: y + radius };
}

function sourcesBox(sources: PcbGeometrySources): Box | undefined {
    let box: Box | undefined;
    for (const ring of sources) {
        for (const p of polygonSourceToPoints(ring as TPCB_PolygonSourceArray)) {
            box = box
                ? { minX: Math.min(box.minX, p.x), minY: Math.min(box.minY, p.y), maxX: Math.max(box.maxX, p.x), maxY: Math.max(box.maxY, p.y) }
                : pointBox(p.x, p.y);
        }
    }
    return box;
}

/** Endpoints grown by the arc's diameter: every point of the arc is within 2r of either end. */
function arcBox(x1: number, y1: number, x2: number, y2: number, angle: number, width: number): Box {
    const chord = Math.hypot(x2 - x1, y2 - y1);
    const half = Math.abs(Math.sin((angle * Math.PI / 180) / 2));
    const reach = (half > 1e-6 ? chord / half : chord) + width / 2;
    return { minX: Math.min(x1, x2) - reach, minY: Math.min(y1, y2) - reach, maxX: Math.max(x1, x2) + reach, maxY: Math.max(y1, y2) + reach };
}

/** Pad shape numbers in mm, for the shapes whose numbers are all lengths. */
function padShape(shape: unknown): Pick<PcbGeometryPad, 'shape' | 'shape_native'> {
    if (!Array.isArray(shape) || typeof shape[0] !== 'string') return { shape: null, ...(shape ? { shape_native: shape as unknown[] } : {}) };
    if (['RECT', 'ELLIPSE', 'OVAL'].includes(shape[0])) {
        return { shape: shape.map(v => typeof v === 'number' ? milToMm(v) : v) };
    }
    if (shape[0] === 'POLYGON' && Array.isArray(shape[1])) {
        return { shape: ['POLYGON', rawSourcesFromComplex(shape[1], milToMm)] };
    }
    // NGON and other forms carry counts beside lengths; leave them as read.
    return { shape: null, shape_native: shape as unknown[] };
}

type NativePad = {
    getState_PrimitiveId(): string; getState_PadNumber(): string; getState_Net(): string | undefined; getState_Layer(): number;
    getState_X(): number; getState_Y(): number; getState_Rotation(): number; getState_Pad(): unknown;
    getState_Hole?(): unknown; getState_HoleOffsetX?(): number; getState_HoleOffsetY?(): number; getState_HoleRotation?(): number;
};

/** One pad record: shape and hole from the pcb_PrimitivePad record when there is one (mil), else from the pin. */
async function padRecord(pin: NativePad, full: NativePad | undefined, warn: (text: string) => void): Promise<PcbGeometryPad> {
    const source = full ?? pin;
    const holeRaw = await attempt(() => source.getState_Hole?.());
    const toHoleMm = full ? milToMm : pinHoleToMm;
    let hole: PcbGeometryPad['hole'];
    let holeDiameter: number | undefined;
    if (Array.isArray(holeRaw) && typeof holeRaw[0] === 'string' && typeof holeRaw[1] === 'number' && holeRaw[1] > 0) {
        const width = toHoleMm(holeRaw[1]);
        const height = typeof holeRaw[2] === 'number' ? toHoleMm(holeRaw[2]) : undefined;
        hole = { kind: holeRaw[0], width, ...(height !== undefined ? { height } : {}) };
        if (full) {
            hole.offset_x = milToMm(num(await attempt(() => full.getState_HoleOffsetX?.())));
            hole.offset_y = milToMm(num(await attempt(() => full.getState_HoleOffsetY?.())));
            hole.rotation = num(await attempt(() => full.getState_HoleRotation?.()));
        } else {
            warn('some pad holes come from the pin record (10-mil units) without offsets');
        }
        if (holeRaw[0] === 'ROUND') holeDiameter = width;
    }
    return {
        id: safeString(pin.getState_PrimitiveId()) ?? '',
        number: safeString(pin.getState_PadNumber()) ?? '',
        net: safeString(pin.getState_Net()) ?? '',
        layer: num(pin.getState_Layer()),
        x: milToMm(pin.getState_X()),
        y: milToMm(pin.getState_Y()),
        rotation: num(pin.getState_Rotation()),
        ...padShape(await attempt(() => source.getState_Pad())),
        ...(hole ? { hole } : {}),
        ...(holeDiameter !== undefined ? { hole_diameter: holeDiameter } : {}),
    };
}

/**
 * Read every primitive the filter keeps, in mm. The window is applied before the per-part
 * native calls, which run in small batches; pad ownership comes from each part's pins.
 */
export async function getPcbGeometry(request: PcbGeometryRequest = {}): Promise<PcbGeometryDump> {
    const window = request.bbox ? windowBox(request.bbox) : undefined;
    const layerSet = request.layers?.length ? new Set(request.layers) : undefined;
    const netSet = request.nets?.length ? new Set(request.nets) : undefined;
    const anyCopper = !layerSet || [...layerSet].some(isCopperLayerId);
    const keepLayer = (layer: number) => !layerSet || layerSet.has(layer) || (layer === MULTI_LAYER && anyCopper);
    const keepNet = (net: string) => !netSet || netSet.has(net);
    const inWindow = (box: Box | undefined) => !window || (box !== undefined && overlaps(box, window));
    const warnings = new Set<string>();
    const warn = (text: string) => warnings.add(text);
    const usedLayers = new Set<number>();
    const use = (layer: number) => { usedLayers.add(layer); return layer; };
    // Only the filter keys: the request body also carries the bridge's own transport fields.
    const filter: PcbGeometryRequest = {
        ...(request.bbox ? { bbox: request.bbox } : {}),
        ...(request.layers ? { layers: request.layers } : {}),
        ...(request.nets ? { nets: request.nets } : {}),
    };
    /** A native getAll; a failure leaves its section empty with a warning, so it does not read as an empty board. */
    const readAll = async <T>(what: string, section: string, read: () => Promise<T[]>): Promise<{ items: T[]; ok: boolean }> => {
        try {
            return { items: await read() ?? [], ok: true };
        } catch (error) {
            warn(`${what}.getAll() failed (${(error as Error)?.message ?? String(error)}): ${section}`);
            return { items: [], ok: false };
        }
    };

    const outline: PcbGeometryDump['outline'] = [];
    const polylines: PcbGeometryDump['polylines'] = [];
    for (const polyline of (await readAll('pcb_PrimitivePolyline', 'the outline and polylines are empty', () => eda.pcb_PrimitivePolyline.getAll())).items) {
        const layer = num(polyline.getState_Layer());
        const sources = rawSourcesFromComplex(polyline.getState_Polygon().getSource(), milToMm);
        if (layer === BOARD_OUTLINE_LAYER) {
            if (sources.length) outline.push({ id: polyline.getState_PrimitiveId(), sources });
            continue;
        }
        const net = safeString(await attempt(() => polyline.getState_Net())) ?? '';
        if (!sources.length || !keepLayer(layer) || !keepNet(net) || !inWindow(sourcesBox(sources))) continue;
        const width = milToMm(num(await attempt(() => polyline.getState_LineWidth())));
        polylines.push({ id: polyline.getState_PrimitiveId(), net, layer: use(layer), width, sources });
    }
    if (outline.length) use(BOARD_OUTLINE_LAYER);

    const tracks: PcbGeometryDump['tracks'] = [];
    const lines: PcbGeometryDump['lines'] = [];
    for (const l of (await readAll('pcb_PrimitiveLine', 'tracks and lines are empty', () => eda.pcb_PrimitiveLine.getAll())).items) {
        const layer = num(l.getState_Layer());
        const net = safeString(l.getState_Net()) ?? '';
        const [x1, y1, x2, y2, width] = [l.getState_StartX(), l.getState_StartY(), l.getState_EndX(), l.getState_EndY(), l.getState_LineWidth()].map(milToMm);
        const box = { minX: Math.min(x1, x2) - width / 2, minY: Math.min(y1, y2) - width / 2, maxX: Math.max(x1, x2) + width / 2, maxY: Math.max(y1, y2) + width / 2 };
        if (!keepLayer(layer) || !keepNet(net) || !inWindow(box)) continue;
        const record = { id: l.getState_PrimitiveId(), net, layer: use(layer), width, points: [[x1, y1], [x2, y2]] as [[number, number], [number, number]] };
        (isCopperLayerId(layer) ? tracks : lines).push(record);
    }

    const arcs: PcbGeometryDump['arcs'] = [];
    for (const a of (await readAll('pcb_PrimitiveArc', 'arcs are empty', () => eda.pcb_PrimitiveArc.getAll())).items) {
        const layer = num(a.getState_Layer());
        const net = safeString(a.getState_Net()) ?? '';
        const [x1, y1, x2, y2, width] = [a.getState_StartX(), a.getState_StartY(), a.getState_EndX(), a.getState_EndY(), a.getState_LineWidth()].map(milToMm);
        const angle = num(a.getState_ArcAngle());
        if (!keepLayer(layer) || !keepNet(net) || !inWindow(arcBox(x1, y1, x2, y2, angle, width))) continue;
        arcs.push({ id: a.getState_PrimitiveId(), net, layer: use(layer), width, start: [x1, y1], end: [x2, y2], angle });
    }

    const vias: PcbGeometryDump['vias'] = [];
    for (const v of (await readAll('pcb_PrimitiveVia', 'vias are empty', () => eda.pcb_PrimitiveVia.getAll())).items) {
        const net = safeString(v.getState_Net()) ?? '';
        const [x, y, diameter, drill] = [v.getState_X(), v.getState_Y(), v.getState_Diameter(), v.getState_HoleDiameter()].map(milToMm);
        if (!anyCopper || !keepNet(net) || !inWindow(pointBox(x, y, diameter / 2))) continue;
        vias.push({ id: v.getState_PrimitiveId(), net, x, y, diameter, drill });
    }

    // Every pad record, by board id: shapes and holes in mil. Ownership comes from the parts' pins below.
    const padById = new Map<string, NativePad>();
    for (const p of (await readAll('pcb_PrimitivePad', 'free pads are empty and part pad holes come from the pin records',
        () => eda.pcb_PrimitivePad.getAll())).items as unknown as NativePad[]) padById.set(p.getState_PrimitiveId(), p);

    const allParts = (await readAll('pcb_PrimitiveComponent', 'components are empty and their pads are listed as free board pads',
        () => eda.pcb_PrimitiveComponent.getAll())).items;
    const reach = request.bbox ? windowBox(request.bbox, PART_WINDOW_MARGIN_MM) : undefined;
    // State pad ids can be footprint-local, but a match still marks a pad as owned when its part is not read.
    const ownedIds = new Set<string>();
    const candidates = allParts.filter(part => !reach || overlaps(pointBox(milToMm(part.getState_X()), milToMm(part.getState_Y())), reach));
    const candidateSet = new Set(candidates);
    /** Pads of the parts left unread by the window: not free pads, and not in any part's record either. */
    const unreadOwned = new Set<string>();
    for (const part of allParts) for (const statePad of await attempt(() => part.getState_Pads()) ?? []) {
        const id = safeString(statePad.primitiveId);
        if (!id) continue;
        ownedIds.add(id);
        if (!candidateSet.has(part)) unreadOwned.add(id);
    }
    let partsRead = 0;
    const read = await inBatches(candidates, PART_READ_CONCURRENCY, async part => {
        const id = part.getState_PrimitiveId();
        const [box, pins] = await Promise.all([
            attempt(() => eda.pcb_Primitive.getPrimitivesBBox([id])),
            attempt(() => eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id)),
        ]);
        partsRead++;
        if (!pins) warn(`pins of ${safeString(part.getState_Designator()) || id} could not be read: that part has no pads in the dump`);
        return { part, id, box, pins: (pins ?? []) as unknown as NativePad[] };
    });
    const components: PcbGeometryDump['components'] = [];
    for (const { part, id, box, pins } of read) {
        for (const pin of pins) ownedIds.add(pin.getState_PrimitiveId());
        const x = milToMm(part.getState_X()), y = milToMm(part.getState_Y());
        const bbox = box ? { left: milToMm(box.minX), right: milToMm(box.maxX), bottom: milToMm(box.minY), top: milToMm(box.maxY) } : undefined;
        if (window && !overlaps(bbox ? { minX: bbox.left, minY: bbox.bottom, maxX: bbox.right, maxY: bbox.top } : pointBox(x, y), window)) continue;
        const pads: PcbGeometryPad[] = [];
        for (const pin of pins) {
            const record = await padRecord(pin, padById.get(pin.getState_PrimitiveId()), warn);
            if (keepLayer(record.layer) && keepNet(record.net)) { use(record.layer); pads.push(record); }
        }
        if (netSet && !pads.length) continue;
        const layer = num(part.getState_Layer());
        components.push({
            id, designator: safeString(part.getState_Designator()) ?? '', x, y, rotation: num(part.getState_Rotation()),
            layer: use(layer), side: layer === BOTTOM_LAYER ? 'bottom' : 'top', ...(bbox ? { bbox } : {}), pads,
        });
    }

    const pads: PcbGeometryPad[] = [];
    let unreadInWindow = 0;
    for (const [id, pad] of padById) {
        if (unreadOwned.has(id) && window && keepLayer(num(pad.getState_Layer())) && keepNet(safeString(pad.getState_Net()) ?? '')
            && inWindow(pointBox(milToMm(pad.getState_X()), milToMm(pad.getState_Y())))) unreadInWindow++;
        if (ownedIds.has(id)) continue;
        const record = await padRecord(pad, pad, warn);
        if (!keepLayer(record.layer) || !keepNet(record.net) || !inWindow(pointBox(record.x, record.y))) continue;
        use(record.layer);
        pads.push(record);
    }

    if (unreadInWindow) {
        warn(`${unreadInWindow} pad(s) in the window belong to parts whose origin is more than ${PART_WINDOW_MARGIN_MM} mm outside it and are left out; widen bbox to include them`);
    }

    const pours: PcbGeometryDump['pours'] = [];
    const pourById = new Map<string, { net: string; layer: number }>();
    const pourRead = await readAll('pcb_PrimitivePour', 'pours are empty and poured fills are left out', () => eda.pcb_PrimitivePour.getAll());
    for (const pour of pourRead.items) {
        const id = pour.getState_PrimitiveId();
        const net = safeString(pour.getState_Net()) ?? '';
        const layer = num(pour.getState_Layer());
        pourById.set(id, { net, layer });
        const sources = rawSourcesFromComplex(pour.getState_ComplexPolygon().getSource(), milToMm);
        if (!keepLayer(layer) || !keepNet(net) || !inWindow(sourcesBox(sources))) continue;
        const name = safeString(await attempt(() => pour.getState_PourName()));
        const priority = await attempt(() => pour.getState_PourPriority());
        const lineWidth = await attempt(() => pour.getState_LineWidth());
        pours.push({
            id, net, layer: use(layer), ...(name ? { name } : {}), ...(typeof priority === 'number' ? { priority } : {}),
            ...(typeof lineWidth === 'number' ? { line_width_native: lineWidth } : {}), sources,
        });
    }

    const fills: PcbGeometryDump['fills'] = [];
    // Without the pours no fill has an owner: leave the fills out under the pour warning.
    const pouredRead = pourRead.ok ? await readAll('pcb_PrimitivePoured', 'poured fills are empty', () => eda.pcb_PrimitivePoured.getAll()) : { items: [] };
    for (const poured of pouredRead.items) {
        const pourId = poured.getState_PourPrimitiveId();
        const owner = pourById.get(pourId);
        if (!owner) { warn(`poured fill of unknown pour ${pourId} left out`); continue; }
        if (!keepLayer(owner.layer) || !keepNet(owner.net)) continue;
        for (const fill of poured.getState_PourFills() ?? []) {
            const path = fill.path;
            const src = typeof path.getSourceStrictComplex === 'function' ? path.getSourceStrictComplex() : path.getSource();
            const sources = rawSourcesFromComplex(src, pouredToMm);
            if (!sources.length || !inWindow(sourcesBox(sources))) continue;
            fills.push({ pour_id: pourId, net: owner.net, layer: use(owner.layer), fill: Boolean(fill.fill), line_width: pouredToMm(num(fill.lineWidth)), sources });
        }
    }

    const explicitFills: PcbGeometryDump['explicit_fills'] = [];
    for (const f of (await readAll('pcb_PrimitiveFill', 'explicit fills are empty', () => eda.pcb_PrimitiveFill.getAll())).items) {
        const net = safeString(f.getState_Net()) ?? '';
        const layer = num(f.getState_Layer());
        const sources = rawSourcesFromComplex(f.getState_ComplexPolygon().getSource(), milToMm);
        if (!sources.length || !keepLayer(layer) || !keepNet(net) || !inWindow(sourcesBox(sources))) continue;
        explicitFills.push({ id: f.getState_PrimitiveId(), net, layer: use(layer), sources });
    }

    const regions: PcbGeometryDump['regions'] = [];
    for (const r of (await readAll('pcb_PrimitiveRegion', 'regions are empty', () => eda.pcb_PrimitiveRegion.getAll())).items) {
        const layer = num(r.getState_Layer());
        const sources = rawSourcesFromComplex(r.getState_ComplexPolygon().getSource(), milToMm);
        if (!sources.length || !keepLayer(layer) || !inWindow(sourcesBox(sources))) continue;
        const name = safeString(await attempt(() => r.getState_RegionName()));
        const ruleTypes = await attempt(() => r.getState_RuleType());
        regions.push({
            id: r.getState_PrimitiveId(), layer: use(layer), ...(name ? { name } : {}),
            rule_types: Array.isArray(ruleTypes) ? ruleTypes.map(Number) : [], sources,
        });
    }

    const layers: Record<string, string> = {};
    for (const id of [...usedLayers].sort((a, b) => a - b)) layers[id] = pcbLayerName(id);
    return {
        format: PCB_GEOMETRY_FORMAT,
        units: 'mm',
        fill_ring_is_stroke_centerline: true,
        filter,
        layers,
        outline, polylines, tracks, lines, arcs, vias, components, pads, pours, fills, explicit_fills: explicitFills, regions,
        counts: {
            outline: outline.length, polylines: polylines.length, tracks: tracks.length, lines: lines.length, arcs: arcs.length, vias: vias.length,
            components: components.length, component_pads: components.reduce((sum, c) => sum + c.pads.length, 0),
            components_read: partsRead, components_on_board: allParts.length, pads: pads.length,
            pours: pours.length, fills: fills.length, explicit_fills: explicitFills.length, regions: regions.length,
        },
        warnings: [...warnings],
    };
}
