import { z } from "zod";

/**
 * `edit_schematic`: a batch of native edits on the current schematic page,
 * applied under one checkpoint, all or nothing.
 *
 * Addressing:
 * - pin: `"U4.12"` (pin number) or `"U4.REF_SEL"` (pin name; ambiguous names are refused);
 * - part: designator (`"R5"`), or a primitive id;
 * - wire, text, net flag, net port: primitive id. Texts may also be matched by exact content.
 */

const PointSchema = () => z.tuple([z.number(), z.number()]).describe('Point [x, y] in schematic units (Y up).');
const PinRefSchema = () => z.string().min(3).regex(/^[^.\s]+\.\S+$/, 'Pin reference must look like "U4.12" or "U4.REF_SEL".')
    .describe('Pin reference "DESIGNATOR.PIN": pin number first, then unique pin name.');
const EndpointSchema = () => z.union([PinRefSchema(), PointSchema()]);
const TargetSchema = () => z.string().min(1).describe('Part designator or primitive id (net flag, net port, wire, text).');
const RotationSchema = () => z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]);
const StubDirSchema = () => z.enum(['up', 'down', 'left', 'right']);
const FlagKindSchema = () => z.enum(['power', 'ground', 'analog_ground', 'protect_ground']);
/** Net flags and ports refuse native modify, so moving or turning one recreates it. */
const RecreateHints = {
    flag_kind: FlagKindSchema().optional().describe('Net flag kind when it cannot be read from the flag name or net.'),
    port_direction: z.enum(['IN', 'OUT', 'BI']).optional().describe('Net port direction when it cannot be read from the port name.'),
};

const DeleteTargetSchema = () => z.union([
    TargetSchema(),
    z.object({ text: z.string().min(1).describe('Delete every free text whose content equals this string exactly.') }).strict(),
]);

const MoveOp = () => z.object({
    op: z.literal('move'),
    target: TargetSchema(),
    x: z.number(),
    y: z.number(),
    ...RecreateHints,
}).strict().describe('Move a part, net flag or net port to an absolute position. Attached wires do not follow.');

const MoveByOp = () => z.object({
    op: z.literal('move_by'),
    target: TargetSchema(),
    dx: z.number(),
    dy: z.number(),
    ...RecreateHints,
}).strict().describe('Move a part, net flag or net port by an offset. Attached wires do not follow.');

const RotateOp = () => z.object({
    op: z.literal('rotate'),
    target: TargetSchema(),
    rotation: RotationSchema().describe('Rotation as get_schematic reads it back; the write is verified by read-back.'),
    mirror: z.boolean().optional(),
    ...RecreateHints,
}).strict().describe('Set absolute rotation (and optionally mirror) of a part, net flag or net port.');

const DeleteOp = () => z.object({
    op: z.literal('delete'),
    targets: z.array(DeleteTargetSchema()).min(1),
}).strict().describe('Delete parts (all units of a designator), wires, net flags, net ports or texts. The drawing sheet is refused.');

const WireOp = () => z.object({
    op: z.literal('wire'),
    from: EndpointSchema(),
    to: EndpointSchema(),
    via: z.array(PointSchema()).optional().describe('Waypoints between from and to.'),
    prefer: z.enum(['h-first', 'v-first']).default('h-first')
        .describe('Corner choice when two consecutive points are not aligned.'),
}).strict().describe('Orthogonal wire without a net name (the net follows the pins).');

const FlagOp = () => z.object({
    op: z.literal('flag'),
    pin: PinRefSchema().optional(),
    at: PointSchema().optional(),
    kind: FlagKindSchema(),
    net: z.string().min(1),
    rotation: RotationSchema().default(0).describe('Rotation as get_schematic reads it back. Power at 0 points up; ground at 0 points down. '
        + 'The create call turns 90 clockwise; builds that read 90/270 back swapped show that as 270.'),
    stub: z.number().positive().optional().describe('Draw a stub wire of this length from the pin and put the flag at its end.'),
    stub_dir: StubDirSchema().optional().describe('Stub direction; default is the direction the flag points.'),
}).strict().describe('Place a power or ground net flag on a pin or at a point.');

const PortOp = () => z.object({
    op: z.literal('port'),
    pin: PinRefSchema().optional(),
    at: PointSchema().optional(),
    net: z.string().min(1),
    direction: z.enum(['IN', 'OUT', 'BI']).default('BI'),
    rotation: RotationSchema().default(0).describe('Rotation as get_schematic reads it back; checked after create.'),
    mirror: z.boolean().default(false),
    stub: z.number().positive().optional().describe('Draw a stub wire of this length from the pin and put the port at its end. Requires stub_dir.'),
    stub_dir: StubDirSchema().optional(),
}).strict().describe('Place a net port on a pin or at a point.');

const NetNameSchema = () => z.string().trim().min(1).max(200).regex(/^[^\r\n\t]+$/, 'Net name must be one line.');

const LabelOp = () => z.object({
    op: z.literal('label'),
    pin: PinRefSchema(),
    net: NetNameSchema(),
    stub: z.number().positive().optional().describe('Stub wire length from the pin. Default 20; a left stub defaults to the length its text needs, since EasyEDA starts the text near the left end.'),
    stub_dir: StubDirSchema().describe('Direction the stub leaves the pin (away from the part body).'),
}).strict().describe('Net label: a short wire stub from a pin carrying a net name, the usual way to join a net across pages.');

const AddOp = () => z.object({
    op: z.literal('add'),
    lcsc: z.string().regex(/^C\d+$/, 'LCSC part number like "C25744".').optional()
        .describe('LCSC part number; the device comes from the system library.'),
    device: z.object({
        library_uuid: z.string().min(1),
        uuid: z.string().regex(/^[0-9a-f]{32}$/i, 'Full 32-hex device uuid (the 16-hex id from a placed part hangs EasyEDA).'),
    }).strict().optional().describe('Library device instead of lcsc.'),
    designator: z.string().min(1).regex(/^[^\s.]+$/, 'Designator without spaces or dots.'),
    unit: z.string().trim().min(1).optional()
        .describe('Unit of a multi-unit device: its sub-part name ("BSS138DW.2"), or ".N" for the N-th unit. '
            + 'Several units of one device may share a designator; each unit once.'),
    x: z.number(),
    y: z.number(),
    rotation: RotationSchema().default(0).describe('Rotation as get_schematic reads it back; checked after create.'),
    mirror: z.boolean().default(false),
    dnp: z.boolean().default(false).describe('true keeps the part out of the BOM.'),
}).strict().describe('Place a library part. Its pins exist only after the batch runs: wire it in a later batch (the result lists the placed pins).');

const NoConnectOp = () => z.object({
    op: z.literal('no_connect'),
    pins: z.array(PinRefSchema()).min(1).optional(),
    pin: PinRefSchema().optional().describe('One pin, as flag and port take it; give pin or pins.'),
    value: z.boolean().default(true),
}).strict().describe('Set or clear the no-connect marker on pins.');

const SetPropOp = () => z.object({
    op: z.literal('set_prop'),
    target: TargetSchema(),
    designator: z.string().min(1).optional(),
    value: z.string().optional().describe('Value as get_schematic reports it: written to the Value property when the part name shows {Value}, else to the name.'),
    dnp: z.boolean().optional().describe('true removes the part from the BOM (addIntoBom=false); false adds it back.'),
    add_into_pcb: z.boolean().optional(),
    props: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional()
        .describe('Other properties merged into the existing ones.'),
}).strict().describe('Change designator, value, DNP or other properties of a part (all units of a multi-part designator).');

const SetNetOp = () => z.object({
    op: z.literal('set_net'),
    target: z.string().min(1).describe('Net flag, net port or wire id (a geometry run id "w1#2" names its whole wire).'),
    net: NetNameSchema(),
    ...RecreateHints,
}).strict().describe('Change the net of a flag or port (recreated in place with the new net) or name a wire (a net label).');

const PageSizeOp = () => z.object({
    op: z.literal('page_size'),
    size: z.enum(['A4', 'A3', 'A2', 'A1', 'A0', 'Custom']),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
}).strict().describe('Resize the drawing sheet. Width/height override the standard size (required for Custom).');

export const EditSchematicOpSchema = () => z.discriminatedUnion('op', [
    MoveOp(), MoveByOp(), RotateOp(), DeleteOp(), WireOp(), FlagOp(), PortOp(), LabelOp(), AddOp(), NoConnectOp(), SetPropOp(), SetNetOp(), PageSizeOp(),
]).superRefine((op, ctx) => {
    if (op.op === 'no_connect' && (op.pin === undefined) === (op.pins === undefined)) {
        ctx.addIssue({ code: 'custom', message: 'no_connect: give exactly one of pin or pins' });
    }
    if (op.op === 'add' && (op.lcsc === undefined) === (op.device === undefined)) {
        ctx.addIssue({ code: 'custom', message: 'add: give exactly one of lcsc or device' });
    }
    if ((op.op === 'flag' || op.op === 'port') && (op.pin === undefined) === (op.at === undefined)) {
        ctx.addIssue({ code: 'custom', message: `${op.op}: give exactly one of pin or at` });
    }
    if ((op.op === 'flag' || op.op === 'port') && op.stub !== undefined && op.pin === undefined) {
        ctx.addIssue({ code: 'custom', message: `${op.op}: stub needs pin` });
    }
    if (op.op === 'port' && op.stub !== undefined && op.stub_dir === undefined) {
        ctx.addIssue({ code: 'custom', message: 'port: stub needs stub_dir' });
    }
    if (op.op === 'page_size' && op.size === 'Custom' && (op.width === undefined || op.height === undefined)) {
        ctx.addIssue({ code: 'custom', message: 'page_size: Custom needs width and height' });
    }
    if (op.op === 'set_prop' && op.designator === undefined && op.value === undefined && op.dnp === undefined
        && op.add_into_pcb === undefined && op.props === undefined) {
        ctx.addIssue({ code: 'custom', message: 'set_prop: nothing to change' });
    }
});

export const EditSchematicRequestSchema = () => z.object({
    ops: z.array(EditSchematicOpSchema()).min(1).max(500),
    dry_run: z.boolean().default(false),
});

export type EditSchematicOp = z.infer<ReturnType<typeof EditSchematicOpSchema>>;
export type EditSchematicRequest = z.infer<ReturnType<typeof EditSchematicRequestSchema>>;

export interface EditSchematicResult {
    /** Number of ops applied (0 on dry run). */
    applied: number;
    /** New primitive ids by op index. Wires give one id per segment. */
    created: Record<string, string | string[]>;
    /** Primitive ids removed (recreated flags/ports included). */
    deleted: string[];
    warnings: string[];
    checkpointId?: string;
    /** Parts placed by `add` ops, by op index, with their pin connection points. */
    placed?: Record<string, { id: string; designator: string; unit?: string; rotation?: number; pins: Array<{ number: string; name: string; x: number; y: number }> }>;
    /** Read-back rotation (as get_schematic reports it) of parts, flags and ports placed, turned or recreated, by op index. */
    rotations?: Record<string, number>;
    /** Dry run only: one compact line of resolved intent per op. */
    plan?: string[];
    dry_run?: true;
}
