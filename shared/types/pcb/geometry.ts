/**
 * `get_current_pcb({ include_geometry: true })`: a per-primitive dump of the current PCB for offline
 * geometry work (clearances, seams, islands). Every length and coordinate is mm in the native PCB frame
 * (Y up); layers are native layer ids; polygon sources are native source token arrays with their
 * coordinates converted to mm (command names, arc angles and flags are left as read).
 */

export const PCB_GEOMETRY_FORMAT = 'pcb-geometry/1';

/** Window in mm: x and y are the lower-left corner. */
export interface PcbGeometryWindow {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Request body of the `get-pcb-geometry` extension command. */
export interface PcbGeometryRequest {
    bbox?: PcbGeometryWindow;
    /** Native layer ids. */
    layers?: number[];
    nets?: string[];
}

/** One polygon: a list of rings, each a native source token array in mm. */
export type PcbGeometrySources = Array<Array<number | string>>;

export interface PcbGeometryPad {
    id: string;
    number: string;
    net: string;
    layer: number;
    x: number;
    y: number;
    /** Degrees. */
    rotation: number;
    /** RECT/ELLIPSE/OVAL sizes in mm, or ['POLYGON', sources in mm]; null for a shape whose numbers are not all lengths. */
    shape: Array<number | string | PcbGeometrySources> | null;
    /** The native shape as read (mil), only when `shape` is null. */
    shape_native?: unknown[];
    /** Drill in mm. Offsets are relative to the pad centre. */
    hole?: { kind: string; width: number; height?: number; offset_x?: number; offset_y?: number; rotation?: number };
    /** Round holes only: the drill diameter in mm, as copper_check reads it. */
    hole_diameter?: number;
}

export interface PcbGeometryDump {
    format: typeof PCB_GEOMETRY_FORMAT;
    units: 'mm';
    /** Poured fill rings are the centre line of the pour stroke: the copper edge is about half a stroke outside. */
    fill_ring_is_stroke_centerline: true;
    filter: PcbGeometryRequest;
    /** Names of the layer ids used in this dump. */
    layers: Record<string, string>;
    /** Board outline polylines (always kept, whatever the filter). */
    outline: Array<{ id: string; sources: PcbGeometrySources }>;
    /** Every other polyline (silkscreen, document, mechanical, copper...): an open path, or closed when its ring ends where it starts. */
    polylines: Array<{ id: string; net: string; layer: number; width: number; sources: PcbGeometrySources }>;
    /** Lines on copper layers, in the copper_check track form. */
    tracks: Array<{ id: string; net: string; layer: number; width: number; points: [[number, number], [number, number]] }>;
    /** Lines on non-copper layers (silkscreen, document, outline...). */
    lines: Array<{ id: string; net: string; layer: number; width: number; points: [[number, number], [number, number]] }>;
    /** `angle` in degrees, signed as read. */
    arcs: Array<{ id: string; net: string; layer: number; width: number; start: [number, number]; end: [number, number]; angle: number }>;
    vias: Array<{ id: string; net: string; x: number; y: number; diameter: number; drill: number }>;
    components: Array<{
        id: string; designator: string; x: number; y: number; rotation: number; layer: number; side: 'top' | 'bottom';
        bbox?: { left: number; right: number; bottom: number; top: number };
        pads: PcbGeometryPad[];
    }>;
    /** Pads that belong to no component read in this dump. */
    pads: PcbGeometryPad[];
    /** Pour outlines as drawn (sources in mm). `line_width_native` is the pour stroke as read, unit not verified. */
    pours: Array<{ id: string; net: string; layer: number; name?: string; priority?: number; line_width_native?: number; sources: PcbGeometrySources }>;
    /** Rebuilt pour copper, one entry per native fill record. Filled rings are stroke centre-lines (see above). */
    fills: Array<{ pour_id: string; net: string; layer: number; fill: boolean; line_width: number; sources: PcbGeometrySources }>;
    explicit_fills: Array<{ id: string; net: string; layer: number; sources: PcbGeometrySources }>;
    /** Rule regions and keep-outs. `rule_types` are EPCB_PrimitiveRegionRuleType values. */
    regions: Array<{ id: string; layer: number; name?: string; rule_types: number[]; sources: PcbGeometrySources }>;
    counts: Record<string, number>;
    warnings: string[];
}
