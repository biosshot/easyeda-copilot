import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { deleteAndVerify, isFootprintViaId, splitFootprintVias } from '../src/eda/pcb-primitive-delete';

const runtime = buildSync({
    entryPoints: [join(__dirname, '../src/eda/pcb-assemble.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['@copilot/shared/types/eda'],
}).outputFiles[0].text;

const LAYER = {
    TOP: 1, BOTTOM: 2, TOP_SILKSCREEN: 3, BOARD_OUTLINE: 11, MULTI: 12, DOCUMENT: 13, MECHANICAL: 14,
    INNER_1: 15, INNER_30: 44,
} as const;

type Item = { id: string; net?: string; layer?: number };
type Group = 'line' | 'arc' | 'polyline' | 'fill' | 'pour' | 'region' | 'via' | 'component' | 'pad';

/** Fake PCB: one store per primitive type, delete() configurable to lie. */
function fakePcb(items: Partial<Record<Group, Item[]>>, options: {
    copperLayers?: number;
    /** delete() returns true but keeps these IDs (EasyEDA no-op deletes). */
    stickyIds?: Set<string>;
    lineCreate?: (args: unknown[]) => unknown;
    /** getAllPrimitiveId() of these groups throws (component read, delete read-back). */
    failIdRead?: Set<Group>;
} = {}) {
    const store = new Map<Group, Item[]>();
    for (const group of ['line', 'arc', 'polyline', 'fill', 'pour', 'region', 'via', 'component', 'pad'] as Group[]) {
        store.set(group, [...(items[group] ?? [])]);
    }
    const deleteCalls: Array<[Group, string[]]> = [];
    const lineCreates: unknown[][] = [];
    const logs: string[] = [];
    const primitive = (item: Item) => ({
        getState_PrimitiveId: () => item.id,
        getState_Net: () => item.net,
        getState_Layer: () => item.layer,
        getState_PadNumber: () => item.id,
        getState_PourName: () => item.id,
    });
    const api = (group: Group) => ({
        getAllPrimitiveId: async () => {
            if (options.failIdRead?.has(group)) throw new Error(`${group} ids unavailable`);
            return store.get(group)!.map(item => item.id);
        },
        getAll: async (_net?: string, layer?: number) => store.get(group)!
            .filter(item => layer === undefined || item.layer === layer)
            .map(primitive),
        delete: async (ids: string[]) => {
            deleteCalls.push([group, [...ids]]);
            store.set(group, store.get(group)!.filter(item => !ids.includes(item.id) || options.stickyIds?.has(item.id)));
            return true;
        },
    });
    const eda = {
        sys_Environment: { getEditorCurrentVersion: () => '3.2.0' },
        sys_Log: { add: (message: string) => logs.push(message) },
        sys_Message: { showToastMessage: () => undefined },
        pcb_PrimitiveLine: {
            ...api('line'),
            create: async (...args: unknown[]) => {
                lineCreates.push(args);
                if (options.lineCreate) return options.lineCreate(args);
                return { done: () => undefined };
            },
        },
        pcb_PrimitiveArc: api('arc'),
        pcb_PrimitivePolyline: api('polyline'),
        pcb_PrimitiveFill: api('fill'),
        pcb_PrimitivePour: { ...api('pour'), get: async () => undefined },
        pcb_PrimitiveRegion: api('region'),
        pcb_PrimitiveVia: api('via'),
        pcb_PrimitiveComponent: api('component'),
        pcb_PrimitivePad: api('pad'),
        pcb_Layer: { getTheNumberOfCopperLayers: async () => options.copperLayers ?? 2 },
        pcb_Document: { startCalculatingRatline: async () => true },
    };
    const module = { exports: {} as any };
    runInNewContext(runtime, {
        module, exports: module.exports, require, setTimeout, clearTimeout, AbortController, AbortSignal,
        eda,
        EPCB_LayerId: LAYER,
        ESYS_LogType: { INFO: 'info', WARNING: 'warning', ERROR: 'error' },
        ESYS_ToastMessageType: { INFO: 'info', WARNING: 'warning', SUCCESS: 'success', ERROR: 'error' },
    });
    return { module: module.exports, store, deleteCalls, lineCreates, logs };
}

/** Values built inside the vm have foreign prototypes; compare them as plain data. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const ids = (pcb: ReturnType<typeof fakePcb>, group: Group) => pcb.store.get(group)!.map(item => item.id);
const deletedIds = (pcb: ReturnType<typeof fakePcb>) => pcb.deleteCalls.flatMap(([, list]) => list).sort();
const emptyApplication = { tracks: [], vias: [], zones: [] };

test('clearRouting all removes only routing copper', async () => {
    const pcb = fakePcb({
        line: [
            { id: 'line-top', net: 'NET_A', layer: LAYER.TOP },
            { id: 'line-silk', net: '', layer: LAYER.TOP_SILKSCREEN },
            { id: 'line-outline', net: '', layer: LAYER.BOARD_OUTLINE },
            { id: 'line-doc', net: '', layer: LAYER.DOCUMENT },
        ],
        arc: [{ id: 'arc-mech', net: '', layer: LAYER.MECHANICAL }],
        polyline: [{ id: 'poly-bottom', net: 'NET_B', layer: LAYER.BOTTOM }],
        fill: [
            { id: 'fill-silk', net: '', layer: LAYER.TOP_SILKSCREEN },
            { id: 'fill-top', net: 'NET_A', layer: LAYER.TOP },
        ],
        pour: [{ id: 'pour-1', net: 'GND', layer: LAYER.BOTTOM }],
        region: [{ id: 'region-keepout', layer: LAYER.TOP }],
    });
    const result = await pcb.module.applyRoutingCopper({
        ...emptyApplication,
        clearRouting: { tracks: 'all', zones: 'all' },
    });
    assert.deepEqual(deletedIds(pcb), ['fill-top', 'line-top', 'poly-bottom', 'pour-1']);
    assert.deepEqual(ids(pcb, 'line'), ['line-silk', 'line-outline', 'line-doc']);
    assert.deepEqual(ids(pcb, 'arc'), ['arc-mech']);
    assert.deepEqual(ids(pcb, 'fill'), ['fill-silk']);
    assert.deepEqual(ids(pcb, 'region'), ['region-keepout'], 'rule regions and keep-outs are never routing copper');
    assert.deepEqual(plain(result.cleared.map((item: any) => item.deleted)), [{ line: 1, polyline: 1 }, { pour: 1, fill: 1 }]);
});

test('inner copper layers are cleared only when active', async () => {
    const pcb = fakePcb({
        line: [
            { id: 'line-in1', net: 'NET_A', layer: LAYER.INNER_1 },
            { id: 'line-in3', net: 'NET_A', layer: LAYER.INNER_1 + 2 },
        ],
    }, { copperLayers: 4 });
    await pcb.module.applyRoutingCopper({ ...emptyApplication, clearRouting: { tracks: ['NET_A'] } });
    assert.deepEqual(deletedIds(pcb), ['line-in1']);
});

test('a pour is cleared on any copper layer, also an inactive inner one', async () => {
    const pcb = fakePcb({
        fill: [{ id: 'fill-in3', net: 'GND', layer: LAYER.INNER_1 + 2 }],
        pour: [
            { id: 'pour-in1', net: 'GND', layer: LAYER.INNER_1 },
            { id: 'pour-in3', net: 'GND', layer: LAYER.INNER_1 + 2 },
            { id: 'pour-silk', net: 'GND', layer: LAYER.TOP_SILKSCREEN },
        ],
    }, { copperLayers: 4 });
    await pcb.module.applyRoutingCopper({ ...emptyApplication, clearRouting: { zones: ['GND'] } });
    assert.deepEqual(deletedIds(pcb), ['pour-in1', 'pour-in3']);
    assert.deepEqual(ids(pcb, 'fill'), ['fill-in3'], 'a fill on an inactive inner layer is kept');
});

test('footprint vias are never deleted by a routing cleanup', async () => {
    const pcb = fakePcb({
        component: [{ id: 'aaaaaaaaaaaaaaaa' }],
        via: [
            { id: 'aaaaaaaaaaaaaaaae3', net: 'GND' },
            { id: '0123456789abcde7', net: 'GND' },
            { id: '1111111111111111', net: 'GND' },
            { id: '2222222222222222', net: 'NET_A' },
        ],
    });
    const result = await pcb.module.applyRoutingCopper({ ...emptyApplication, clearRouting: { vias: ['GND'] } });
    assert.deepEqual(deletedIds(pcb), ['0123456789abcde7', '1111111111111111']);
    assert.deepEqual(ids(pcb, 'via'), ['aaaaaaaaaaaaaaaae3', '2222222222222222']);
    assert.deepEqual(plain(result.footprintViasSkipped), ['aaaaaaaaaaaaaaaae3']);
    assert.deepEqual(plain(result.cleared[0].deleted), { via: 2 });
    assert.deepEqual(plain(result.clearedCounts), { vias: 2 }, 'deleted counts per item, apart from the created ones');
    assert.equal(result.vias, 0);
    assert.ok(pcb.logs.some(message => message.includes('kept 1 footprint via')));
});

test('a delete that returns true but keeps primitives fails a strict cleanup', async () => {
    const pcb = fakePcb({
        line: [{ id: 'line-1', net: 'NET_A', layer: LAYER.TOP }, { id: 'line-2', net: 'NET_A', layer: LAYER.TOP }],
    }, { stickyIds: new Set(['line-2']) });
    await assert.rejects(
        pcb.module.applyRoutingCopper({ ...emptyApplication, clearRouting: { tracks: 'all' } }),
        /copper cleanup failed: PCB cleanup line: 1 primitive\(s\) still present after delete \(line-2\)/,
    );
});

test('a non-strict cleanup counts only primitives that are really gone and warns', async () => {
    const pcb = fakePcb({
        line: [{ id: 'line-1', net: 'NET_A', layer: LAYER.TOP }, { id: 'line-2', net: 'NET_A', layer: LAYER.TOP }],
    }, { stickyIds: new Set(['line-1', 'line-2']) });
    const result = await pcb.module.clearCurrentPcbBoard({ items: ['tracks'] });
    assert.deepEqual(plain(result.deleted), {});
    assert.deepEqual(plain(result.notDeleted), { line: ['line-1', 'line-2'] });
    assert.ok(pcb.logs.some(message => message.includes('2 primitive(s) still present after delete')));
});

test('deleteAndVerify reports remaining IDs and an unverifiable read-back', async () => {
    const sticky = { getAllPrimitiveId: async () => ['a', 'b'], delete: async () => true };
    assert.deepEqual(await deleteAndVerify(sticky, ['a', 'c']), { deleted: ['c'], remaining: ['a'], returned: true });
    const unreadable = { getAllPrimitiveId: async () => { throw new Error('offline'); }, delete: async () => true };
    const result = await deleteAndVerify(unreadable, ['a']);
    assert.deepEqual(result.deleted, []);
    assert.equal(result.readBackError, 'offline');
    assert.deepEqual(await deleteAndVerify(sticky, []), { deleted: [], remaining: [] });
});

test('footprint via IDs need a real component prefix', () => {
    const components = new Set(['aaaaaaaaaaaaaaaa']);
    assert.equal(isFootprintViaId('aaaaaaaaaaaaaaaae12', components), true);
    assert.equal(isFootprintViaId('0123456789abcde7', components), false);
    assert.equal(isFootprintViaId('aaaaaaaaaaaaaaaa', components), false);
    assert.deepEqual(splitFootprintVias(['aaaaaaaaaaaaaaaae1', 'bbbb'], components), {
        board: ['bbbb'], footprint: ['aaaaaaaaaaaaaaaae1'],
    });
});

test('a sub-resolution routed segment is merged instead of failing the transaction', async () => {
    const pcb = fakePcb({}, {
        lineCreate: args => {
            const [, , x1, y1, x2, y2] = args as number[];
            if (x1 === x2 && y1 === y2) throw new Error('native zero-length error');
            return {};
        },
    });
    const result = await pcb.module.applyRoutingCopper({
        ...emptyApplication,
        tracks: [{ id: 't1', net: 'NET_A', layer: LAYER.TOP, widthMm: 0.2, points: [
            { x: 0, y: 0 }, { x: 0.0000004, y: 0 }, { x: 1, y: 0 },
        ] }],
    });
    assert.equal(pcb.lineCreates.length, 1);
    const [, , x1, y1, x2] = pcb.lineCreates[0] as number[];
    assert.equal(x1, 0);
    assert.equal(y1, 0);
    assert.equal(x2, Math.round(1000 / 25.4 * 10_000) / 10_000, 'the end point is kept, rounded to EasyEDA resolution');
    assert.equal(result.segmentsDropped, 1);
});

test('a native track create error names the track, net, layer and segment', async () => {
    const pcb = fakePcb({}, { lineCreate: () => { throw new Error('native refusal'); } });
    await assert.rejects(
        pcb.module.applyRoutingCopper({
            ...emptyApplication,
            tracks: [{ id: 't9', net: 'NET_B', layer: LAYER.BOTTOM, widthMm: 0.2, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }] }],
        }),
        /track creation failed: Failed to create routed track t9 \(NET_B, layer 2, segment 0: 0,0→1,0 mm\): (Error: )?native refusal/,
    );
});

test('normalizeTrackPoints keeps exact ends and drops a whole collapsed track', () => {
    const pcb = fakePcb({});
    const { normalizeTrackPoints } = pcb.module;
    assert.deepEqual(plain(normalizeTrackPoints([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10.01, y: 0 }])), {
        points: [{ x: 0, y: 0 }, { x: 10.01, y: 0 }], dropped: 1,
    });
    assert.deepEqual(plain(normalizeTrackPoints([{ x: 0, y: 0 }, { x: 0.00001, y: 0 }])), { points: [], dropped: 1 });
    assert.deepEqual(plain(normalizeTrackPoints([{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }])), {
        points: [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }], dropped: 0,
    });
});

test('preserveBoardOutline keeps outline lines out of a general cleanup', async () => {
    const pcb = fakePcb({ line: [{ id: 'outline-1', layer: LAYER.BOARD_OUTLINE }] });
    const result = await pcb.module.clearCurrentPcbBoard({ items: ['tracks'], preserveBoardOutline: true });
    assert.deepEqual(plain(result.deleted), {}, 'outline lines are preserved, not counted');
    assert.deepEqual(pcb.deleteCalls, []);
});

test('a strict via cleanup that cannot read component IDs deletes no via', async () => {
    const pcb = fakePcb({
        component: [{ id: 'aaaaaaaaaaaaaaaa' }],
        via: [{ id: 'aaaaaaaaaaaaaaaae3', net: 'GND' }, { id: '1111111111111111', net: 'GND' }],
    }, { failIdRead: new Set(['component']) });
    await assert.rejects(
        pcb.module.applyRoutingCopper({ ...emptyApplication, clearRouting: { vias: 'all' } }),
        /copper cleanup failed: PCB cleanup via cannot identify footprint vias: component ids unavailable/,
    );
    assert.deepEqual(pcb.deleteCalls, []);

    const lenient = fakePcb({
        component: [{ id: 'aaaaaaaaaaaaaaaa' }],
        via: [{ id: '1111111111111111', net: 'GND' }],
    }, { failIdRead: new Set(['component']) });
    const result = await lenient.module.clearCurrentPcbBoard({ items: ['vias'] });
    assert.deepEqual(lenient.deleteCalls, [], 'non-strict mode skips every via instead of guessing');
    assert.deepEqual(plain(result.deleted), {});
});

test('a strict cleanup whose delete cannot be read back fails instead of counting it', async () => {
    const pcb = fakePcb({
        line: [{ id: 'line-1', net: 'NET_A', layer: LAYER.TOP }],
    }, { failIdRead: new Set(['line']) });
    await assert.rejects(
        pcb.module.applyRoutingCopper({ ...emptyApplication, clearRouting: { tracks: 'all' } }),
        /PCB cleanup line: deletion of 1 primitive\(s\) could not be verified: (Error: )?line ids unavailable/,
    );
    const lenient = fakePcb({
        line: [{ id: 'line-1', net: 'NET_A', layer: LAYER.TOP }],
    }, { failIdRead: new Set(['line']) });
    const result = await lenient.module.clearCurrentPcbBoard({ items: ['tracks'], preserveBoardOutline: true });
    assert.deepEqual(plain(result.deleted), {}, 'an unverified delete is not counted');
    assert.ok(lenient.logs.some(message => message.includes('could not be verified')));
});
