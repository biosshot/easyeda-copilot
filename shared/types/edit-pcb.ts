import { z } from "zod";
import { pcbLayerId } from "./pcb/shared";

/**
 * `edit_pcb`: a batch of native copper, graphics and part-pose edits on the current PCB,
 * applied under one checkpoint, all or nothing.
 *
 * Lengths and coordinates are mm in the native PCB frame (Y up), the frame get_current_pcb reports.
 * Tracks, vias, arcs and polylines are addressed by primitive id; parts by designator or primitive id.
 */

const PointSchema = () => z.tuple([z.number(), z.number()]).describe('Point [x, y] in mm, native PCB frame (Y up).');
const LengthSchema = () => z.number().positive().max(1000);
const IdSchema = () => z.string().min(1).describe('Primitive id as get_current_pcb include_geometry or an earlier edit_pcb result reports it.');
const LayerSchema = () => z.union([z.string().min(1), z.number().int().positive()])
    .refine(layer => pcbLayerId(layer) !== undefined, 'Unknown layer: use a name such as "TOP", "INNER_2", "TOP_SILKSCREEN" or a native layer id.')
    .describe('Layer name ("TOP", "BOTTOM", "INNER_1".."INNER_30", "TOP_SILKSCREEN", "BOARD_OUTLINE", "DOCUMENT", ...) or native layer id.');
const NetSchema = () => z.string().trim().min(1).max(200);

const TrackOp = () => z.object({
    op: z.literal('track'),
    net: NetSchema(),
    layer: LayerSchema().describe('Copper layer.'),
    points: z.array(PointSchema()).min(2).max(1000).describe('Track vertices; each pair is one native line.'),
    width: LengthSchema().describe('Track width in mm.'),
}).strict().describe('Add a copper track. Segments shorter than 0.05 mil are dropped with a warning.');

const ViaOp = () => z.object({
    op: z.literal('via'),
    net: NetSchema(),
    x: z.number(),
    y: z.number(),
    diameter: LengthSchema().describe('Pad diameter in mm.'),
    drill: LengthSchema().describe('Drill diameter in mm.'),
}).strict().describe('Add a through via.');

const PolylineOp = () => z.object({
    op: z.literal('polyline'),
    layer: LayerSchema().describe('Non-copper layer: silkscreen, assembly, document, mechanical, board outline, custom.'),
    points: z.array(PointSchema()).min(2).max(2000),
    width: LengthSchema().describe('Stroke width in mm.'),
    closed: z.boolean().default(false).describe('Close the ring back to the first point (board outline needs a closed ring).'),
}).strict().describe('Add a polyline on a non-copper layer (pcb_PrimitiveLine refuses those layers).');

const DeleteOp = () => z.object({
    op: z.literal('delete'),
    ids: z.array(IdSchema()).min(1).max(1000),
}).strict().describe('Delete tracks, arcs, vias and polylines by id. The type is resolved first; parts and their footprint pads and vias are refused; every delete is read back.');

const SetTrackOp = () => z.object({
    op: z.literal('set_track'),
    id: IdSchema(),
    start: PointSchema().optional(),
    end: PointSchema().optional(),
    width: LengthSchema().optional(),
}).strict().describe('Move the end points or change the width of one track.');

const SetViaOp = () => z.object({
    op: z.literal('set_via'),
    id: IdSchema(),
    x: z.number().optional(),
    y: z.number().optional(),
    diameter: LengthSchema().optional(),
    drill: LengthSchema().optional(),
    net: NetSchema().optional(),
}).strict().describe('Move a via or change its size or net. Footprint vias are refused.');

const SetPolylineOp = () => z.object({
    op: z.literal('set_polyline'),
    id: IdSchema(),
    points: z.array(PointSchema()).min(2).max(2000).optional(),
    closed: z.boolean().default(false).describe('With points: close the ring.'),
    width: LengthSchema().optional(),
}).strict().describe('Replace the points or the stroke width of a non-copper polyline.');

const PlaceOp = () => z.object({
    op: z.literal('place'),
    target: z.string().min(1).describe('Part designator (e.g. "U4") or component primitive id.'),
    x: z.number().optional(),
    y: z.number().optional(),
    rotation: z.number().min(-360).max(720).optional().describe('Absolute rotation in degrees, as get_current_pcb reports it.'),
    side: z.enum(['top', 'bottom']).optional().describe('Board side. A bottom part has its footprint mirrored in its own Y, then rotated.'),
}).strict().describe('Move, turn or flip a part. Attached tracks do not follow. Returns the read-back pose and pads in mm.');

export const EditPcbOpSchema = () => z.discriminatedUnion('op', [
    TrackOp(), ViaOp(), PolylineOp(), DeleteOp(), SetTrackOp(), SetViaOp(), SetPolylineOp(), PlaceOp(),
]).superRefine((op, ctx) => {
    if (op.op === 'via' && op.drill >= op.diameter) {
        ctx.addIssue({ code: 'custom', message: 'via: drill must be smaller than diameter' });
    }
    if (op.op === 'set_track' && op.start === undefined && op.end === undefined && op.width === undefined) {
        ctx.addIssue({ code: 'custom', message: 'set_track: nothing to change' });
    }
    if (op.op === 'set_via' && op.x === undefined && op.y === undefined && op.diameter === undefined
        && op.drill === undefined && op.net === undefined) {
        ctx.addIssue({ code: 'custom', message: 'set_via: nothing to change' });
    }
    if (op.op === 'set_via' && op.diameter !== undefined && op.drill !== undefined && op.drill >= op.diameter) {
        ctx.addIssue({ code: 'custom', message: 'set_via: drill must be smaller than diameter' });
    }
    if (op.op === 'set_polyline' && op.points === undefined && op.width === undefined) {
        ctx.addIssue({ code: 'custom', message: 'set_polyline: nothing to change' });
    }
    if (op.op === 'place' && op.x === undefined && op.y === undefined && op.rotation === undefined && op.side === undefined) {
        ctx.addIssue({ code: 'custom', message: 'place: nothing to change' });
    }
    if (op.op === 'place' && (op.x === undefined) !== (op.y === undefined)) {
        ctx.addIssue({ code: 'custom', message: 'place: give both x and y, or neither' });
    }
});

export const EditPcbRequestSchema = () => z.object({
    ops: z.array(EditPcbOpSchema()).min(1).max(500),
    dry_run: z.boolean().default(false),
});

export type EditPcbOp = z.infer<ReturnType<typeof EditPcbOpSchema>>;
export type EditPcbRequest = z.infer<ReturnType<typeof EditPcbRequestSchema>>;

export interface EditPcbPlacedPart {
    id: string;
    designator: string;
    /** Read-back pose, mm and degrees. */
    x: number;
    y: number;
    rotation: number;
    side: 'top' | 'bottom';
    pads: Array<{ number: string; x: number; y: number; net?: string; layer: string }>;
}

export interface EditPcbResult {
    /** Number of ops applied (0 on dry run). */
    applied: number;
    /** By op index: ids that exist after the op and did not before (new primitives, split pieces). */
    created: Record<string, string[]>;
    /** By op index: ids that existed before the op and were rewritten by it (the edited item, a merge target, a split remainder). */
    changed: Record<string, string[]>;
    /** Ids that are gone: deleted, or merged into another primitive. */
    deleted: string[];
    /** Parts placed by `place` ops, by op index. */
    placed?: Record<string, EditPcbPlacedPart>;
    warnings: string[];
    checkpointId?: string;
    /** Dry run only: one compact line of resolved intent per op. */
    plan?: string[];
    dry_run?: true;
}
