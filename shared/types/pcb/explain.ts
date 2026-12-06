import * as z from "zod";
import { PcbPointSchema, PcbLayerNameSchema } from "./shared";

interface ExplainPcbOptions {
    forLLM: boolean
}

export const ExplainPcbBoxSchema = () => z.object({
    left: z.number(),
    right: z.number(),
    top: z.number(),
    bottom: z.number(),
}).strict();

// export const ExplainPcbPadRefSchema = () => z.object({
//     designator: z.string(),
//     pad: z.string(),
// }).strict();

export const ExplainPcbPadRefSchema = () => z.string();

export const ExplainPcbBoardSchema = () => z.object({
    polygon: z.array(PcbPointSchema()).min(3),
}).strict();

export const ExplainPcbComponentSchema = (opts?: ExplainPcbOptions) => z.object({
    designator: z.string(),
    value: z.string().optional(),
    footprint: z.string().optional(),
    x: z.number(),
    y: z.number(),
    /** Native rotation in degrees, as the editor reports it. */
    rotate: z.number().optional(),
    primitive_id: z.string().optional(),
    layer: opts?.forLLM ? z.string() : PcbLayerNameSchema(),
    pads: z.array(z.object({
        pad: z.string(),
        net: z.string().optional(),
    }).strict()),
    /** inspect_component only: axis-aligned native bbox in mm, silkscreen included. */
    bbox: ExplainPcbBoxSchema().optional(),
    /** inspect_component only: every pad with its position in mm and rotation in degrees. */
    pad_positions: z.array(z.object({
        pad: z.string(),
        x: z.number(),
        y: z.number(),
        net: z.string().optional(),
        layer: opts?.forLLM ? z.string() : PcbLayerNameSchema(),
        rotation: z.number().optional(),
    }).strict()).optional(),
    nearest_components: z.array(z.object({
        designator: z.string(),
        distance: z.number(),
        x: z.number(),
        y: z.number(),
        layer: opts?.forLLM ? z.string() : PcbLayerNameSchema(),
    }).strict()).optional(),
}).strict();

export const SimplifiedDrcViolationSchema = () => z.object({
    errorType: z.string(),
    obj1: z.string().optional(),
    obj2: z.string().optional(),
    message: z.string(),
    primitive_ids: z.array(z.string()).optional(),
    rule_name: z.string().optional(),
    layer: z.string().optional(),
    /** Native DRC position converted to mm (native value x 0.254), in the get_current_pcb frame. */
    pos: z.tuple([z.number(), z.number()]).optional(),
    obj_type: z.union([z.string(), z.number()]).optional(),
    /** Passed through as EasyEDA reports them; message parameters are strings that carry their own unit. */
    min_distance: z.union([z.string(), z.number()]).optional(),
    should_be: z.union([z.string(), z.number()]).optional(),
}).strict();

/** Compact DRC row for diffing runs: [type, obj_type, obj1, obj2, x_mm, y_mm, layer, min_distance, should_be, primitive_ids]. */
export const DRC_ROW_COLUMNS = ['type', 'obj_type', 'obj1', 'obj2', 'x_mm', 'y_mm', 'layer', 'min_distance', 'should_be', 'primitive_ids'] as const;
export const DrcRowSchema = () => z.tuple([
    z.string(), z.union([z.string(), z.number()]), z.string(), z.string(),
    z.number().nullable(), z.number().nullable(), z.string(),
    z.union([z.string(), z.number()]), z.union([z.string(), z.number()]), z.string(),
]);

/** DRC filter window in mm, in the same frame as get_current_pcb. */
export const DrcBboxSchema = () => z.object({
    x: z.number(),
    y: z.number(),
    width: z.number().positive(),
    height: z.number().positive(),
}).strict();

export const SimplifiedDrcCategorySchema = () => z.object({
    name: z.string(),
    violation_count: z.number().int().nonnegative().optional(),
    truncated: z.literal(true).optional(),
    list: z.array(z.object({
        name: z.string(),
        violation_count: z.number().int().nonnegative().optional(),
        truncated: z.literal(true).optional(),
        list: z.array(SimplifiedDrcViolationSchema().omit({ errorType: true })),
    }).strict()),
}).strict();

export const ExplainPcbWireSchema = (opts?: ExplainPcbOptions) => z.object({
    net: z.string(),
    layer: z.array(opts?.forLLM ? z.string() : PcbLayerNameSchema()),
    length: z.number(),
    vias: z.number(),
    width: z.object({
        min: z.number(),
        max: z.number(),
    }).strict().nullable(),
    segments: z.number(),
    bbox: ExplainPcbBoxSchema().optional(),
}).strict();

export const ExplainPcbViaSchema = () => z.object({
    net: z.string().optional(),
    x: z.number(),
    y: z.number(),
    diameter: z.number(),
    drill: z.number(),
}).strict();

export const ExplainPcbPolygonSchema = (opts?: ExplainPcbOptions) => z.object({
    net: z.string(),
    layer: opts?.forLLM ? z.string() : PcbLayerNameSchema(),
    // points: z.array(PcbPointSchema()).min(3),
    cutouts: z.array(z.array(PcbPointSchema()).min(3)).optional(),
    area: z.number(),
    bbox: ExplainPcbBoxSchema(),
}).strict();

export const ExplainPcbLayer = (opts?: ExplainPcbOptions) => z.object({
    layer: opts?.forLLM ? z.string() : PcbLayerNameSchema(),
    type: z.string()
}).strict();

export const ExplainPcbSchema = (opts?: ExplainPcbOptions) => z.object({
    layers: z.array(ExplainPcbLayer(opts)).optional(),
    board: ExplainPcbBoardSchema().optional(),
    components: z.array(ExplainPcbComponentSchema(opts)),
    standalone_pads: z.array(z.object({
        ref: z.string(),
        net: z.string().optional(),
        layer: opts?.forLLM ? z.string() : PcbLayerNameSchema(),
        x: z.number(),
        y: z.number(),
    }).strict()).optional(),
    wires: z.array(ExplainPcbWireSchema(opts)).optional(),
    vias: z.array(ExplainPcbViaSchema()).optional(),
    polygons: z.array(ExplainPcbPolygonSchema(opts)).optional(),
}).strict();

export const InspectPcbNetSchema = () => ExplainPcbWireSchema().extend({
    found: z.boolean(),
    pads: z.array(ExplainPcbPadRefSchema()),
    polygons: z.array(ExplainPcbPolygonSchema()),
    drc: z.union([
        z.object({
            violation_count: z.number(),
            truncated: z.literal(true).optional(),
            violations: z.array(SimplifiedDrcViolationSchema()),
            /** The shared run began before this call (see check_pcb_drc). */
            started_by_earlier_call: z.literal(true).optional(),
            warning: z.string().optional(),
        }).strict(),
        // The shared DRC run did not finish within the wait: still going, or hung.
        z.object({
            status: z.enum(['running', 'aborted']),
            started_at: z.string(),
            elapsed_ms: z.number(),
            reason: z.string().optional(),
            hint: z.string(),
        }).strict(),
    ]),
}).strict();

export type ExplainPcbBox = z.infer<ReturnType<typeof ExplainPcbBoxSchema>>;
export type ExplainPcbPadRef = z.infer<ReturnType<typeof ExplainPcbPadRefSchema>>;
export type ExplainPcbBoard = z.infer<ReturnType<typeof ExplainPcbBoardSchema>>;
export type ExplainPcbComponent = z.infer<ReturnType<typeof ExplainPcbComponentSchema>>;
export type ExplainPcbWire = z.infer<ReturnType<typeof ExplainPcbWireSchema>>;
export type SimplifiedDrcViolation = z.infer<ReturnType<typeof SimplifiedDrcViolationSchema>>;
export type ExplainPcbVia = z.infer<ReturnType<typeof ExplainPcbViaSchema>>;
export type ExplainPcbPolygon = z.infer<ReturnType<typeof ExplainPcbPolygonSchema>>;
export type ExplainPCB = z.infer<ReturnType<typeof ExplainPcbSchema>>;
export type InspectPcbNet = z.infer<ReturnType<typeof InspectPcbNetSchema>>;
export type SimplifiedDrcCategory = z.infer<ReturnType<typeof SimplifiedDrcCategorySchema>>;
export type SimplifiedDrcResult = SimplifiedDrcCategory[];
export type DrcRow = z.infer<ReturnType<typeof DrcRowSchema>>;
export type DrcBbox = z.infer<ReturnType<typeof DrcBboxSchema>>;
