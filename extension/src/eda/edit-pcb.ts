import { formatRollbackReadBack, type RollbackOutcome, type RollbackScope } from '@copilot/shared/rollback';
import type { EditPcbOp, EditPcbPlacedPart, EditPcbResult } from '@copilot/shared/types/edit-pcb';
import { isCopperLayerId, pcbLayerId, pcbLayerName } from '@copilot/shared/types/pcb/shared';
import { withTimeout } from '../timeout';
import { RollbackRefusedError } from './rollback-guard';
import { deleteAndVerify, describeRemaining, isFootprintViaId, type PrimitiveDeleteApi } from './pcb-primitive-delete';
import { normalizeTrackPoints, roundPcbMil } from './pcb-track-points';
import { yieldToEventLoop } from './editor-timers';

/**
 * `edit-pcb`: validate a batch of native PCB edits against the current board, then apply it under one
 * checkpoint. Any failure rolls back to that checkpoint by its explicit id (guarded: refused when records
 * outside the batch changed).
 *
 * EasyEDA rewrites copper behind the returned ids: a new track collinear with a same-net track is merged
 * into it, a track through a pad is split there, modify can split a line and delete can return true without
 * deleting. So every write is read back by geometry, and each op diffs the lines on the nets and layers it
 * touches before and after to report what was created, rewritten or removed.
 */

type Point = [number, number];
type Op = EditPcbOp;
type LineInfo = { id: string; net: string; layer: number; x1: number; y1: number; x2: number; y2: number; width: number };
type Segment = { x1: number; y1: number; x2: number; y2: number };
type Group = 'line' | 'via' | 'arc' | 'polyline';
/** The runtime surface used here; stay structural so tests can supply it. */
type NativeLine = {
    getState_PrimitiveId(): string; getState_Net(): string | undefined; getState_Layer(): number;
    getState_StartX(): number; getState_StartY(): number; getState_EndX(): number; getState_EndY(): number;
    getState_LineWidth(): number;
};
type NativeVia = {
    getState_PrimitiveId(): string; getState_Net(): string | undefined; getState_X(): number; getState_Y(): number;
    getState_Diameter(): number; getState_HoleDiameter(): number;
};
type NativePolyline = { getState_PrimitiveId(): string; getState_Layer(): number; getState_LineWidth?(): number };
type NativeComponent = {
    getState_PrimitiveId(): string; getState_Designator(): string | undefined; getState_X(): number; getState_Y(): number;
    getState_Rotation(): number; getState_Layer(): number;
};
type NativePin = {
    getState_PadNumber(): string | undefined; getState_X(): number; getState_Y(): number;
    getState_Net?(): string | undefined; getState_Layer(): number;
};
type Native = {
    pcb_PrimitiveLine: PrimitiveDeleteApi & {
        getAll(net?: string, layer?: number): Promise<NativeLine[]>;
        get(id: string): Promise<NativeLine | undefined>;
        create(net: string, layer: number, x1: number, y1: number, x2: number, y2: number, width?: number, lock?: boolean): Promise<NativeLine | undefined>;
        modify(id: string, property: Record<string, unknown>): Promise<NativeLine | undefined>;
    };
    pcb_PrimitiveVia: PrimitiveDeleteApi & {
        get(id: string): Promise<NativeVia | undefined>;
        create(net: string, x: number, y: number, hole: number, diameter: number, type?: unknown, rule?: null, mask?: null, lock?: boolean): Promise<NativeVia | undefined>;
        modify(id: string, property: Record<string, unknown>): Promise<NativeVia | undefined>;
    };
    pcb_PrimitiveArc: PrimitiveDeleteApi & { get(id: string): Promise<unknown> };
    pcb_PrimitivePolyline: PrimitiveDeleteApi & {
        get(id: string): Promise<NativePolyline | undefined>;
        create(net: string, layer: number, polygon: unknown, width?: number, lock?: boolean): Promise<NativePolyline | undefined>;
        modify(id: string, property: Record<string, unknown>): Promise<NativePolyline | undefined>;
    };
    pcb_PrimitiveComponent: {
        getAll(): Promise<NativeComponent[]>;
        get(id: string): Promise<NativeComponent | undefined>;
        modify(id: string, property: Record<string, unknown>): Promise<NativeComponent | undefined>;
        getAllPinsByPrimitiveId(id: string): Promise<NativePin[] | undefined>;
    };
    pcb_MathPolygon: { createPolygon(source: Array<number | string>): unknown };
};

export type EditPcbDeps = {
    checkpointer: {
        save(minor: boolean, name?: string): Promise<string | null>;
        restore(id?: string, allAgree?: boolean): Promise<boolean>;
        /** Guarded automatic rollback: refuses when records outside `scope` changed since the checkpoint. */
        rollback?(id: string, scope: RollbackScope): Promise<RollbackOutcome>;
    };
    signal?: AbortSignal;
    /** Re-checked before every op (target document still active). */
    guard?: () => Promise<void>;
    nativeTimeoutMs?: number;
};

type Ctx = {
    created: Record<string, string[]>;
    changed: Record<string, string[]>;
    deleted: string[];
    placed?: Record<string, EditPcbPlacedPart>;
    warnings: string[];
};
type Step = { index: number; op: string; describe: string; run: (ctx: Ctx) => Promise<void> };

const MIL_PER_MM = 1000 / 25.4;
/** Read-back position tolerance in mil: EasyEDA stores 4 decimals of a mil. */
const POS_TOL_MIL = 0.01;
/** Via sizes are stored rounded (7.874 mil reads back 7.8), so a size is only reported, never failed, below this. */
const SIZE_WARN_MIL = 1;
const BOTTOM = 2;
const TOP = 1;
/** Layers that hold no drawn line: the multi-layer (pads, vias) and the ratline layer. */
const NO_LINE_LAYERS = new Set([12, 57]);

const toMil = (mm: number) => roundPcbMil(mm * MIL_PER_MM);
const toMm = (mil: number) => {
    const v = Math.round(mil / MIL_PER_MM * 1e6) / 1e6;
    return Object.is(v, -0) ? 0 : v;
};
const fmt = (p: Point) => `(${p[0]},${p[1]})`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const normRotation = (r: number) => ((r % 360) + 360) % 360;
const sameRotation = (a: number, b: number) => {
    const d = Math.abs(normRotation(a) - normRotation(b));
    return Math.min(d, 360 - d) < 0.01;
};

function readLine(line: NativeLine): LineInfo {
    return {
        id: line.getState_PrimitiveId(), net: line.getState_Net() ?? '', layer: Number(line.getState_Layer()),
        x1: Number(line.getState_StartX()), y1: Number(line.getState_StartY()),
        x2: Number(line.getState_EndX()), y2: Number(line.getState_EndY()), width: Number(line.getState_LineWidth()),
    };
}

const sameLine = (a: LineInfo, b: LineInfo) => [
    a.x1 - b.x1, a.y1 - b.y1, a.x2 - b.x2, a.y2 - b.y2, a.width - b.width,
].every(d => Math.abs(d) <= POS_TOL_MIL);

/**
 * Whether the collinear lines in `lines` together cover `seg` end to end (within `tol` mil).
 * A track drawn through a pad or merged into a neighbour still counts as written when its pieces cover it.
 */
export function segmentCovered(seg: Segment, lines: readonly Segment[], tol = POS_TOL_MIL): boolean {
    const length = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
    if (length <= tol) return true;
    const spans = collinearSpans(seg, lines, tol).map(s => s.span).sort((a, b) => a[0] - b[0]);
    let reach = 0;
    for (const [from, to] of spans) {
        if (from > reach + tol) break;
        reach = Math.max(reach, to);
    }
    return reach >= length - tol;
}

/** The lines of `lines` that lie on the line through `seg`, each with its span along `seg` (0 at seg's start, in mil). */
function collinearSpans<T extends Segment>(seg: Segment, lines: readonly T[], tol: number) {
    const length = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
    const ux = (seg.x2 - seg.x1) / length;
    const uy = (seg.y2 - seg.y1) / length;
    const offset = (x: number, y: number) => Math.abs((x - seg.x1) * uy - (y - seg.y1) * ux);
    const along = (x: number, y: number) => (x - seg.x1) * ux + (y - seg.y1) * uy;
    return lines
        .filter(l => offset(l.x1, l.y1) <= tol && offset(l.x2, l.y2) <= tol)
        .map(line => ({ line, span: [along(line.x1, line.y1), along(line.x2, line.y2)].sort((a, b) => a - b) as [number, number] }));
}

/** The collinear lines that share more than `tol` of their length with `seg`; lines that only touch an end are left out. */
export function segmentOverlaps<T extends Segment>(seg: Segment, lines: readonly T[], tol = POS_TOL_MIL): T[] {
    const length = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1);
    if (length <= tol) return [];
    return collinearSpans(seg, lines, tol)
        .filter(({ span: [from, to] }) => Math.min(to, length) - Math.max(from, 0) > tol)
        .map(s => s.line);
}

/** Line ids created, rewritten and removed between two snapshots of the same nets and layers. */
export function diffLines(before: ReadonlyMap<string, LineInfo>, after: ReadonlyMap<string, LineInfo>) {
    const created: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [id, line] of after) {
        const old = before.get(id);
        if (!old) created.push(id);
        else if (!sameLine(old, line)) changed.push(id);
    }
    for (const id of before.keys()) if (!after.has(id)) removed.push(id);
    return { created, changed, removed };
}

const addAll = (record: Record<string, string[]>, index: number, ids: Iterable<string>) => {
    const list = record[index] ?? (record[index] = []);
    for (const id of ids) if (!list.includes(id)) list.push(id);
    if (!list.length) delete record[index];
};

export async function editPcb(body: Record<string, unknown>, deps: EditPcbDeps): Promise<EditPcbResult> {
    const { signal } = deps;
    const nativeTimeoutMs = deps.nativeTimeoutMs ?? 20_000;
    // A bare name: JLCEDA's with(sandbox) binds `eda` in the sandbox, not on globalThis.
    const native = eda as unknown as Native;
    // Native calls fail by returning undefined/false as often as by throwing; callers check results.
    const call = <T>(label: string, p: Promise<T> | T): Promise<T> => withTimeout(Promise.resolve(p), nativeTimeoutMs, `Timed out in ${label}`);
    /** Primitive ids this batch wrote, removed or may have rewritten: its own records for a guarded rollback. */
    const touched = new Set<string>();

    if (!Array.isArray(body.ops) || !body.ops.length) throw new Error('edit-pcb needs a non-empty ops array.');
    const ops = body.ops as Op[];
    const dryRun = body.dry_run === true;

    // ---- identity, read once ----
    const [lineIds, viaIds, arcIds, polylineIds, components] = await Promise.all([
        call('pcb_PrimitiveLine.getAllPrimitiveId', native.pcb_PrimitiveLine.getAllPrimitiveId()),
        call('pcb_PrimitiveVia.getAllPrimitiveId', native.pcb_PrimitiveVia.getAllPrimitiveId()),
        call('pcb_PrimitiveArc.getAllPrimitiveId', native.pcb_PrimitiveArc.getAllPrimitiveId()),
        call('pcb_PrimitivePolyline.getAllPrimitiveId', native.pcb_PrimitivePolyline.getAllPrimitiveId()),
        call('pcb_PrimitiveComponent.getAll', native.pcb_PrimitiveComponent.getAll()),
    ]);
    signal?.throwIfAborted();
    const groups = new Map<string, Group>();
    for (const [group, ids] of [['line', lineIds], ['via', viaIds], ['arc', arcIds], ['polyline', polylineIds]] as const) {
        for (const id of ids ?? []) groups.set(String(id), group);
    }
    const componentIds = new Set<string>();
    const byDesignator = new Map<string, NativeComponent[]>();
    for (const c of components ?? []) {
        const id = c.getState_PrimitiveId();
        componentIds.add(id);
        const designator = (c.getState_Designator() ?? '').trim().toUpperCase();
        if (designator) byDesignator.set(designator, [...(byDesignator.get(designator) ?? []), c]);
    }

    // ---- validation (simulated batch effects) ----
    const errors: string[] = [];
    const planWarnings: string[] = [];
    const deletedIds = new Set<string>();
    const steps: Step[] = [];

    const existing = (id: string, expected: Group[], what: string) => {
        if (deletedIds.has(id)) throw new Error(`${what} ${id} was deleted by an earlier op`);
        const group = groups.get(id);
        if (componentIds.has(id)) throw new Error(`${id} is a part; use place (parts are not deleted or edited here)`);
        // `<partId>e<n>` names a footprint pad or a footprint via alike.
        if (isFootprintViaId(id, componentIds)) {
            const designator = (components ?? []).find(c => id.startsWith(`${c.getState_PrimitiveId()}e`))?.getState_Designator()?.trim();
            throw new Error(`${id} is a pad or via of part ${designator || id.replace(/e\d+$/, '')}'s footprint: it belongs to the part and is not edited here`);
        }
        if (!group) throw new Error(`no track, arc, via or polyline with id ${id}`);
        if (!expected.includes(group)) throw new Error(`${id} is a ${group}, not a ${expected.join(' or ')}`);
        return group;
    };
    const copperLayer = (layer: string | number) => {
        const id = pcbLayerId(layer);
        if (id === undefined || !isCopperLayerId(id)) throw new Error(`layer ${layer} is not a copper layer`);
        return id;
    };
    const graphicsLayer = (layer: string | number) => {
        const id = pcbLayerId(layer);
        if (id === undefined) throw new Error(`unknown layer ${layer}`);
        if (isCopperLayerId(id)) throw new Error(`layer ${layer} is copper: draw copper with track`);
        if (NO_LINE_LAYERS.has(id)) throw new Error(`layer ${layer} takes no polylines`);
        return id;
    };
    const resolvePart = (target: string) => {
        if (componentIds.has(target)) return (components ?? []).find(c => c.getState_PrimitiveId() === target)!;
        const hits = byDesignator.get(target.trim().toUpperCase()) ?? [];
        if (!hits.length) throw new Error(`no part ${target} on this PCB`);
        if (hits.length > 1) throw new Error(`designator ${target} names ${hits.length} parts; use the primitive id`);
        return hits[0];
    };
    const polygonSource = (points: Point[], closed: boolean) => {
        const mil = points.map(([x, y]) => [toMil(x), toMil(y)] as Point);
        if (closed && (mil[0][0] !== mil[mil.length - 1][0] || mil[0][1] !== mil[mil.length - 1][1])) mil.push(mil[0]);
        if (mil.length < 2) throw new Error('a polyline needs two points');
        return [mil[0][0], mil[0][1], 'L', ...mil.slice(1).flat()] as Array<number | string>;
    };

    /** Lines on one net and layer, by id. The native filters are applied again here. */
    const linesOn = async (net: string, layer: number) => {
        const lines = await call('pcb_PrimitiveLine.getAll', native.pcb_PrimitiveLine.getAll(net, layer));
        const map = new Map<string, LineInfo>();
        for (const line of lines ?? []) {
            const info = readLine(line);
            if (info.net === net && info.layer === layer) map.set(info.id, info);
        }
        return map;
    };
    /** Snapshot, write, snapshot again; report the difference and own every id involved. */
    const withLineDiff = async (ctx: Ctx, index: number, keys: Array<[string, number]>, write: () => Promise<void>) => {
        const unique = [...new Map(keys.map(k => [`${k[0]}\u0000${k[1]}`, k])).values()];
        const before = new Map<string, LineInfo>();
        for (const [net, layer] of unique) for (const [id, line] of await linesOn(net, layer)) before.set(id, line);
        for (const id of before.keys()) touched.add(id);
        await write();
        const after = new Map<string, LineInfo>();
        for (const [net, layer] of unique) for (const [id, line] of await linesOn(net, layer)) after.set(id, line);
        const diff = diffLines(before, after);
        for (const id of [...diff.created, ...diff.changed, ...diff.removed]) touched.add(id);
        addAll(ctx.created, index, diff.created);
        addAll(ctx.changed, index, diff.changed);
        for (const id of diff.removed) if (!ctx.deleted.includes(id)) ctx.deleted.push(id);
        return { after, diff };
    };
    const requireCovered = (seg: Segment, lines: Iterable<LineInfo>, width: number, ctx: Ctx, index: number) => {
        const list = [...lines];
        if (!segmentCovered(seg, list)) {
            throw new Error(`track ${fmt([toMm(seg.x1), toMm(seg.y1)])}->${fmt([toMm(seg.x2), toMm(seg.y2)])} mm is not on the board after the write`);
        }
        // EasyEDA keeps the old width when it merges a new track into a line: the requested
        // width counts as written only when lines of that width alone cover the segment.
        // A stored width within the via rounding tolerance still counts as that width.
        const sameWidth = (l: LineInfo) => Math.abs(l.width - width) <= SIZE_WARN_MIL;
        if (segmentCovered(seg, list.filter(sameWidth))) return;
        const other = segmentOverlaps(seg, list).filter(l => !sameWidth(l));
        const shown = (mil: number) => Math.round(toMm(mil) * 1e4) / 1e4;
        const widths = [...new Set(other.map(l => shown(l.width)))];
        ctx.warnings.push(`op ${index}: the track merged into copper of width ${widths.join('/')} mm, not ${shown(width)} mm `
            + `(${other.map(l => l.id).join(', ')}); set_track the width if it matters`);
    };

    for (const [index, op] of ops.entries()) {
        try {
            steps.push(...plan(index, op));
        } catch (error) {
            errors.push(`op ${index} (${op.op}): ${message(error)}`);
        }
    }

    function plan(index: number, op: Op): Step[] {
        const step = (describe: string, run: Step['run']): Step[] => [{ index, op: op.op, describe, run }];
        switch (op.op) {
            case 'track': {
                const layer = copperLayer(op.layer);
                const width = toMil(op.width);
                const normalized = normalizeTrackPoints(op.points.map(([x, y]) => ({ x: x * MIL_PER_MM, y: y * MIL_PER_MM })));
                if (normalized.dropped) planWarnings.push(`op ${index}: ${normalized.dropped} zero-length segment(s) dropped`);
                if (!normalized.points.length) return [];
                const segments: Segment[] = normalized.points.slice(1).map((p, i) => ({
                    x1: normalized.points[i].x, y1: normalized.points[i].y, x2: p.x, y2: p.y,
                }));
                return step(`track ${op.net} ${pcbLayerName(layer)} w${op.width} ${segments.length} segment(s) from ${fmt(op.points[0])}`, async ctx => {
                    const { after } = await withLineDiff(ctx, index, [[op.net, layer]], async () => {
                        for (const [n, s] of segments.entries()) {
                            const line = await call('pcb_PrimitiveLine.create',
                                native.pcb_PrimitiveLine.create(op.net, layer, s.x1, s.y1, s.x2, s.y2, width, false));
                            if (!line) throw new Error(`segment ${n} was not created`);
                            touched.add(line.getState_PrimitiveId());
                            await yieldToEventLoop();
                        }
                    });
                    for (const s of segments) requireCovered(s, after.values(), width, ctx, index);
                });
            }
            case 'via': {
                const [x, y, diameter, drill] = [toMil(op.x), toMil(op.y), toMil(op.diameter), toMil(op.drill)];
                return step(`via ${op.net} at ${fmt([op.x, op.y])} d${op.diameter}/${op.drill}`, async ctx => {
                    const via = await call('pcb_PrimitiveVia.create', native.pcb_PrimitiveVia.create(
                        op.net, x, y, drill, diameter, EPCB_PrimitiveViaType.VIA, null, null, false));
                    if (!via) throw new Error('via was not created');
                    const id = via.getState_PrimitiveId();
                    touched.add(id);
                    addAll(ctx.created, index, [id]);
                    checkVia(await call('pcb_PrimitiveVia.get', native.pcb_PrimitiveVia.get(id)), id, { net: op.net, x, y, diameter, drill }, ctx, index);
                });
            }
            case 'polyline': {
                const layer = graphicsLayer(op.layer);
                const source = polygonSource(op.points, op.closed);
                return step(`polyline ${pcbLayerName(layer)} w${op.width} ${op.points.length} point(s)${op.closed ? ' closed' : ''}`, async ctx => {
                    const polygon = native.pcb_MathPolygon.createPolygon(source);
                    if (!polygon) throw new Error('the points do not make a valid polygon');
                    const created = await call('pcb_PrimitivePolyline.create',
                        native.pcb_PrimitivePolyline.create('', layer, polygon, toMil(op.width), false));
                    if (!created) throw new Error('polyline was not created');
                    const id = created.getState_PrimitiveId();
                    touched.add(id);
                    addAll(ctx.created, index, [id]);
                    const back = await call('pcb_PrimitivePolyline.get', native.pcb_PrimitivePolyline.get(id));
                    if (!back || Number(back.getState_Layer()) !== layer) throw new Error(`polyline ${id} did not read back on layer ${pcbLayerName(layer)}`);
                });
            }
            case 'delete': {
                const byGroup = new Map<Group, string[]>();
                const problems: string[] = [];
                for (const id of new Set(op.ids)) {
                    try {
                        const group = existing(id, ['line', 'via', 'arc', 'polyline'], 'primitive');
                        byGroup.set(group, [...(byGroup.get(group) ?? []), id]);
                    } catch (error) {
                        problems.push(message(error));
                    }
                }
                if (problems.length) throw new Error(problems.join('; '));
                for (const ids of byGroup.values()) for (const id of ids) deletedIds.add(id);
                const summary = [...byGroup].map(([group, ids]) => `${ids.length} ${group}(s)`).join(', ');
                return step(`delete ${summary}`, async ctx => {
                    for (const [group, ids] of byGroup) {
                        const live = await liveIds(group, ids);
                        if (group !== 'line') {
                            await deleteVerified(group, live, ctx);
                            continue;
                        }
                        // A delete can re-merge or split the neighbours on the same net and layer: diff them too.
                        const keys: Array<[string, number]> = [];
                        for (const id of live) {
                            const line = await call('pcb_PrimitiveLine.get', native.pcb_PrimitiveLine.get(id));
                            if (line) keys.push([line.getState_Net() ?? '', Number(line.getState_Layer())]);
                        }
                        const { diff } = await withLineDiff(ctx, index, keys, () => deleteVerified(group, live, ctx));
                        if (diff.created.length) {
                            ctx.warnings.push(`op ${index}: deleting left ${diff.created.length} renamed piece(s) on the same nets: ${diff.created.join(', ')}`);
                        }
                    }
                });
            }
            case 'set_track': {
                existing(op.id, ['line'], 'track');
                const describe = [op.start && `start ${fmt(op.start)}`, op.end && `end ${fmt(op.end)}`, op.width !== undefined && `w${op.width}`]
                    .filter(Boolean).join(' ');
                return step(`set_track ${op.id} ${describe}`, async ctx => {
                    const line = await call('pcb_PrimitiveLine.get', native.pcb_PrimitiveLine.get(op.id));
                    if (!line) throw new Error(`track ${op.id} is gone (merged or split by an earlier op); read the ids again`);
                    const old = readLine(line);
                    const property: Record<string, number> = {};
                    if (op.start) Object.assign(property, { startX: toMil(op.start[0]), startY: toMil(op.start[1]) });
                    if (op.end) Object.assign(property, { endX: toMil(op.end[0]), endY: toMil(op.end[1]) });
                    if (op.width !== undefined) property.lineWidth = toMil(op.width);
                    touched.add(op.id);
                    const { after } = await withLineDiff(ctx, index, [[old.net, old.layer]], async () => {
                        const done = await call('pcb_PrimitiveLine.modify', native.pcb_PrimitiveLine.modify(op.id, property));
                        if (!done) throw new Error(`track ${op.id} was not modified`);
                    });
                    const seg = {
                        x1: property.startX ?? old.x1, y1: property.startY ?? old.y1,
                        x2: property.endX ?? old.x2, y2: property.endY ?? old.y2,
                    };
                    const width = property.lineWidth ?? old.width;
                    const own = after.get(op.id);
                    if (own && property.lineWidth !== undefined) {
                        // The via size rule: under SIZE_WARN_MIL off is rounding, more is a width that was not applied.
                        const off = Math.abs(own.width - width);
                        if (off > SIZE_WARN_MIL) throw new Error(`track ${op.id} reads back width ${toMm(own.width)} mm, not ${op.width} mm: the width was not applied`);
                        if (off > POS_TOL_MIL) ctx.warnings.push(`op ${index}: track ${op.id} stored with width ${toMm(own.width)} mm`);
                    }
                    requireCovered(seg, after.values(), width, ctx, index);
                    if (after.has(op.id)) addAll(ctx.changed, index, [op.id]);
                });
            }
            case 'set_via': {
                existing(op.id, ['via'], 'via');
                const property: Record<string, unknown> = {};
                if (op.x !== undefined) property.x = toMil(op.x);
                if (op.y !== undefined) property.y = toMil(op.y);
                if (op.diameter !== undefined) property.diameter = toMil(op.diameter);
                if (op.drill !== undefined) property.holeDiameter = toMil(op.drill);
                if (op.net !== undefined) property.net = op.net;
                return step(`set_via ${op.id} ${Object.keys(property).join(',')}`, async ctx => {
                    const via = await call('pcb_PrimitiveVia.get', native.pcb_PrimitiveVia.get(op.id));
                    if (!via) throw new Error(`via ${op.id} is gone; read the ids again`);
                    const diameter = (property.diameter as number | undefined) ?? Number(via.getState_Diameter());
                    const drill = (property.holeDiameter as number | undefined) ?? Number(via.getState_HoleDiameter());
                    if (drill >= diameter) throw new Error(`via ${op.id}: drill ${toMm(drill)} mm would not be smaller than diameter ${toMm(diameter)} mm`);
                    touched.add(op.id);
                    const done = await call('pcb_PrimitiveVia.modify', native.pcb_PrimitiveVia.modify(op.id, property));
                    if (!done) throw new Error(`via ${op.id} was not modified`);
                    addAll(ctx.changed, index, [op.id]);
                    checkVia(await call('pcb_PrimitiveVia.get', native.pcb_PrimitiveVia.get(op.id)), op.id, {
                        net: (property.net as string | undefined) ?? via.getState_Net() ?? '',
                        x: (property.x as number | undefined) ?? Number(via.getState_X()),
                        y: (property.y as number | undefined) ?? Number(via.getState_Y()),
                        diameter, drill,
                    }, ctx, index);
                });
            }
            case 'set_polyline': {
                existing(op.id, ['polyline'], 'polyline');
                const source = op.points ? polygonSource(op.points, op.closed) : undefined;
                return step(`set_polyline ${op.id}${op.points ? ` ${op.points.length} point(s)` : ''}${op.width !== undefined ? ` w${op.width}` : ''}`, async ctx => {
                    const old = await call('pcb_PrimitivePolyline.get', native.pcb_PrimitivePolyline.get(op.id));
                    if (!old) throw new Error(`polyline ${op.id} is gone; read the ids again`);
                    const property: Record<string, unknown> = {};
                    if (source) {
                        property.polygon = native.pcb_MathPolygon.createPolygon(source);
                        if (!property.polygon) throw new Error('the points do not make a valid polygon');
                    }
                    if (op.width !== undefined) property.lineWidth = toMil(op.width);
                    touched.add(op.id);
                    const done = await call('pcb_PrimitivePolyline.modify', native.pcb_PrimitivePolyline.modify(op.id, property));
                    if (!done) throw new Error(`polyline ${op.id} was not modified`);
                    const id = done.getState_PrimitiveId?.() ?? op.id;
                    touched.add(id);
                    if (id !== op.id) {
                        // A modify that re-creates the primitive gives it a new id.
                        addAll(ctx.created, index, [id]);
                        if (!ctx.deleted.includes(op.id)) ctx.deleted.push(op.id);
                    } else addAll(ctx.changed, index, [id]);
                    const back = await call('pcb_PrimitivePolyline.get', native.pcb_PrimitivePolyline.get(id));
                    if (!back) throw new Error(`polyline ${id} did not read back`);
                    const width = back.getState_LineWidth?.();
                    if (op.width !== undefined && typeof width === 'number' && Math.abs(width - toMil(op.width)) > POS_TOL_MIL) {
                        throw new Error(`polyline ${id} reads back width ${toMm(width)} mm`);
                    }
                });
            }
            case 'place': {
                const part = resolvePart(op.target);
                const id = part.getState_PrimitiveId();
                const designator = part.getState_Designator() ?? id;
                const property: Record<string, number> = {};
                if (op.x !== undefined && op.y !== undefined) Object.assign(property, { x: toMil(op.x), y: toMil(op.y) });
                if (op.rotation !== undefined) property.rotation = normRotation(op.rotation);
                if (op.side !== undefined) property.layer = op.side === 'bottom' ? BOTTOM : TOP;
                const describe = [op.x !== undefined && `at ${fmt([op.x, op.y!])}`, op.rotation !== undefined && `rot ${property.rotation}`, op.side]
                    .filter(Boolean).join(' ');
                return step(`place ${designator} ${describe}`, async ctx => {
                    touched.add(id);
                    const done = await call('pcb_PrimitiveComponent.modify', native.pcb_PrimitiveComponent.modify(id, property));
                    if (!done) throw new Error(`part ${designator} was not modified`);
                    const back = await call('pcb_PrimitiveComponent.get', native.pcb_PrimitiveComponent.get(id));
                    if (!back) throw new Error(`part ${designator} did not read back`);
                    const pose = { x: Number(back.getState_X()), y: Number(back.getState_Y()), rotation: Number(back.getState_Rotation()), layer: Number(back.getState_Layer()) };
                    const off: string[] = [];
                    if (property.x !== undefined && (Math.abs(pose.x - property.x) > POS_TOL_MIL || Math.abs(pose.y - property.y) > POS_TOL_MIL)) {
                        off.push(`position ${fmt([toMm(pose.x), toMm(pose.y)])}`);
                    }
                    if (property.rotation !== undefined && !sameRotation(pose.rotation, property.rotation)) off.push(`rotation ${pose.rotation}`);
                    if (property.layer !== undefined && pose.layer !== property.layer) off.push(`layer ${pcbLayerName(pose.layer)}`);
                    if (off.length) throw new Error(`part ${designator} reads back ${off.join(', ')}`);
                    const pins = await call('pcb_PrimitiveComponent.getAllPinsByPrimitiveId', native.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id));
                    ctx.placed ??= {};
                    ctx.placed[index] = {
                        id, designator, x: toMm(pose.x), y: toMm(pose.y), rotation: normRotation(pose.rotation),
                        side: pose.layer === BOTTOM ? 'bottom' : 'top',
                        pads: (pins ?? []).map(pin => ({
                            number: String(pin.getState_PadNumber() ?? ''), x: toMm(Number(pin.getState_X())), y: toMm(Number(pin.getState_Y())),
                            ...(pin.getState_Net?.() ? { net: pin.getState_Net!()! } : {}), layer: pcbLayerName(Number(pin.getState_Layer())),
                        })),
                    };
                    addAll(ctx.changed, index, [id]);
                });
            }
            default:
                throw new Error(`unsupported op "${(op as { op?: unknown }).op}"`);
        }
    }

    function checkVia(via: NativeVia | undefined, id: string, want: { net: string; x: number; y: number; diameter: number; drill: number }, ctx: Ctx, index: number) {
        if (!via) throw new Error(`via ${id} did not read back`);
        const [x, y] = [Number(via.getState_X()), Number(via.getState_Y())];
        if (Math.abs(x - want.x) > POS_TOL_MIL || Math.abs(y - want.y) > POS_TOL_MIL) {
            throw new Error(`via ${id} reads back at ${fmt([toMm(x), toMm(y)])} mm`);
        }
        if ((via.getState_Net() ?? '') !== want.net) throw new Error(`via ${id} reads back on net "${via.getState_Net() ?? ''}"`);
        const [diameter, drill] = [Number(via.getState_Diameter()), Number(via.getState_HoleDiameter())];
        if (Math.abs(diameter - want.diameter) > SIZE_WARN_MIL || Math.abs(drill - want.drill) > SIZE_WARN_MIL) {
            throw new Error(`via ${id} reads back d${toMm(diameter)}/${toMm(drill)} mm`);
        }
        if (Math.abs(diameter - want.diameter) > POS_TOL_MIL || Math.abs(drill - want.drill) > POS_TOL_MIL) {
            ctx.warnings.push(`op ${index}: via ${id} stored as d${toMm(diameter)}/${toMm(drill)} mm (EasyEDA rounds via sizes)`);
        }
    }

    function deleteApi(group: Group): PrimitiveDeleteApi {
        return { line: native.pcb_PrimitiveLine, via: native.pcb_PrimitiveVia, arc: native.pcb_PrimitiveArc, polyline: native.pcb_PrimitivePolyline }[group];
    }

    async function liveIds(group: Group, ids: string[]) {
        const api = deleteApi(group);
        const present = new Set((await call('getAllPrimitiveId', api.getAllPrimitiveId())).map(String));
        const gone = ids.filter(id => !present.has(id));
        if (gone.length) throw new Error(`${group} ${gone.join(', ')} is gone (merged or split by an earlier op); read the ids again`);
        return ids;
    }

    async function deleteVerified(group: Group, ids: string[], ctx: Ctx) {
        const api = deleteApi(group);
        for (const id of ids) touched.add(id);
        const result = await deleteAndVerify(api, ids, { label: group, timeoutMs: nativeTimeoutMs });
        if (result.readBackError) throw new Error(`${group} delete could not be read back: ${result.readBackError}`);
        if (result.remaining.length) throw new Error(describeRemaining(group, result.remaining));
        for (const id of result.deleted) if (!ctx.deleted.includes(id)) ctx.deleted.push(id);
    }

    if (errors.length) {
        const shown = errors.slice(0, 20);
        throw new Error(`edit_pcb validation failed, nothing applied:\n${shown.join('\n')}${errors.length > shown.length ? `\n... ${errors.length - shown.length} more` : ''}`);
    }
    if (!steps.length) {
        return { applied: 0, created: {}, changed: {}, deleted: [], warnings: [...planWarnings, 'nothing to apply'], ...(dryRun ? { plan: [], dry_run: true as const } : {}) };
    }
    if (dryRun) {
        return { applied: 0, created: {}, changed: {}, deleted: [], warnings: planWarnings, plan: steps.map(s => `${s.index}: ${s.describe}`), dry_run: true };
    }

    signal?.throwIfAborted();
    const checkpointId = await deps.checkpointer.save(false, 'Before edit_pcb');
    signal?.throwIfAborted();
    if (!checkpointId) throw new Error('Failed to create the edit_pcb checkpoint; nothing applied.');

    const ctx: Ctx = { created: {}, changed: {}, deleted: [], warnings: [...planWarnings] };
    let current: Step | undefined;
    try {
        for (const step of steps) {
            current = step;
            signal?.throwIfAborted();
            await deps.guard?.();
            signal?.throwIfAborted();
            await step.run(ctx);
            signal?.throwIfAborted();
            await yieldToEventLoop();
        }
    } catch (error) {
        // A cancelled command keeps its partial state; the checkpoint id is in list_checkpoints.
        if (signal?.aborted) throw error;
        const where = current ? `op ${current.index} (${current.op}: ${current.describe})` : 'edit';
        if (deps.checkpointer.rollback) {
            // Guarded: new records and the records this batch wrote or diffed are its own; anything else changed means refuse.
            const outcome = await deps.checkpointer.rollback(checkpointId, { ownsNewRecords: true, ids: touched })
                .catch(rollbackError => ({ rollback: 'failed' as const, checkpointId, reason: message(rollbackError) }));
            if (outcome.rollback === 'refused') throw new RollbackRefusedError(`${where} failed: ${message(error)}`, outcome);
            if (outcome.rollback === 'restored') {
                // A PCB restore can drop data (for example a region's rule assignment); say so.
                throw new Error(`${where} failed: ${message(error)}; all edits rolled back to checkpoint ${checkpointId}${formatRollbackReadBack(outcome)}`);
            }
            throw new Error(`${where} failed: ${message(error)}; ROLLBACK FAILED (${outcome.reason}), restore checkpoint ${checkpointId} manually`);
        }
        const restored = await deps.checkpointer.restore(checkpointId, true).catch(() => false);
        throw new Error(`${where} failed: ${message(error)}; ${restored
            ? `all edits rolled back to checkpoint ${checkpointId}`
            : `ROLLBACK FAILED, restore checkpoint ${checkpointId} manually`}`);
    }

    return {
        applied: steps.length, created: ctx.created, changed: ctx.changed, deleted: ctx.deleted,
        ...(ctx.placed ? { placed: ctx.placed } : {}), warnings: ctx.warnings, checkpointId,
    };
}
