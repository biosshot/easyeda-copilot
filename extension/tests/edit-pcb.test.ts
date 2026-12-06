import assert from 'node:assert/strict';
import test from 'node:test';
import { diffLines, editPcb, segmentCovered, segmentOverlaps } from '../src/eda/edit-pcb.ts';
import { requiredMcpDocumentContext } from '../src/eda/mcp-document-context.ts';
import { EditPcbRequestSchema } from '../../shared/types/edit-pcb.ts';
import type { RollbackScope } from '../../shared/rollback.ts';

const MIL = 1000 / 25.4;
type Line = { id: string; net: string; layer: number; x1: number; y1: number; x2: number; y2: number; width: number };
type Via = { id: string; net: string; x: number; y: number; diameter: number; hole: number };
type Part = { id: string; designator: string; x: number; y: number; rotation: number; layer: number; pads: Array<{ n: string; dx: number; dy: number; net: string }> };

/** In-memory PCB with the native API shapes edit-pcb relies on, in mil. */
function fakePcb(init: { lines?: Line[]; vias?: Via[]; parts?: Part[]; polylines?: Array<{ id: string; layer: number; width: number }> } = {}) {
    let next = 1;
    const lines = new Map((init.lines ?? []).map(l => [l.id, { ...l }]));
    const vias = new Map((init.vias ?? []).map(v => [v.id, { ...v }]));
    const parts = new Map((init.parts ?? []).map(p => [p.id, structuredClone(p)]));
    const polylines = new Map((init.polylines ?? []).map(p => [p.id, { ...p }]));
    const calls: Array<[string, ...unknown[]]> = [];
    const behaviour = {
        /** create of a collinear touching same-net line extends the old one (old id kept). */
        mergeCollinear: false,
        /** With mergeCollinear: the merged line gets a new id and the old one is deleted (EasyEDA 3.2). */
        mergeNewId: false,
        /** Line.delete returns true and deletes nothing (as it does for a via id). */
        lineDeleteLies: false,
        /** Throw from the nth create (1-based) of any primitive. */
        failCreateAt: 0,
        /** Round via sizes to 0.1 mil, as EasyEDA stores them. */
        roundVias: true,
        /** Line.modify returns the line but leaves its width as it was. */
        ignoreLineWidth: false,
        /** Line.modify stores widths rounded to this many mil (0 = as given). */
        roundLineWidth: 0,
    };
    let creates = 0;
    const lineObj = (l: Line) => ({
        getState_PrimitiveId: () => l.id, getState_Net: () => l.net, getState_Layer: () => l.layer,
        getState_StartX: () => l.x1, getState_StartY: () => l.y1, getState_EndX: () => l.x2, getState_EndY: () => l.y2,
        getState_LineWidth: () => l.width,
    });
    const viaObj = (v: Via) => ({
        getState_PrimitiveId: () => v.id, getState_Net: () => v.net, getState_X: () => v.x, getState_Y: () => v.y,
        getState_Diameter: () => v.diameter, getState_HoleDiameter: () => v.hole,
    });
    const partObj = (p: Part) => ({
        getState_PrimitiveId: () => p.id, getState_Designator: () => p.designator, getState_X: () => p.x, getState_Y: () => p.y,
        getState_Rotation: () => p.rotation, getState_Layer: () => p.layer,
    });
    const polyObj = (p: { id: string; layer: number; width: number }) => ({
        getState_PrimitiveId: () => p.id, getState_Layer: () => p.layer, getState_LineWidth: () => p.width,
    });
    const countCreate = () => {
        creates++;
        if (behaviour.failCreateAt && creates === behaviour.failCreateAt) throw new Error('native create failed');
    };
    const collinearTouching = (a: Line, b: Line) => {
        const cross = (ax: number, ay: number, bx: number, by: number) => ax * by - ay * bx;
        const dx = a.x2 - a.x1, dy = a.y2 - a.y1;
        const on = (x: number, y: number) => Math.abs(cross(dx, dy, x - a.x1, y - a.y1)) < 1e-6;
        const shared = [[b.x1, b.y1], [b.x2, b.y2]].some(([x, y]) => (x === a.x1 && y === a.y1) || (x === a.x2 && y === a.y2));
        return on(b.x1, b.y1) && on(b.x2, b.y2) && shared;
    };
    const eda = {
        pcb_PrimitiveLine: {
            getAllPrimitiveId: async () => [...lines.keys()],
            getAll: async (net?: string, layer?: number) => [...lines.values()]
                .filter(l => (net === undefined || l.net === net) && (layer === undefined || l.layer === layer)).map(lineObj),
            get: async (id: string) => lines.has(id) ? lineObj(lines.get(id)!) : undefined,
            create: async (net: string, layer: number, x1: number, y1: number, x2: number, y2: number, width: number) => {
                calls.push(['line.create', net, layer, x1, y1, x2, y2, width]);
                countCreate();
                const fresh: Line = { id: `L${next++}`, net, layer, x1, y1, x2, y2, width };
                if (behaviour.mergeCollinear) {
                    const old = [...lines.values()].find(l => l.net === net && l.layer === layer && collinearTouching(l, fresh));
                    if (old) {
                        const xs = [old.x1, old.x2, x1, x2], ys = [old.y1, old.y2, y1, y2];
                        const pick = (f: (...v: number[]) => number) => xs.indexOf(f(...xs));
                        const [i, j] = old.x1 !== old.x2 ? [pick(Math.min), pick(Math.max)] : [ys.indexOf(Math.min(...ys)), ys.indexOf(Math.max(...ys))];
                        Object.assign(old, { x1: xs[i], y1: ys[i], x2: xs[j], y2: ys[j] });
                        if (behaviour.mergeNewId) {
                            lines.delete(old.id);
                            const merged = { ...old, id: fresh.id };
                            lines.set(merged.id, merged);
                            return lineObj(merged);
                        }
                        return lineObj(old);
                    }
                }
                lines.set(fresh.id, fresh);
                return lineObj(fresh);
            },
            modify: async (id: string, p: Record<string, number>) => {
                calls.push(['line.modify', id, p]);
                const l = lines.get(id);
                if (!l) throw new TypeError("Cannot read properties of undefined (reading 'isAsync')");
                Object.assign(l, {
                    x1: p.startX ?? l.x1, y1: p.startY ?? l.y1, x2: p.endX ?? l.x2, y2: p.endY ?? l.y2,
                    width: behaviour.ignoreLineWidth ? l.width
                        : p.lineWidth !== undefined && behaviour.roundLineWidth ? Math.round(p.lineWidth / behaviour.roundLineWidth) * behaviour.roundLineWidth
                        : p.lineWidth ?? l.width,
                });
                return lineObj(l);
            },
            delete: async (ids: string[]) => {
                calls.push(['line.delete', ...ids]);
                if (!behaviour.lineDeleteLies) for (const id of ids) lines.delete(id);
                return true;
            },
        },
        pcb_PrimitiveVia: {
            getAllPrimitiveId: async () => [...vias.keys()],
            get: async (id: string) => vias.has(id) ? viaObj(vias.get(id)!) : undefined,
            create: async (net: string, x: number, y: number, hole: number, diameter: number) => {
                calls.push(['via.create', net, x, y, hole, diameter]);
                countCreate();
                const r = (v: number) => behaviour.roundVias ? Math.round(v * 10) / 10 : v;
                const v: Via = { id: `V${next++}`, net, x, y, diameter: r(diameter), hole: r(hole) };
                vias.set(v.id, v);
                return viaObj(v);
            },
            modify: async (id: string, p: Record<string, unknown>) => {
                calls.push(['via.modify', id, p]);
                const v = vias.get(id)!;
                Object.assign(v, { x: p.x ?? v.x, y: p.y ?? v.y, diameter: p.diameter ?? v.diameter, hole: p.holeDiameter ?? v.hole, net: p.net ?? v.net });
                return viaObj(v);
            },
            delete: async (ids: string[]) => { calls.push(['via.delete', ...ids]); for (const id of ids) vias.delete(id); return true; },
        },
        pcb_PrimitiveArc: { getAllPrimitiveId: async () => [], get: async () => undefined, delete: async () => true },
        pcb_PrimitivePolyline: {
            getAllPrimitiveId: async () => [...polylines.keys()],
            get: async (id: string) => polylines.has(id) ? polyObj(polylines.get(id)!) : undefined,
            create: async (net: string, layer: number, polygon: { source: unknown[] }, width: number) => {
                calls.push(['polyline.create', net, layer, polygon.source, width]);
                countCreate();
                const p = { id: `P${next++}`, layer, width };
                polylines.set(p.id, p);
                return polyObj(p);
            },
            modify: async (id: string, p: Record<string, unknown>) => {
                calls.push(['polyline.modify', id, p]);
                const old = polylines.get(id)!;
                old.width = (p.lineWidth as number | undefined) ?? old.width;
                return polyObj(old);
            },
            delete: async (ids: string[]) => { for (const id of ids) polylines.delete(id); return true; },
        },
        pcb_PrimitiveComponent: {
            getAll: async () => [...parts.values()].map(partObj),
            get: async (id: string) => parts.has(id) ? partObj(parts.get(id)!) : undefined,
            modify: async (id: string, p: Record<string, number>) => {
                calls.push(['component.modify', id, p]);
                const part = parts.get(id)!;
                Object.assign(part, { x: p.x ?? part.x, y: p.y ?? part.y, rotation: p.rotation ?? part.rotation, layer: p.layer ?? part.layer });
                return partObj(part);
            },
            getAllPinsByPrimitiveId: async (id: string) => {
                const p = parts.get(id)!;
                // Pads = origin + rot_ccw(r)(mirror_y(fp)) on the bottom, rot_ccw(r)(fp) on top.
                const a = p.rotation * Math.PI / 180;
                return p.pads.map(pad => {
                    const dy = p.layer === 2 ? -pad.dy : pad.dy;
                    return {
                        getState_PadNumber: () => pad.n, getState_Net: () => pad.net, getState_Layer: () => p.layer,
                        getState_X: () => p.x + pad.dx * Math.cos(a) - dy * Math.sin(a),
                        getState_Y: () => p.y + pad.dx * Math.sin(a) + dy * Math.cos(a),
                    };
                });
            },
        },
        pcb_MathPolygon: { createPolygon: (source: unknown[]) => ({ source }) },
    };
    (globalThis as unknown as { eda: unknown }).eda = eda;
    (globalThis as unknown as { EPCB_PrimitiveViaType: unknown }).EPCB_PrimitiveViaType = { VIA: 'VIA' };
    const saved: string[] = [];
    const rollbacks: Array<{ id: string; scope: RollbackScope }> = [];
    const snapshot = () => structuredClone({ lines: [...lines], vias: [...vias], parts: [...parts] });
    let checkpoint: ReturnType<typeof snapshot> | undefined;
    const checkpointer = {
        save: async (_minor: boolean, name?: string) => { saved.push(name ?? ''); checkpoint = snapshot(); return 'cp1'; },
        restore: async () => true,
        rollback: async (id: string, scope: RollbackScope) => {
            rollbacks.push({ id, scope });
            const cp = checkpoint!;
            lines.clear(); for (const [k, v] of cp.lines) lines.set(k, v);
            vias.clear(); for (const [k, v] of cp.vias) vias.set(k, v);
            parts.clear(); for (const [k, v] of cp.parts) parts.set(k, v);
            return { rollback: 'restored' as const, checkpointId: id };
        },
    };
    return { lines, vias, parts, polylines, calls, behaviour, checkpointer, saved, rollbacks };
}

const ops = (...list: unknown[]) => EditPcbRequestSchema().parse({ ops: list }) as unknown as Record<string, unknown>;

test('edit-pcb is a PCB command', () => {
    assert.equal(requiredMcpDocumentContext('edit-pcb', {}), 'pcb');
});

test('schema: mm inputs, layer names, and nothing-to-change refusals', () => {
    const parsed = EditPcbRequestSchema().parse({ ops: [{ op: 'track', net: 'A', layer: 'INNER_2', points: [[0, 0], [1, 0]], width: 0.2 }] });
    assert.equal(parsed.dry_run, false);
    assert.throws(() => EditPcbRequestSchema().parse({ ops: [{ op: 'track', net: 'A', layer: 'NOPE', points: [[0, 0], [1, 0]], width: 0.2 }] }), /Unknown layer/);
    assert.throws(() => EditPcbRequestSchema().parse({ ops: [{ op: 'via', net: 'A', x: 0, y: 0, diameter: 0.3, drill: 0.3 }] }), /drill must be smaller/);
    assert.throws(() => EditPcbRequestSchema().parse({ ops: [{ op: 'place', target: 'U1' }] }), /nothing to change/);
    assert.throws(() => EditPcbRequestSchema().parse({ ops: [{ op: 'place', target: 'U1', x: 1 }] }), /both x and y/);
    assert.throws(() => EditPcbRequestSchema().parse({ ops: [{ op: 'set_track', id: 'a' }] }), /nothing to change/);
    assert.throws(() => EditPcbRequestSchema().parse({ ops: [{ op: 'track', net: 'A', layer: 1, points: [[0, 0], [1, 0]], width: 0.2, extra: 1 }] }));
});

test('segmentCovered joins collinear pieces and rejects gaps', () => {
    const seg = { x1: 0, y1: 0, x2: 100, y2: 0 };
    assert.ok(segmentCovered(seg, [{ x1: 0, y1: 0, x2: 40, y2: 0 }, { x1: 100, y1: 0, x2: 40, y2: 0 }]));
    assert.ok(!segmentCovered(seg, [{ x1: 0, y1: 0, x2: 40, y2: 0 }, { x1: 50, y1: 0, x2: 100, y2: 0 }]));
    assert.ok(!segmentCovered(seg, [{ x1: 0, y1: 1, x2: 100, y2: 1 }]));
    const diff = diffLines(new Map([['a', { id: 'a', net: 'N', layer: 1, x1: 0, y1: 0, x2: 1, y2: 0, width: 5 }]]),
        new Map([['a', { id: 'a', net: 'N', layer: 1, x1: 0, y1: 0, x2: 2, y2: 0, width: 5 }], ['b', { id: 'b', net: 'N', layer: 1, x1: 0, y1: 0, x2: 0, y2: 1, width: 5 }]]));
    assert.deepEqual(diff, { created: ['b'], changed: ['a'], removed: [] });
});

test('track: mm become mil, a zero-length segment is dropped, and ids are reported', async () => {
    const pcb = fakePcb();
    const result = await editPcb(ops({ op: 'track', net: 'SIG', layer: 'TOP', points: [[0, 0], [0, 0], [2.54, 0], [2.54, 2.54]], width: 0.254 }),
        { checkpointer: pcb.checkpointer });
    const creates = pcb.calls.filter(c => c[0] === 'line.create');
    assert.equal(creates.length, 2);
    assert.deepEqual(creates[0], ['line.create', 'SIG', 1, 0, 0, 100, 0, 10]);
    assert.deepEqual(result.created['0'], ['L1', 'L2']);
    assert.match(result.warnings.join('\n'), /1 zero-length segment\(s\) dropped/);
    assert.equal(result.checkpointId, 'cp1');
    assert.deepEqual(pcb.saved, ['Before edit_pcb']);
});

test('track: a create merged into an old line is reported as changed, and the old id is in the rollback scope', async () => {
    const pcb = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    pcb.behaviour.mergeCollinear = true;
    const result = await editPcb(ops({ op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.254 }), { checkpointer: pcb.checkpointer });
    assert.deepEqual(result.changed['0'], ['OLD']);
    assert.equal(result.created['0'], undefined);
    assert.deepEqual(pcb.lines.get('OLD'), { id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 200, y2: 0, width: 10 });

    // The same merge, then a failing op: the guarded rollback owns the merged-into id.
    const again = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    again.behaviour.mergeCollinear = true;
    again.behaviour.failCreateAt = 2;
    await assert.rejects(editPcb(ops(
        { op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.254 },
        { op: 'via', net: 'SIG', x: 5.08, y: 0, diameter: 0.6, drill: 0.3 },
    ), { checkpointer: again.checkpointer }), /op 1 \(via: .*native create failed; all edits rolled back to checkpoint cp1/);
    assert.equal(again.rollbacks.length, 1);
    assert.equal(again.rollbacks[0].scope.ownsNewRecords, true);
    assert.ok(new Set(again.rollbacks[0].scope.ids).has('OLD'));
    assert.equal(again.lines.get('OLD')!.x2, 100);
});

test('track: a merge that replaces the old line reports the new id as created and the old one as deleted', async () => {
    const pcb = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    pcb.behaviour.mergeCollinear = true;
    pcb.behaviour.mergeNewId = true;
    const result = await editPcb(ops({ op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.254 }), { checkpointer: pcb.checkpointer });
    assert.deepEqual(result.created['0'], ['L1']);
    assert.equal(result.changed['0'], undefined);
    assert.deepEqual(result.deleted, ['OLD']);
    assert.deepEqual(pcb.lines.get('L1'), { id: 'L1', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 200, y2: 0, width: 10 });

    // A later op on the old id in the same batch fails and rolls back.
    const again = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    again.behaviour.mergeCollinear = true;
    again.behaviour.mergeNewId = true;
    await assert.rejects(editPcb(ops(
        { op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.254 },
        { op: 'set_track', id: 'OLD', width: 0.3 },
    ), { checkpointer: again.checkpointer }), /track OLD is gone \(merged or split by an earlier op\)[\s\S]*rolled back/);
    assert.deepEqual([...again.lines.keys()], ['OLD']);
});

test('track: a merge into a line of another width is a warning naming that width; same-width merges and end-to-end neighbours are not', async () => {
    const pcb = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    pcb.behaviour.mergeCollinear = true;
    const result = await editPcb(ops({ op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.3 }), { checkpointer: pcb.checkpointer });
    assert.equal(pcb.lines.get('OLD')!.width, 10);
    assert.deepEqual(result.changed['0'], ['OLD']);
    assert.match(result.warnings.join('\n'), /op 0: the track merged into copper of width 0\.254 mm, not 0\.3 mm \(OLD\)/);

    const same = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    same.behaviour.mergeCollinear = true;
    const clean = await editPcb(ops({ op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.254 }), { checkpointer: same.checkpointer });
    assert.deepEqual(clean.warnings, []);

    // No merge: a new 0.3 mm line that only touches a 10 mil neighbour end to end.
    const touching = fakePcb({ lines: [{ id: 'OLD', net: 'SIG', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    const apart = await editPcb(ops({ op: 'track', net: 'SIG', layer: 1, points: [[2.54, 0], [5.08, 0]], width: 0.3 }), { checkpointer: touching.checkpointer });
    assert.deepEqual(apart.created['0'], ['L1']);
    assert.deepEqual(apart.warnings, []);
});

test('segmentOverlaps keeps collinear lines that share length with the segment, not ones that only touch', () => {
    const seg = { x1: 100, y1: 0, x2: 200, y2: 0 };
    const longer = { id: 'a', x1: 0, y1: 0, x2: 300, y2: 0 };
    const touching = { id: 'b', x1: 0, y1: 0, x2: 100, y2: 0 };
    const parallel = { id: 'c', x1: 100, y1: 5, x2: 200, y2: 5 };
    const part = { id: 'd', x1: 150, y1: 0, x2: 250, y2: 0 };
    assert.deepEqual(segmentOverlaps(seg, [longer, touching, parallel, part]).map(l => l.id), ['a', 'd']);
});

test('set_track: a width the modify did not apply fails and rolls back', async () => {
    const pcb = fakePcb({ lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    pcb.behaviour.ignoreLineWidth = true;
    await assert.rejects(editPcb(ops({ op: 'set_track', id: 'T1', width: 0.3 }), { checkpointer: pcb.checkpointer }),
        /track T1 reads back width 0\.254 mm, not 0\.3 mm: the width was not applied[\s\S]*rolled back/);
    assert.equal(pcb.rollbacks.length, 1);

    const applied = fakePcb({ lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    const result = await editPcb(ops({ op: 'set_track', id: 'T1', width: 0.3 }), { checkpointer: applied.checkpointer });
    assert.deepEqual(result.changed['0'], ['T1']);
    assert.deepEqual(result.warnings, []);

    // A width stored rounded (under 1 mil off) is a warning, not a failure.
    const rounded = fakePcb({ lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    rounded.behaviour.roundLineWidth = 1;
    const kept = await editPcb(ops({ op: 'set_track', id: 'T1', width: 0.3 }), { checkpointer: rounded.checkpointer });
    assert.equal(rounded.lines.get('T1')!.width, 12);
    assert.deepEqual(kept.warnings, ['op 0: track T1 stored with width 0.3048 mm']);
});

test('delete: ids are resolved by type, a via goes to Via.delete, and a footprint pad or via or a part is refused', async () => {
    const parts: Part[] = [{ id: 'cmpA', designator: 'U1', x: 0, y: 0, rotation: 0, layer: 1, pads: [] }];
    const pcb = fakePcb({
        lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 10, y2: 0, width: 5 }],
        vias: [{ id: 'V9', net: 'N', x: 0, y: 0, diameter: 24, hole: 12 }, { id: 'cmpAe3', net: 'GND', x: 1, y: 1, diameter: 20, hole: 10 }],
        parts,
    });
    const result = await editPcb(ops({ op: 'delete', ids: ['V9', 'T1'] }), { checkpointer: pcb.checkpointer });
    assert.deepEqual(pcb.calls.filter(c => c[0].endsWith('.delete')), [['via.delete', 'V9'], ['line.delete', 'T1']]);
    assert.deepEqual(result.deleted.sort(), ['T1', 'V9']);

    const refused = fakePcb({ vias: [{ id: 'cmpAe3', net: 'GND', x: 1, y: 1, diameter: 20, hole: 10 }], parts });
    await assert.rejects(editPcb(ops({ op: 'delete', ids: ['cmpAe3'] }), { checkpointer: refused.checkpointer }), /cmpAe3 is a pad or via of part U1's footprint/);
    await assert.rejects(editPcb(ops({ op: 'delete', ids: ['cmpA'] }), { checkpointer: refused.checkpointer }), /is a part/);
    await assert.rejects(editPcb(ops({ op: 'delete', ids: ['nope'] }), { checkpointer: refused.checkpointer }), /validation failed, nothing applied[\s\S]*no track, arc, via or polyline/);
    assert.deepEqual(refused.saved, []);
});

test('delete: a delete that returns true but leaves the line fails and rolls back', async () => {
    const pcb = fakePcb({ lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 10, y2: 0, width: 5 }] });
    pcb.behaviour.lineDeleteLies = true;
    await assert.rejects(editPcb(ops({ op: 'delete', ids: ['T1'] }), { checkpointer: pcb.checkpointer }), /still present after delete \(T1\)[\s\S]*rolled back/);
    assert.equal(pcb.rollbacks.length, 1);
    assert.ok(new Set(pcb.rollbacks[0].scope.ids).has('T1'), 'a deleted id is the batch\'s own record');
});

test('place: pose is written in mil, read back, and pads come back in mm', async () => {
    const pcb = fakePcb({ parts: [{ id: 'cmpR', designator: 'R1', x: 0, y: 0, rotation: 0, layer: 1, pads: [{ n: '1', dx: -20, dy: 10, net: 'A' }, { n: '2', dx: 20, dy: 10, net: 'B' }] }] });
    const result = await editPcb(ops({ op: 'place', target: 'r1', x: 25.4, y: -2.54, rotation: 90, side: 'bottom' }), { checkpointer: pcb.checkpointer });
    assert.deepEqual(pcb.calls.find(c => c[0] === 'component.modify'), ['component.modify', 'cmpR', { x: 1000, y: -100, rotation: 90, layer: 2 }]);
    const placed = result.placed!['0'];
    assert.equal(placed.side, 'bottom');
    assert.equal(placed.rotation, 90);
    assert.deepEqual(placed.pads.map(p => [p.number, p.x, p.y, p.net]), [['1', 25.654, -3.048, 'A'], ['2', 25.654, -2.032, 'B']]);
    assert.deepEqual(result.changed['0'], ['cmpR']);
});

test('via: rounded sizes are a warning; a later op on a deleted id fails validation', async () => {
    const pcb = fakePcb();
    const result = await editPcb(ops({ op: 'via', net: 'GND', x: 1, y: 2, diameter: 0.45, drill: 0.2 }), { checkpointer: pcb.checkpointer });
    assert.deepEqual(result.created['0'], ['V1']);
    assert.match(result.warnings.join('\n'), /EasyEDA rounds via sizes/);

    const other = fakePcb({ lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 10, y2: 0, width: 5 }] });
    await assert.rejects(editPcb(ops({ op: 'delete', ids: ['T1'] }, { op: 'set_track', id: 'T1', width: 0.3 }), { checkpointer: other.checkpointer }),
        /op 1 \(set_track\): track T1 was deleted by an earlier op/);
});

test('set_track on an id merged away by an earlier op fails with a clear error and rolls back', async () => {
    const pcb = fakePcb({ lines: [{ id: 'A', net: 'N', layer: 1, x1: 0, y1: 0, x2: 100, y2: 0, width: 10 }] });
    // An earlier op deletes A natively in a way the plan could not foresee (merge): simulate by removing it on create.
    const create = (globalThis as unknown as { eda: { pcb_PrimitiveLine: { create: (...a: unknown[]) => Promise<unknown> } } }).eda.pcb_PrimitiveLine;
    const original = create.create;
    create.create = async (...args: unknown[]) => { pcb.lines.delete('A'); return original(...args); };
    await assert.rejects(editPcb(ops(
        { op: 'track', net: 'N', layer: 1, points: [[0, 1], [1, 1]], width: 0.254 },
        { op: 'set_track', id: 'A', width: 0.3 },
    ), { checkpointer: pcb.checkpointer }), /op 1 \(set_track: .*is gone \(merged or split by an earlier op\)[\s\S]*rolled back/);
    assert.ok(new Set(pcb.rollbacks[0].scope.ids).has('A'));
});

test('polyline goes to pcb_PrimitivePolyline on a non-copper layer; copper is refused', async () => {
    const pcb = fakePcb();
    const result = await editPcb(ops({ op: 'polyline', layer: 'TOP_SILKSCREEN', points: [[0, 0], [2.54, 0], [2.54, 2.54]], width: 0.254, closed: true }),
        { checkpointer: pcb.checkpointer });
    assert.deepEqual(pcb.calls[0], ['polyline.create', '', 3, [0, 0, 'L', 100, 0, 100, 100, 0, 0], 10]);
    assert.deepEqual(result.created['0'], ['P1']);
    await assert.rejects(editPcb(ops({ op: 'polyline', layer: 'TOP', points: [[0, 0], [1, 0]], width: 0.2 }), { checkpointer: pcb.checkpointer }), /is copper/);
});

test('dry run plans without a checkpoint or a write', async () => {
    const pcb = fakePcb({ lines: [{ id: 'T1', net: 'N', layer: 1, x1: 0, y1: 0, x2: 10, y2: 0, width: 5 }] });
    const result = await editPcb({ ...ops({ op: 'set_track', id: 'T1', end: [1, 0] }, { op: 'via', net: 'N', x: 1, y: 0, diameter: 0.6, drill: 0.3 }), dry_run: true },
        { checkpointer: pcb.checkpointer });
    assert.equal(result.dry_run, true);
    assert.deepEqual(result.plan, ['0: set_track T1 end (1,0)', '1: via N at (1,0) d0.6/0.3']);
    assert.deepEqual(pcb.saved, []);
    assert.deepEqual(pcb.calls, []);
});

test('a throw in op 3 rolls back through the checkpoint and names the op', async () => {
    const pcb = fakePcb({ parts: [{ id: 'cmpR', designator: 'R1', x: 0, y: 0, rotation: 0, layer: 1, pads: [] }] });
    pcb.behaviour.failCreateAt = 3;
    await assert.rejects(editPcb(ops(
        { op: 'via', net: 'A', x: 0, y: 0, diameter: 0.6, drill: 0.3 },
        { op: 'place', target: 'R1', x: 1, y: 1 },
        { op: 'via', net: 'A', x: 1, y: 0, diameter: 0.6, drill: 0.3 },
        { op: 'via', net: 'A', x: 2, y: 0, diameter: 0.6, drill: 0.3 },
    ), { checkpointer: pcb.checkpointer }), /op 3 \(via: via A at \(2,0\)/);
    assert.equal(pcb.rollbacks.length, 1);
    const scope = new Set(pcb.rollbacks[0].scope.ids);
    assert.ok(scope.has('cmpR') && scope.has('V1') && scope.has('V2'));
    assert.equal(pcb.vias.size, 0);
    assert.equal(pcb.parts.get('cmpR')!.x, 0);
});

test('a restored rollback names lost region rules', async () => {
    const pcb = fakePcb();
    pcb.behaviour.failCreateAt = 1;
    pcb.checkpointer.rollback = async (id: string) => ({
        rollback: 'restored' as const, checkpointId: id,
        restore_mismatch: { differing: 1, sample: ['RULE_SELECTOR:["RULE_SELECTOR",["REGION","r1"]]'], region_rule_fields: [{ record: 'RULE_SELECTOR:["RULE_SELECTOR",["REGION","r1"]]', field: 'ruleKeyValue' }] },
    });
    await assert.rejects(editPcb(ops({ op: 'via', net: 'A', x: 0, y: 0, diameter: 0.6, drill: 0.3 }), { checkpointer: pcb.checkpointer }),
        /rolled back to checkpoint cp1; restore_mismatch: .*\["REGION","r1"\]\] ruleKeyValue/);
});

test('a restored rollback says whether lost region rules were written back', async () => {
    const pcb = fakePcb();
    pcb.behaviour.failCreateAt = 1;
    pcb.checkpointer.rollback = async (id: string) => ({
        rollback: 'restored' as const, checkpointId: id,
        region_rules_reapplied: { reapplied: true, fixed: [{ record: 'RULE_SELECTOR:["RULE_SELECTOR",["REGION","r1"]]', field: 'ruleKeyValue' }], still_differing: 0 },
    });
    await assert.rejects(editPcb(ops({ op: 'via', net: 'A', x: 0, y: 0, diameter: 0.6, drill: 0.3 }), { checkpointer: pcb.checkpointer }),
        /rolled back to checkpoint cp1; region_rules_reapplied: yes, 1 region rule field\(s\) back, 0 still differ$/);
});

test('mm round trip: 1 mm is 39.3701 mil', () => {
    assert.equal(Math.round(1 * MIL * 1e4) / 1e4, 39.3701);
});
