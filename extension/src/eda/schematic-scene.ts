// SchematicScene v1 readback: the geometry of the current schematic page as data,
// so agents can check a page without rendering it. The contract is fixed in
// shared/types/schematic-scene.ts; this file only produces it.
//
// The builder (buildSchematicScene, clipScene and helpers) is pure and works on
// plain data. readSchematicScene() is the thin reader over the native `eda` API.
// It never writes to the document. Every native read is optional: a failure
// becomes a `warnings` entry, not an error.

import type {
    SceneNetSymbol, ScenePart, ScenePin, SceneRect, SceneText, SceneWire, SchematicScene,
} from '@copilot/shared/types/schematic-scene';
import { DRAWING_SHEETS, sheetUsableArea } from './schematic-page-geometry';
import { withTimeout } from '../timeout';

type Point = [number, number];
type NativeBox = { minX: number; minY: number; maxX: number; maxY: number };

export interface RawScenePin {
    number: string;
    name: string;
    x: number;
    y: number;
    noConnected?: boolean;
}

export interface RawSceneComponent {
    id: string;
    /** `getState_ComponentType()`: 'part', 'sheet', 'netflag', 'netport', 'netlabel', 'offPageConnector', ... */
    componentType: string;
    designator?: string;
    subPartName?: string;
    name?: string;
    deviceName?: string;
    manufacturerId?: string;
    supplierId?: string;
    otherProperty?: Record<string, unknown>;
    net?: string;
    x: number;
    y: number;
    rotation: number;
    mirror: boolean;
    pins: RawScenePin[];
    nativeBBox?: NativeBox;
}

export interface RawSceneWire {
    id: string;
    net?: string;
    line: unknown;
}

export interface RawSceneAttribute {
    id: string;
    parentId: string;
    key: string;
    value: string;
    keyVisible: boolean;
    valueVisible: boolean;
    x: number | null;
    y: number | null;
    rotation: number | null;
    fontSize: number | null;
    alignMode: number | null;
    nativeBBox?: NativeBox;
}

export interface RawSceneText {
    id: string;
    content: string;
    x: number;
    y: number;
    rotation: number;
    fontSize: number | null;
    alignMode: number | null;
    nativeBBox?: NativeBox;
}

export interface RawScenePage {
    /** Title block data of `dmt_Schematic.getCurrentSchematicPageInfo()`, flattened to values. */
    titleBlock?: Record<string, unknown>;
    showTitleBlock?: boolean;
}

export interface RawSchematicScene {
    documentUuid?: string;
    components: RawSceneComponent[];
    wires: RawSceneWire[];
    attributes: RawSceneAttribute[];
    texts: RawSceneText[];
    page?: RawScenePage;
    /** Netlist mapping "DESIGNATOR.PIN" -> net, as get_schematic resolves it. */
    pinNets?: Map<string, string>;
    warnings?: string[];
}

/** Font size used when an attribute or text has `fontSize: null` (editor default). */
export const DEFAULT_FONT_SIZE = 7;
/** Average glyph advance as a fraction of the font size, for estimated text boxes. */
export const CHAR_WIDTH_RATIO = 0.6;
/** Body margin added on a side of a part that has no pins, for pin-estimated boxes. */
export const PART_BODY_PAD = 10;
const EPS = 0.5;
const MAX_LISTED = 20;

const PART_TYPES = new Set(['part', 'block_symbol']);
const SYMBOL_KINDS: Record<string, SceneNetSymbol['kind']> = {
    netport: 'netport',
    netlabel: 'netlabel',
    offPageConnector: 'offpage',
    short_symbol: 'other',
    nonElectrical_symbol: 'other',
    diffPairsFlag: 'other',
};

export const r2 = (value: number) => {
    const rounded = Math.round(value * 100) / 100;
    return rounded === 0 ? 0 : rounded;
};

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const pointKey = (x: number, y: number) => `${r2(x)},${r2(y)}`;
/** Within 0.01 of an integer (rotation leaves ~1e-13 drift, an off-grid part puts pins on .5). */
const onUnit = (v: number) => Math.abs(v - Math.round(v)) < 0.01;

function rect(x0: number, y0: number, x1: number, y1: number): SceneRect {
    return { x0: r2(Math.min(x0, x1)), y0: r2(Math.min(y0, y1)), x1: r2(Math.max(x0, x1)), y1: r2(Math.max(y0, y1)) };
}

function boundsOf(points: Point[]): SceneRect | undefined {
    if (!points.length) return undefined;
    const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
    return rect(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
}

export function rectsIntersect(a: SceneRect, b: SceneRect) {
    return a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;
}

function containsAll(box: SceneRect, points: Point[], tolerance = EPS) {
    return points.every(([x, y]) => x >= box.x0 - tolerance && x <= box.x1 + tolerance
        && y >= box.y0 - tolerance && y <= box.y1 + tolerance);
}

/**
 * Accept a native `getPrimitivesBBox` result only when it contains the points
 * that must lie in it (pins, or a text anchor). Its Y sign is not documented,
 * so a Y-negated box is tried second.
 */
export function checkNativeBox(native: NativeBox | undefined, mustContain: Point[]): { box?: SceneRect; status: 'absent' | 'rejected' | 'direct' | 'flipped' } {
    if (!native || ![native.minX, native.minY, native.maxX, native.maxY].every(finite)) return { status: 'absent' };
    const direct = rect(native.minX, native.minY, native.maxX, native.maxY);
    if (containsAll(direct, mustContain)) return { box: direct, status: 'direct' };
    const flipped = rect(native.minX, -native.maxY, native.maxX, -native.minY);
    return containsAll(flipped, mustContain) ? { box: flipped, status: 'flipped' } : { status: 'rejected' };
}

/** Rotate a local offset clockwise by `degrees`, the API convention (rot 90 maps (x, y) to (y, -x)). */
function rotateCw([x, y]: Point, degrees: number): Point {
    const radians = -degrees * Math.PI / 180;
    const cos = Math.round(Math.cos(radians) * 1e9) / 1e9, sin = Math.round(Math.sin(radians) * 1e9) / 1e9;
    return [x * cos - y * sin, x * sin + y * cos];
}

function placedBox(anchor: Point, local: SceneRect, degrees: number): SceneRect {
    const corners: Point[] = [[local.x0, local.y0], [local.x1, local.y0], [local.x0, local.y1], [local.x1, local.y1]]
        .map(corner => rotateCw(corner as Point, degrees))
        .map(([dx, dy]) => [anchor[0] + dx, anchor[1] + dy]);
    return boundsOf(corners)!;
}

/**
 * Text box from font size x length. alignMode follows ESCH_PrimitiveTextAlignMode
 * (1 LEFT_TOP ... 9 RIGHT_BOTTOM); null is treated as LEFT_BOTTOM. The box turns
 * about the anchor with the same clockwise convention as parts.
 */
export function estimateTextBox(text: string, x: number, y: number, fontSize: number | null, alignMode: number | null, rotation: number | null): SceneRect {
    const size = finite(fontSize) && fontSize > 0 ? fontSize : DEFAULT_FONT_SIZE;
    const lines = text.split(/\r?\n/);
    const width = Math.max(1, ...lines.map(line => line.length)) * size * CHAR_WIDTH_RATIO;
    const height = lines.length * size;
    const mode = finite(alignMode) && alignMode >= 1 && alignMode <= 9 ? alignMode : 3;
    const column = Math.floor((mode - 1) / 3); // 0 left, 1 centre, 2 right
    const row = (mode - 1) % 3;                // 0 top, 1 middle, 2 bottom
    const left = column === 0 ? 0 : column === 1 ? -width / 2 : -width;
    const bottom = row === 0 ? -height : row === 1 ? -height / 2 : 0;
    return placedBox([x, y], { x0: left, y0: bottom, x1: left + width, y1: bottom + height }, finite(rotation) ? rotation : 0);
}

// ---------------------------------------------------------------------------
// Wires

/**
 * Decode `ISCH_PrimitiveWire.getState_Line()`. Observed on EasyEDA 3.x: a flat
 * list of 4-number segments. The typings describe polylines `[x1,y1,x2,y2,x3,y3]`
 * and arrays of them. Nested arrays are read as polylines, flat lists whose
 * length is a multiple of 4 as segments, other even flat lists as one polyline.
 */
export function wireSegments(line: unknown, warn?: (message: string) => void): [Point, Point][] {
    const segments: [Point, Point][] = [];
    const polyline = (values: number[]) => {
        for (let i = 0; i + 3 < values.length; i += 2) {
            segments.push([[values[i], values[i + 1]], [values[i + 2], values[i + 3]]]);
        }
    };
    if (!Array.isArray(line) || !line.length) return segments;
    if (Array.isArray(line[0])) {
        for (const part of line) {
            if (!Array.isArray(part) || part.length < 4 || part.length % 2 || !part.every(finite)) {
                warn?.('malformed polyline skipped');
                continue;
            }
            polyline(part);
        }
    } else if (!line.every(finite) || line.length % 2 || line.length < 4) {
        warn?.(`unreadable line of ${line.length} values`);
    } else if (line.length % 4 === 0) {
        for (let i = 0; i < line.length; i += 4) {
            segments.push([[line[i], line[i + 1]], [line[i + 2], line[i + 3]]]);
        }
    } else {
        warn?.('read as one polyline');
        polyline(line);
    }
    return segments
        .map(([a, b]) => [[r2(a[0]), r2(a[1])], [r2(b[0]), r2(b[1])]] as [Point, Point])
        .filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1]);
}

/**
 * The point of a zero-length wire (every vertex of its line on one point), such as the dot EasyEDA puts under a
 * flag or port on a pin. {@link wireSegments} returns no segment for it. Undefined for any other line.
 */
export function zeroLengthWirePoint(line: unknown): Point | undefined {
    const flat = Array.isArray(line) ? (line as unknown[]).flat(Infinity) : [];
    if (flat.length < 2 || flat.length % 2 || !flat.every(finite)) return undefined;
    const x = r2(flat[0] as number), y = r2(flat[1] as number);
    for (let i = 2; i < flat.length; i += 2) {
        if (r2(flat[i] as number) !== x || r2(flat[i + 1] as number) !== y) return undefined;
    }
    return [x, y];
}

/** Join segments into maximal polylines that never pass through a branch point. */
export function stitchSegments(segments: [Point, Point][]): Point[][] {
    const key = (p: Point) => `${p[0]},${p[1]}`;
    const at = new Map<string, number[]>();
    segments.forEach(([a, b], index) => {
        for (const p of [a, b]) at.set(key(p), [...(at.get(key(p)) ?? []), index]);
    });
    const used = new Array(segments.length).fill(false);
    const extend = (chain: Point[]) => {
        for (;;) {
            const end = chain[chain.length - 1];
            const touching = at.get(key(end)) ?? [];
            if (touching.length !== 2) return;
            const next = touching.find(index => !used[index]);
            if (next === undefined) return;
            used[next] = true;
            const [a, b] = segments[next];
            chain.push(key(a) === key(end) ? b : a);
        }
    };
    const polylines: Point[][] = [];
    segments.forEach(([a, b], index) => {
        if (used[index]) return;
        used[index] = true;
        const chain: Point[] = [a, b];
        extend(chain);
        chain.reverse();
        extend(chain);
        chain.reverse();
        polylines.push(chain);
    });
    return polylines;
}

// ---------------------------------------------------------------------------
// Parts

/**
 * Pin side from where the pin sits on the hull of all pin points (and the origin). A pin on a
 * hull corner goes to the axis on which it lies further from the part origin
 * (usually the body centre), then to the edge that holds more pins; otherwise
 * the side stays unknown. Pin rotation is not used: its meaning on placed
 * parts is not verified.
 */
export function pinSides(pins: Point[], origin?: Point): (ScenePin['side'])[] {
    if (!pins.length) return [];
    // The origin usually lies in the body, so it widens the hull of a one-sided part.
    const hull = boundsOf(origin ? [...pins, origin] : pins)!;
    const wide = hull.x1 - hull.x0 > EPS, tall = hull.y1 - hull.y0 > EPS;
    const onEdge = ([x, y]: Point) => {
        const sides: NonNullable<ScenePin['side']>[] = [];
        if (wide && Math.abs(x - hull.x0) <= EPS) sides.push('left');
        if (wide && Math.abs(x - hull.x1) <= EPS) sides.push('right');
        if (tall && Math.abs(y - hull.y0) <= EPS) sides.push('bottom');
        if (tall && Math.abs(y - hull.y1) <= EPS) sides.push('top');
        return sides;
    };
    const candidates = pins.map(onEdge);
    const count = new Map<string, number>();
    for (const sides of candidates) for (const side of sides) count.set(side, (count.get(side) ?? 0) + 1);
    return candidates.map((sides, index) => {
        if (sides.length <= 1) return sides[0];
        if (origin) {
            const dx = Math.abs(pins[index][0] - origin[0]), dy = Math.abs(pins[index][1] - origin[1]);
            if (Math.abs(dx - dy) > EPS) {
                const horizontal = dx > dy;
                const side = sides.find(s => (s === 'left' || s === 'right') === horizontal);
                if (side) return side;
            }
        }
        const ranked = [...sides].sort((a, b) => count.get(b)! - count.get(a)!);
        return count.get(ranked[0])! > count.get(ranked[1])! ? ranked[0] : undefined;
    });
}

/** Hull of the pins and the origin, padded by PART_BODY_PAD on every side that carries no pin. */
export function estimatePartBox(origin: Point, pins: Point[], sides: (ScenePin['side'])[]): SceneRect {
    const hull = boundsOf([...pins, origin])!;
    const has = new Set(sides);
    return rect(
        hull.x0 - (has.has('left') ? 0 : PART_BODY_PAD),
        hull.y0 - (has.has('bottom') ? 0 : PART_BODY_PAD),
        hull.x1 + (has.has('right') ? 0 : PART_BODY_PAD),
        hull.y1 + (has.has('top') ? 0 : PART_BODY_PAD),
    );
}

function nearestSide(box: SceneRect, [x, y]: Point): ScenePin['side'] {
    const distances: [NonNullable<ScenePin['side']>, number][] = [
        ['left', Math.abs(x - box.x0)], ['right', Math.abs(box.x1 - x)],
        ['bottom', Math.abs(y - box.y0)], ['top', Math.abs(box.y1 - y)],
    ];
    distances.sort((a, b) => a[1] - b[1]);
    return distances[1][1] - distances[0][1] > EPS ? distances[0][0] : undefined;
}

/** Same rule as get_schematic: the visible value of a part. */
export function partValue(component: RawSceneComponent): string | undefined {
    const name = component.name ?? '';
    let value: string | undefined;
    if (name.includes('Manufacturer Part')) value = component.manufacturerId;
    else if (name.includes('Value')) value = component.otherProperty?.Value?.toString();
    else if (name && name[0] !== '=') value = name;
    return (value || component.manufacturerId || undefined)?.toString();
}

/** `alone`: no other part on the page has this designator, so a ".1" sub-part name is a single-part symbol. */
function sceneDesignator(component: RawSceneComponent, alone: boolean) {
    const designator = (component.designator ?? '').trim();
    const section = component.subPartName?.match(/\.(\d+)$/)?.[1];
    if (!section || /\.\d+$/.test(designator) || (alone && section === '1')) return designator;
    return `${designator}.${section}`;
}

// ---------------------------------------------------------------------------
// Net symbols, sheet, texts

const GROUND_NAME = /gnd|ground|vss|earth/i;

export function netSymbolKind(component: RawSceneComponent): SceneNetSymbol['kind'] {
    if (component.componentType === 'netflag') {
        const label = [component.deviceName, component.name, component.net].filter(Boolean).join(' ');
        return GROUND_NAME.test(label) ? 'ground' : 'power';
    }
    return SYMBOL_KINDS[component.componentType] ?? 'other';
}

/** Glyph boxes measured on the default flags at rotation 0 (anchor = pin). */
const FLAG_GLYPH: Partial<Record<SceneNetSymbol['kind'], SceneRect>> = {
    ground: { x0: -10.5, y0: -19.5, x1: 10.5, y1: 0 },
    power: { x0: -5.5, y0: 0, x1: 5.5, y1: 10.5 },
};

function property(values: Record<string, unknown> | undefined, name: string) {
    const entry = Object.entries(values ?? {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
    return entry?.[1];
}

function sceneSheet(sheet: RawSceneComponent | undefined, page: RawScenePage | undefined, warn: (message: string) => void): SchematicScene['sheet'] {
    const width = Number(property(sheet?.otherProperty, 'Width') ?? property(page?.titleBlock, 'Width'));
    const height = Number(property(sheet?.otherProperty, 'Height') ?? property(page?.titleBlock, 'Height'));
    if (!(width > 0 && height > 0)) {
        warn('sheet size unavailable; sheet omitted');
        return undefined;
    }
    const x = sheet?.x ?? 0, y = sheet?.y ?? 0;
    if (!sheet) warn('no sheet component; sheet assumed at the origin');
    const result: NonNullable<SchematicScene['sheet']> = { bbox: rect(x, y, x + width, y + height) };
    const symbol = String(property(page?.titleBlock, 'Symbol') ?? '');
    const standard = DRAWING_SHEETS.find(drawing => symbol === `Drawing-Symbol_${drawing.name}`
        && drawing.width === width && drawing.height === height);
    const size = property(sheet?.otherProperty, 'Page Size') ?? property(page?.titleBlock, 'Page Size') ?? standard?.name;
    if (size !== undefined && String(size).trim()) result.size = String(size);
    if (page?.showTitleBlock !== false) {
        const position = String(property(page?.titleBlock, 'Title Block Position') ?? '');
        const block = standard && (position === '' || position === '3') ? sheetUsableArea({ width, height }).titleBlock : undefined;
        if (block) result.titleBlock = rect(x + block.minX, y + block.minY, x + block.maxX, y + block.maxY);
        else warn('title block position unknown (custom or non-standard drawing sheet); titleBlock omitted');
    }
    return result;
}

/** Resolve "={Manufacturer Part}"-style attribute templates for an estimate of the shown text. */
function resolveTemplate(value: string, lookup: (key: string) => string | undefined) {
    if (!value.startsWith('=')) return value;
    return value.slice(1).replace(/\{([^}]*)\}/g, (_, key: string) => lookup(key) ?? key);
}

// ---------------------------------------------------------------------------
// Builder

function listed(names: string[]) {
    return names.length > MAX_LISTED ? `${names.slice(0, MAX_LISTED).join(', ')} and ${names.length - MAX_LISTED} more` : names.join(', ');
}

export function buildSchematicScene(raw: RawSchematicScene): SchematicScene {
    const warnings = [...(raw.warnings ?? [])];
    const warn = (message: string) => { if (!warnings.includes(message)) warnings.push(message); };

    const partComponents = raw.components.filter(c => PART_TYPES.has(c.componentType));
    const sheetComponent = raw.components.find(c => c.componentType === 'sheet');
    const symbolComponents = raw.components.filter(c => !PART_TYPES.has(c.componentType) && c.componentType !== 'sheet');

    // Net symbols first: their anchors name the nets of wires that touch them.
    const flipped: string[] = [];
    const rejected = { parts: [] as string[], symbols: [] as string[], texts: 0 };
    const checked = (native: NativeBox | undefined, mustContain: Point[], name: string, kind: 'parts' | 'symbols' | 'texts') => {
        const result = checkNativeBox(native, mustContain);
        if (result.status === 'flipped') flipped.push(name);
        if (result.status === 'rejected') {
            if (kind === 'texts') rejected.texts++;
            else rejected[kind].push(name);
        }
        return result.box;
    };
    const netSymbols: SceneNetSymbol[] = [];
    const estimatedSymbols: string[] = [];
    for (const component of symbolComponents) {
        const kind = netSymbolKind(component);
        const net = (component.net ?? property(component.otherProperty, 'Global Net Name') ?? '').toString();
        const anchor: Point = [component.x, component.y];
        const symbol: SceneNetSymbol = {
            id: component.id, kind, net,
            x: r2(component.x), y: r2(component.y), rotation: component.rotation,
        };
        const native = checked(component.nativeBBox, [anchor, ...component.pins.map(p => [p.x, p.y] as Point)], net || component.id, 'symbols');
        const glyph = FLAG_GLYPH[kind];
        if (native) symbol.bbox = native;
        else if (glyph) {
            symbol.bbox = placedBox(anchor, glyph, component.rotation);
            estimatedSymbols.push(net || component.id);
        }
        netSymbols.push(symbol);
    }
    const symbolNetAt = new Map<string, string>();
    for (const component of symbolComponents) {
        const symbol = netSymbols.find(s => s.id === component.id)!;
        if (!symbol.net) continue;
        for (const [x, y] of [[component.x, component.y], ...component.pins.map(p => [p.x, p.y])]) {
            symbolNetAt.set(pointKey(x, y), symbol.net);
        }
    }

    // Parts and pins.
    const parts: ScenePart[] = [];
    const estimatedParts: string[] = [];
    const pinNetAt = new Map<string, string>();
    const sharing = new Map<string, number>();
    for (const c of partComponents) sharing.set((c.designator ?? '').trim(), (sharing.get((c.designator ?? '').trim()) ?? 0) + 1);
    const offGrid: string[] = [];
    for (const component of partComponents) {
        const designator = sceneDesignator(component, sharing.get((component.designator ?? '').trim()) === 1);
        if (component.pins.some(p => !onUnit(p.x) || !onUnit(p.y))) offGrid.push(designator || component.id);
        const points = component.pins.map(p => [r2(p.x), r2(p.y)] as Point);
        let sides = pinSides(points, [component.x, component.y]);
        let bbox = checked(component.nativeBBox, points.length ? points : [[component.x, component.y]], designator || component.id, 'parts');
        if (!bbox) {
            bbox = estimatePartBox([component.x, component.y], points, sides);
            estimatedParts.push(designator || component.id);
        }
        sides = sides.map((side, index) => side ?? nearestSide(bbox!, points[index]));
        const base = (component.designator ?? '').trim();
        const pins: ScenePin[] = component.pins.map((pin, index) => {
            const scenePin: ScenePin = { number: String(pin.number), name: pin.name ?? '', x: points[index][0], y: points[index][1] };
            const net = raw.pinNets?.get(`${base}.${pin.number}`);
            if (net) {
                scenePin.net = net;
                pinNetAt.set(pointKey(pin.x, pin.y), net);
            }
            if (pin.noConnected) scenePin.noConnect = true;
            if (sides[index]) scenePin.side = sides[index];
            return scenePin;
        });
        const part: ScenePart = {
            id: component.id, designator,
            x: r2(component.x), y: r2(component.y), rotation: component.rotation, mirror: component.mirror,
            bbox, pins,
        };
        const value = partValue(component);
        if (value) part.value = value;
        if (component.deviceName) part.deviceName = component.deviceName;
        parts.push(part);
    }

    // Wires: the native net name, else the net of a pin or net symbol on a vertex.
    const wires: SceneWire[] = [];
    const wireNetAt = new Map<string, string>();
    // Every point a wire reaches, zero-length wires included: a flag or port on a pin connects only through one.
    const wiredAt = new Set<string>();
    const strayDots: string[] = [];
    let flagDots = 0;
    const symbolAt = new Set(symbolComponents.flatMap(c => [[c.x, c.y], ...c.pins.map(p => [p.x, p.y])]).map(([x, y]) => pointKey(x, y)));
    for (const wire of raw.wires) {
        const segments = wireSegments(wire.line, message => warn(`wire ${wire.id}: ${message}`));
        const polylines = stitchSegments(segments);
        if (!polylines.length) {
            const flat = Array.isArray(wire.line) ? (wire.line as unknown[]).flat(Infinity) : [];
            if (flat.length >= 2 && flat.every(finite)) {
                const key = pointKey(flat[0] as number, flat[1] as number);
                wiredAt.add(key);
                if (symbolAt.has(key)) flagDots++;
                else strayDots.push(wire.id);
            } else warn(`wire ${wire.id}: no readable segments`);
            continue;
        }
        for (const [x, y] of polylines.flat()) wiredAt.add(pointKey(x, y));
        const vertices = polylines.flat();
        const net = wire.net?.trim()
            || vertices.map(([x, y]) => pinNetAt.get(pointKey(x, y)) ?? symbolNetAt.get(pointKey(x, y))).find(Boolean);
        polylines.forEach((points, k) => {
            const sceneWire: SceneWire = { id: polylines.length === 1 ? wire.id : `${wire.id}#${k}`, points };
            if (net) sceneWire.net = net;
            wires.push(sceneWire);
        });
        if (net) for (const [x, y] of vertices) wireNetAt.set(pointKey(x, y), net);
    }

    // Pins the netlist did not name take the net of the wire on them, or of a symbol joined by a wire.
    const unwired: string[] = [];
    const wiredNc: string[] = [];
    for (const part of parts) for (const pin of part.pins) {
        const key = pointKey(pin.x, pin.y);
        const symbolNet = symbolNetAt.get(key);
        if (symbolNet && !wiredAt.has(key)) unwired.push(`${symbolNet} on ${part.designator}.${pin.number}`);
        if (pin.noConnect && wiredAt.has(key)) wiredNc.push(`${part.designator}.${pin.number}`);
        if (pin.net) continue;
        const net = wireNetAt.get(key) ?? (wiredAt.has(key) ? symbolNet : undefined);
        if (net) pin.net = net;
    }
    if (flagDots) warn(`${flagDots} zero-length wire(s) under flags or ports: these connect the symbol to the pin; keep them`);
    if (strayDots.length) warn(`zero-length wire(s) with no flag or port on them (left over from a moved or deleted symbol; may still carry a net): ${listed(strayDots)}`);
    if (unwired.length) warn(`flag or port touching a pin with no wire, not connected (DRC: "endpoints overlap and are not connected"); `
        + `recreate it on the pin or on a stub: ${listed(unwired)}`);
    if (wiredNc.length) warn(`no-connect pin(s) with a wire on them: the marker does not stop the connection, so the pin is on that net: ${listed(wiredNc)}`);
    if (offGrid.length) warn(`pins off the integer grid (wires drawn to rounded coordinates do not connect): ${listed(offGrid)}`);

    // Texts: visible attributes of parts, wires and net symbols, then free texts.
    const texts: SceneText[] = [];
    const partById = new Map(partComponents.map(c => [c.id, c]));
    const symbolIds = new Set(symbolComponents.map(c => c.id));
    const wireIds = new Set(raw.wires.map(w => w.id));
    const siblings = new Map<string, Map<string, string>>();
    for (const attribute of raw.attributes) {
        const map = siblings.get(attribute.parentId) ?? new Map<string, string>();
        map.set(attribute.key, attribute.value);
        siblings.set(attribute.parentId, map);
    }
    let unplacedAttributes = 0;
    for (const attribute of raw.attributes) {
        // A wire's net label: key 'NET' in the document source, 'Name' through sch_PrimitiveAttribute (EasyEDA 3.2, live).
        const isNet = attribute.key.toUpperCase() === 'NET' || (attribute.key === 'Name' && wireIds.has(attribute.parentId));
        const owner = partById.get(attribute.parentId);
        const known = owner || symbolIds.has(attribute.parentId) || wireIds.has(attribute.parentId);
        if (!known && !(isNet && !attribute.parentId)) continue;
        if (!attribute.keyVisible && !attribute.valueVisible) continue;
        if (!finite(attribute.x) || !finite(attribute.y)) {
            unplacedAttributes++;
            continue;
        }
        const value = resolveTemplate(attribute.value ?? '', key => {
            const sibling = siblings.get(attribute.parentId)?.get(key);
            if (sibling !== undefined && !sibling.startsWith('=')) return sibling;
            if (!owner) return undefined;
            if (key === 'Manufacturer Part') return owner.manufacturerId;
            if (key === 'Supplier Part') return owner.supplierId;
            const other = owner.otherProperty?.[key];
            return other === undefined ? undefined : String(other);
        });
        // A wire's NET attribute is drawn as the bare net name.
        const shown = isNet ? (attribute.valueVisible ? value : '')
            : [attribute.keyVisible ? attribute.key : '', attribute.valueVisible ? value : ''].filter(Boolean).join(': ');
        if (!shown) continue;
        const native = checked(attribute.nativeBBox, [[attribute.x, attribute.y]], attribute.id, 'texts');
        const kind: SceneText['kind'] = !owner ? 'other'
            : attribute.key === 'Designator' ? 'designator'
                : attribute.key === 'Name' || attribute.key === 'Value' ? 'value' : 'attribute';
        const text: SceneText = {
            id: attribute.id, kind, text: shown,
            bbox: native ?? estimateTextBox(shown, attribute.x, attribute.y, attribute.fontSize, attribute.alignMode, attribute.rotation),
        };
        if (attribute.parentId) text.ownerId = attribute.parentId;
        if (!native) text.approx = true;
        texts.push(text);
        if (isNet && !owner && !symbolIds.has(attribute.parentId) && attribute.valueVisible && value.trim()) {
            // The label names its own wire: anchor it on that wire's nearest vertex (the text sits a few units off the line).
            let anchor: Point = [r2(attribute.x), r2(attribute.y)];
            let best = Infinity;
            for (const w of wires) {
                if (w.id.split('#')[0] !== attribute.parentId) continue;
                for (const [vx, vy] of w.points) {
                    const d = Math.hypot(vx - attribute.x, vy - attribute.y);
                    if (d < best) { best = d; anchor = [vx, vy]; }
                }
            }
            netSymbols.push({
                id: attribute.id, kind: 'netlabel', net: value.trim(),
                x: anchor[0], y: anchor[1], rotation: finite(attribute.rotation) ? attribute.rotation : 0,
                bbox: text.bbox,
            });
        }
    }
    if (unplacedAttributes) warn(`${unplacedAttributes} visible attribute(s) have no position; skipped`);
    for (const freeText of raw.texts) {
        if (!freeText.content?.trim()) continue;
        const native = checked(freeText.nativeBBox, [[freeText.x, freeText.y]], freeText.id, 'texts');
        const text: SceneText = {
            id: freeText.id, kind: 'free', text: freeText.content,
            bbox: native ?? estimateTextBox(freeText.content, freeText.x, freeText.y, freeText.fontSize, freeText.alignMode, freeText.rotation),
        };
        if (!native) text.approx = true;
        texts.push(text);
    }

    const absentParts = estimatedParts.filter(name => !rejected.parts.includes(name));
    if (absentParts.length) warn(`part bbox estimated from pins (no native bbox): ${listed(absentParts)}`);
    if (rejected.parts.length) warn(`native part bbox rejected (does not hold the pins); estimated from pins: ${listed(rejected.parts)}`);
    if (rejected.symbols.length) warn(`native net symbol bbox rejected (does not hold the anchor): ${listed(rejected.symbols)}`);
    if (rejected.texts) warn(`native text bbox rejected (does not hold the anchor) for ${rejected.texts} text(s); estimated`);
    if (flipped.length) warn(`native bbox accepted with Y negated: ${listed(flipped)}`);
    if (estimatedSymbols.length) warn(`net flag bbox estimated from the default glyph: ${listed(estimatedSymbols)}`);

    const sheet = sceneSheet(sheetComponent, raw.page, warn);
    const scene: SchematicScene = {
        version: 1,
        ...(raw.documentUuid ? { documentUuid: raw.documentUuid } : {}),
        ...(sheet ? { sheet } : {}),
        parts, wires, netSymbols, texts,
    };
    if (warnings.length) scene.warnings = warnings;
    return scene;
}

export function normalizeRegion(region: unknown): SceneRect | undefined {
    if (region === undefined || region === null) return undefined;
    const { x0, y0, x1, y1 } = region as Record<string, unknown>;
    if (![x0, y0, x1, y1].every(finite)) throw new Error('region needs finite x0, y0, x1, y1.');
    return rect(x0 as number, y0 as number, x1 as number, y1 as number);
}

/** Keep the objects whose bbox (or point, or any wire segment) intersects the region. */
export function clipScene(scene: SchematicScene, region: SceneRect): SchematicScene {
    const hit = (box: SceneRect) => rectsIntersect(box, region);
    const pointBox = (x: number, y: number) => ({ x0: x, y0: y, x1: x, y1: y });
    const wireHit = (points: Point[]) => points.some((point, index) => index > 0
        && hit(boundsOf([points[index - 1], point])!)) || (points.length === 1 && hit(pointBox(...points[0])));
    const clipped: SchematicScene = {
        version: 1,
        ...(scene.documentUuid ? { documentUuid: scene.documentUuid } : {}),
        region,
        ...(scene.sheet ? { sheet: scene.sheet } : {}),
        parts: scene.parts.filter(part => hit(part.bbox)),
        wires: scene.wires.filter(wire => wireHit(wire.points)),
        netSymbols: scene.netSymbols.filter(symbol => hit(symbol.bbox ?? pointBox(symbol.x, symbol.y))),
        texts: scene.texts.filter(text => hit(text.bbox)),
    };
    if (scene.junctions) clipped.junctions = scene.junctions.filter(j => hit(pointBox(j.x, j.y)));
    if (scene.warnings) clipped.warnings = scene.warnings;
    return clipped;
}

// ---------------------------------------------------------------------------
// Native reader

const NATIVE_BBOX_TIMEOUT_MS = 2000;
/** The netlist is read last; a hang must not discard the geometry already read. */
const NETLIST_TIMEOUT_MS = 45_000;
const NATIVE_BBOX_MAX_MISSES = 3;

/**
 * `eda.sch_Primitive.getPrimitivesBBox` is beta. Each kind of primitive gets
 * its own reader that stops asking after a few consecutive misses, so a missing
 * or hanging API costs seconds, not one timeout per object.
 */
function nativeBoxReader() {
    let misses = 0;
    return async (id: string): Promise<NativeBox | undefined> => {
        // A bare name: JLCEDA's with(sandbox) binds `eda` in the sandbox, not on globalThis.
        const api = typeof eda === 'undefined' ? undefined : eda?.sch_Primitive;
        if (misses >= NATIVE_BBOX_MAX_MISSES || typeof api?.getPrimitivesBBox !== 'function') return undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const box = await Promise.race([
                Promise.resolve(api.getPrimitivesBBox([id])),
                new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), NATIVE_BBOX_TIMEOUT_MS); }),
            ]);
            if (box && [box.minX, box.minY, box.maxX, box.maxY].every(finite)) {
                misses = 0;
                return box;
            }
        } catch { /* counted as a miss */ } finally {
            clearTimeout(timer);
        }
        misses++;
        return undefined;
    };
}

const safe = <T>(read: () => T, fallback: T): T => {
    try { return read() ?? fallback; } catch { return fallback; }
};

async function readComponent(primitive: ISCH_PrimitiveComponent | ISCH_PrimitiveComponent$1, bbox: (id: string) => Promise<NativeBox | undefined>, warn: (message: string) => void): Promise<RawSceneComponent | undefined> {
    const id = safe(() => primitive.getState_PrimitiveId(), '');
    if (!id) return undefined;
    const componentType = String(safe<string>(() => primitive.getState_ComponentType(), ''));
    const component: RawSceneComponent = {
        id, componentType,
        designator: safe(() => primitive.getState_Designator(), undefined),
        subPartName: safe(() => primitive.getState_SubPartName(), undefined),
        name: safe(() => primitive.getState_Name(), undefined),
        deviceName: safe(() => (primitive.getState_Component() as { name?: string } | undefined)?.name, undefined),
        manufacturerId: safe(() => primitive.getState_ManufacturerId(), undefined),
        supplierId: safe(() => primitive.getState_SupplierId()?.toString(), undefined),
        otherProperty: safe(() => primitive.getState_OtherProperty() as Record<string, unknown> | undefined, undefined),
        net: safe(() => primitive.getState_Net(), undefined),
        x: safe(() => primitive.getState_X(), 0),
        y: safe(() => primitive.getState_Y(), 0),
        rotation: safe(() => primitive.getState_Rotation(), 0),
        mirror: safe(() => primitive.getState_Mirror(), false),
        pins: [],
    };
    if (componentType === 'sheet') return component;
    const pins = await Promise.resolve(eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id)).catch(() => undefined);
    if (!Array.isArray(pins)) {
        if (PART_TYPES.has(componentType)) warn(`pins unreadable for ${component.designator || id}`);
    } else {
        for (const pin of pins) {
            const x = safe(() => pin.getState_X(), NaN), y = safe(() => pin.getState_Y(), NaN);
            if (!finite(x) || !finite(y)) continue;
            component.pins.push({
                number: String(safe(() => pin.getState_PinNumber(), '')),
                name: safe(() => pin.getState_PinName(), ''),
                x, y,
                noConnected: safe(() => typeof pin.getState_NoConnected === 'function' ? pin.getState_NoConnected() : false, false),
            });
        }
    }
    component.nativeBBox = await bbox(id);
    return component;
}

function attributeFrom(attribute: ISCH_PrimitiveAttribute): RawSceneAttribute | undefined {
    const id = safe(() => attribute.getState_PrimitiveId(), '');
    if (!id) return undefined;
    return {
        id,
        parentId: safe(() => attribute.getState_ParentPrimitiveId(), ''),
        key: safe(() => attribute.getState_Key(), ''),
        value: String(safe(() => attribute.getState_Value(), '')),
        keyVisible: safe(() => attribute.getState_KeyVisible(), false) === true,
        valueVisible: safe(() => attribute.getState_ValueVisible(), false) === true,
        x: safe(() => attribute.getState_X(), null),
        y: safe(() => attribute.getState_Y(), null),
        rotation: safe(() => attribute.getState_Rotation(), null),
        fontSize: safe(() => attribute.getState_FontSize(), null),
        alignMode: safe(() => attribute.getState_AlignMode() as number | null, null),
    };
}

/** Read the current schematic page into SchematicScene v1. Read-only. */
export async function readSchematicScene(options: { region?: unknown } = {}): Promise<SchematicScene> {
    const region = normalizeRegion(options.region);
    const warnings: string[] = [];
    const warn = (message: string) => { if (!warnings.includes(message)) warnings.push(message); };

    const document = await Promise.resolve(eda.dmt_SelectControl.getCurrentDocumentInfo()).catch(() => undefined);
    if (document?.documentType !== EDMT_EditorDocumentType.SCHEMATIC_PAGE) {
        throw new Error('Open a schematic page to read its geometry.');
    }

    const partBox = nativeBoxReader(), symbolBox = nativeBoxReader(), textBox = nativeBoxReader();
    const primitives = await Promise.resolve(eda.sch_PrimitiveComponent.getAll(undefined, false)).catch(() => undefined);
    if (!Array.isArray(primitives)) throw new Error('Failed to read schematic components.');
    const components: RawSceneComponent[] = [];
    for (const primitive of primitives) {
        const type = String(safe<string>(() => primitive.getState_ComponentType(), ''));
        const reader = PART_TYPES.has(type) ? partBox : symbolBox;
        const component = await readComponent(primitive, reader, warn).catch(() => undefined);
        if (component) components.push(component);
    }

    const wires: RawSceneWire[] = [];
    const nativeWires = await Promise.resolve(eda.sch_PrimitiveWire.getAll()).catch(() => undefined);
    if (!Array.isArray(nativeWires)) warn('wires unreadable');
    for (const wire of nativeWires ?? []) {
        const id = safe(() => wire.getState_PrimitiveId(), '');
        if (!id) continue;
        wires.push({ id, net: safe(() => wire.getState_Net(), undefined), line: safe(() => wire.getState_Line() as unknown, []) });
    }

    // Attributes: one page-wide read; per-parent reads only when that returns none of ours.
    const attributes: RawSceneAttribute[] = [];
    const attributeApi = eda.sch_PrimitiveAttribute;
    if (typeof attributeApi?.getAll !== 'function') warn('attribute API unavailable; designator and value texts omitted');
    else {
        const owners = new Set([...components.filter(c => c.componentType !== 'sheet').map(c => c.id), ...wires.map(w => w.id)]);
        let all = await Promise.resolve(attributeApi.getAll()).catch(() => undefined);
        if (!Array.isArray(all) || !all.some(a => owners.has(safe(() => a.getState_ParentPrimitiveId(), '')))) {
            all = [...(Array.isArray(all) ? all : [])];
            let failed = 0;
            for (const owner of owners) {
                const own = await Promise.resolve(attributeApi.getAll(owner)).catch(() => undefined);
                if (Array.isArray(own)) all.push(...own);
                else failed++;
            }
            if (failed) warn(`attributes unreadable for ${failed} object(s)`);
        }
        const seen = new Set<string>();
        for (const native of all) {
            const attribute = attributeFrom(native);
            if (!attribute || seen.has(attribute.id)) continue;
            seen.add(attribute.id);
            if ((attribute.keyVisible || attribute.valueVisible) && owners.has(attribute.parentId)) {
                attribute.nativeBBox = await textBox(attribute.id);
            }
            attributes.push(attribute);
        }
    }

    const texts: RawSceneText[] = [];
    const nativeTexts = typeof eda.sch_PrimitiveText?.getAll === 'function'
        ? await Promise.resolve(eda.sch_PrimitiveText.getAll()).catch(() => undefined) : undefined;
    if (!Array.isArray(nativeTexts)) warn('free texts unreadable');
    for (const text of nativeTexts ?? []) {
        const id = safe(() => text.getState_PrimitiveId(), '');
        if (!id) continue;
        texts.push({
            id,
            content: safe(() => text.getState_Content(), ''),
            x: safe(() => text.getState_X(), 0),
            y: safe(() => text.getState_Y(), 0),
            rotation: safe(() => text.getState_Rotation(), 0),
            fontSize: safe(() => text.getState_FontSize(), null),
            alignMode: safe(() => text.getState_AlignMode() as number | null, null),
            nativeBBox: await textBox(id),
        });
    }

    const pageInfo = await Promise.resolve(eda.dmt_Schematic.getCurrentSchematicPageInfo()).catch(() => undefined);
    const page: RawScenePage | undefined = pageInfo ? {
        showTitleBlock: pageInfo.showTitleBlock,
        titleBlock: Object.fromEntries(Object.entries(pageInfo.titleBlockData ?? {}).map(([key, entry]) => [key, entry?.value])),
    } : undefined;

    // Nets exactly as get_schematic resolves them (Allegro netlist of the page).
    let pinNets: Map<string, string> | undefined;
    try {
        const { getSchematic } = await import('./schematic');
        const ids = components.filter(c => PART_TYPES.has(c.componentType)).map(c => c.id);
        const circuit = await withTimeout(getSchematic(ids, { disableExtractPartUuid: true, disableExtractPos: true }),
            NETLIST_TIMEOUT_MS, `no netlist within ${NETLIST_TIMEOUT_MS / 1000} s`);
        pinNets = new Map();
        for (const component of circuit.components) for (const pin of component.pins) {
            if (pin.signal_name) pinNets.set(`${component.designator}.${pin.pin_number}`, pin.signal_name);
        }
    } catch (error) {
        warn(`netlist unavailable (${error instanceof Error ? error.message : String(error)}); pin nets come from wires and flags`);
    }

    const scene = buildSchematicScene({
        documentUuid: document?.uuid, components, wires, attributes, texts, page, pinNets, warnings,
    });
    return region ? clipScene(scene, region) : scene;
}
