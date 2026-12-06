import assert from 'node:assert/strict';
import test from 'node:test';
import {
    editSchematic,
    inferFlagKind,
    inferPortDirection,
    orthogonalPath,
    rotateCw,
} from '../src/eda/edit-schematic.ts';
import { requiredMcpDocumentContext } from '../src/eda/mcp-document-context.ts';
import { EditSchematicRequestSchema } from '../../shared/types/edit-schematic.ts';

type PinDef = { number: string; name: string; dx: number; dy: number; nc?: boolean };
type Comp = {
    type: string; designator?: string; x: number; y: number; rotation: number; mirror: boolean; libName?: string;
    net?: string; name?: string; otherProperty: Record<string, unknown>; addIntoBom?: boolean; addIntoPcb?: boolean;
    manufacturerId?: string; supplierId?: string; subPartName?: string; deviceUuid?: string;
    pins: PinDef[];
};
type State = { components: Map<string, Comp>; wires: Map<string, number[]>; texts: Map<string, string>; nets?: Record<string, string> };

const NOT_A_PART = '仅当器件类型为元件时才可修改';
/** Synthetic library devices: LCSC number -> 32-hex uuid, and the sub-parts of the multi-unit ones. */
const LCSC_DEVICES: Record<string, string> = { C25744: 'd'.repeat(32), C99001: 'e'.repeat(32), C99002: 'f'.repeat(32) };
const MULTI_UNIT: Record<string, string[]> = { ['e'.repeat(32)]: ['DUAL.1', 'DUAL.2'], ['f'.repeat(32)]: ['PAIR.1', 'PAIR.2'] };

function clone(state: State): State {
    return structuredClone(state);
}

/** In-memory schematic page that mimics the native API shapes edit-schematic relies on. */
function mockPage(init: Partial<Record<string, Partial<Comp>>> = {}, extra: { wires?: Record<string, number[]>; texts?: Record<string, string>; noNcSetter?: boolean } = {}) {
    let next = 1;
    const state: State = { components: new Map(), wires: new Map(Object.entries(extra.wires ?? {})), texts: new Map(Object.entries(extra.texts ?? {})) };
    for (const [id, c] of Object.entries(init)) {
        state.components.set(id, { type: 'part', x: 0, y: 0, rotation: 0, mirror: false, otherProperty: {}, pins: [], ...c } as Comp);
    }
    const calls: Array<[string, ...unknown[]]> = [];
    const stickyDeletes = new Set<string>();
    /** Ids whose delete always answers true and never takes. */
    const stuckDeletes = new Set<string>();
    /** Wire id -> how many more getAllPrimitiveId reads still list it, deleted or not. */
    const listedLate = new Map<string, number>();
    const fail: Record<string, boolean> = {};
    /** Physical rotation is what create/modify were given; with fail.swap the getter reads 90 as 270 and back. */
    /** With fail.createSwap, create calls turn the other way (EasyEDA 3.2: create 90 is modify 270); getter and modify stay true. */
    const created = (rotation = 0) => fail.createSwap && (rotation === 90 || rotation === 270) ? (rotation + 180) % 360 : rotation;
    const readBack = (rotation: number) => fail.swap && (rotation === 90 || rotation === 270) ? (rotation + 180) % 360 : rotation;
    const turnPins = (pins: PinDef[], from: number, to: number) => {
        const turns = (((to - from) / 90) % 4 + 4) % 4;
        for (let i = 0; i < turns; i++) pins = pins.map(p => ({ ...p, dx: p.dy + 0, dy: -p.dx + 0 }));
        return pins;
    };

    const pinObj = (id: string, pin: PinDef) => {
        const c = state.components.get(id)!;
        let pending: boolean | undefined;
        const obj: Record<string, unknown> = {
            getState_PinNumber: () => pin.number,
            getState_PinName: () => pin.name,
            getState_X: () => c.x + pin.dx + 1e-13,
            getState_Y: () => c.y + pin.dy,
            getState_NoConnected: () => Boolean(pin.nc),
            toAsync: () => obj,
            done: async () => {
                if (pending !== undefined) {
                    calls.push(['pin.setNc', id, pin.number, pending]);
                    pin.nc = pending;
                }
                return obj;
            },
        };
        if (!extra.noNcSetter) obj.setState_NoConnected = (value: boolean) => { pending = value; return obj; };
        return obj;
    };
    const compObj = (id: string) => {
        const c = state.components.get(id)!;
        let pendingOther: Record<string, unknown> | undefined;
        const obj: Record<string, unknown> = {
            getState_PrimitiveId: () => id,
            getState_ComponentType: () => c.type,
            getState_Component: () => c.libName || c.deviceUuid ? { name: c.libName, uuid: c.deviceUuid } : undefined,
            getState_SubPartName: () => c.subPartName,
            getState_Designator: () => c.designator,
            getState_X: () => c.x,
            getState_Y: () => c.y,
            getState_Rotation: () => readBack(c.rotation),
            getState_Mirror: () => c.mirror,
            getState_Net: () => c.net,
            getState_Name: () => c.name,
            getState_AddIntoBom: () => c.addIntoBom,
            getState_ManufacturerId: () => c.manufacturerId,
            getState_SupplierId: () => c.supplierId,
            getState_OtherProperty: () => ({ ...c.otherProperty }),
            setState_OtherProperty: (value: Record<string, unknown>) => { pendingOther = value; return obj; },
            toAsync: () => obj,
            done: async () => { if (pendingOther) c.otherProperty = pendingOther; return obj; },
        };
        return obj;
    };
    const addSymbol = (type: string, net: string, x: number, y: number, rotation = 0, mirror = false, name = '') => {
        const id = `n${next++}`;
        state.components.set(id, { type, net, name, x, y, rotation, mirror, otherProperty: {}, pins: [{ number: '1', name: '', dx: 0, dy: 0 }] });
        return compObj(id);
    };

    const eda = {
        sch_PrimitiveComponent: {
            getAll: async () => [...state.components.keys()].map(compObj),
            getAllPrimitiveId: async () => [...state.components.keys()],
            get: async (id: string) => state.components.has(id) ? compObj(id) : undefined,
            getAllPinsByPrimitiveId: async (id: string) => state.components.get(id)?.pins.map(pin => pinObj(id, pin)),
            modify: async (id: string, property: { x?: number; y?: number; rotation?: number; mirror?: boolean; designator?: string; name?: string; addIntoBom?: boolean; manufacturerId?: string; supplierId?: string; otherProperty?: Record<string, unknown> }) => {
                calls.push(['component.modify', id, property]);
                const c = state.components.get(id);
                if (!c) return undefined;
                if (c.type !== 'part') throw new Error(NOT_A_PART);
                if (fail.dropModify) { fail.dropModify = false; return compObj(id); }
                if (fail.dropModifyAlways) return compObj(id);
                // moveAsDelta: a native modify that adds x/y instead of setting them.
                if (property.x !== undefined) c.x = fail.moveAsDelta ? c.x + property.x : property.x;
                if (property.y !== undefined) c.y = fail.moveAsDelta ? c.y + property.y : property.y;
                // rotateNoop: the state turns but the pins stay; rotateDrop: nothing changes.
                if (property.rotation !== undefined && !fail.rotateDrop) {
                    if (!fail.rotateNoop) c.pins = turnPins(c.pins, c.rotation, property.rotation);
                    c.rotation = property.rotation;
                    if (fail.rotateDrift) c.x += 1e-13;
                }
                // mirrorDrop: the first mirror write is dropped; mirrorDropAlways: every one is.
                if (property.mirror !== undefined) {
                    if (fail.mirrorDrop) fail.mirrorDrop = false;
                    else if (!fail.mirrorDropAlways) c.mirror = property.mirror;
                }
                if (property.designator !== undefined) c.designator = property.designator;
                if (property.name !== undefined) c.name = property.name;
                if (property.addIntoBom !== undefined) c.addIntoBom = property.addIntoBom;
                if (property.manufacturerId !== undefined) c.manufacturerId = property.manufacturerId;
                if (property.supplierId !== undefined) c.supplierId = property.supplierId;
                if (property.otherProperty !== undefined) {
                    // Like EasyEDA: these land in component state and never show up in otherProperty.
                    const { 'Manufacturer Part': mpn, 'Supplier Part': spn, ...rest } = property.otherProperty;
                    if (mpn !== undefined) c.manufacturerId = String(mpn);
                    if (spn !== undefined) c.supplierId = String(spn);
                    c.otherProperty = rest;
                }
                return compObj(id);
            },
            create: async (device: { uuid: string }, x: number, y: number, sub: unknown, rotation: number, mirror: boolean, bom: boolean, pcb: boolean) => {
                calls.push(['component.create', device.uuid, x, y, rotation, mirror, bom, pcb]);
                if ('libraryUuid' in device) calls.push(['component.create.library', (device as { libraryUuid?: string }).libraryUuid]);
                if (sub !== undefined) calls.push(['component.create.unit', sub]);
                const id = `p${next++}`;
                const turned = created(rotation);
                // A single-unit device ignores the sub-part name and reads none; fail.wrongUnit: a multi-unit device
                // places its default unit whatever sub-part is asked for.
                const units = MULTI_UNIT[device.uuid];
                const subPartName = sub === undefined || !units ? undefined : fail.wrongUnit ? units[0] : String(sub);
                // Like EasyEDA: a placed part's component uuid is a short page-level id, and it keeps the supplier part.
                state.components.set(id, { type: 'part', designator: 'R?', x, y, rotation: turned, mirror, addIntoBom: bom, otherProperty: {},
                    subPartName, deviceUuid: `${next}`.padStart(16, '0'), supplierId: (device as { supplierId?: string }).supplierId,
                    pins: turnPins([{ number: '1', name: '1', dx: -20, dy: 0, nc: true }, { number: '2', name: '2', dx: 20, dy: 0 }], 0, turned) });
                const obj = compObj(id);
                // fail.lateUnit: the object create returns does not read the sub-part yet; a fresh get does.
                if (fail.lateUnit) obj.getState_SubPartName = () => '';
                return obj;
            },
            createNetFlag: async (kind: string, net: string, x: number, y: number, rotation?: number, mirror?: boolean) => {
                calls.push(['createNetFlag', kind, net, x, y, rotation, mirror]);
                if (fail.flag) return undefined;
                if (fail.flagLeavesDot) state.wires.set(`dot${next++}`, [x, y, x, y]);
                return addSymbol('netflag', net, x, y, created(rotation), mirror, kind);
            },
            createNetPort: async (direction: string, net: string, x: number, y: number, rotation?: number, mirror?: boolean) => {
                calls.push(['createNetPort', direction, net, x, y, rotation, mirror]);
                return addSymbol('netport', net, x, y, created(rotation), mirror, `Netport-${direction}`);
            },
            delete: async (id: string) => {
                calls.push(['component.delete', id]);
                if (stickyDeletes.delete(id)) return true; // claims success once without deleting
                if (stuckDeletes.has(id)) return true;
                const gone = state.components.get(id);
                // EasyEDA deletes the zero-length wire under a flag or port with it.
                // With fail.keepDot it stays behind, as seen live after moving a net port off a pin.
                if (gone && (gone.type === 'netflag' || gone.type === 'netport') && !fail.keepDot) {
                    for (const [wireId, l] of state.wires) {
                        if (l.length === 4 && l[0] === gone.x && l[2] === gone.x && l[1] === gone.y && l[3] === gone.y) state.wires.delete(wireId);
                    }
                }
                return state.components.delete(id);
            },
        },
        lib_Device: {
            getByLcscIds: async (ids: string[]) => {
                calls.push(['getByLcscIds', ids]);
                return ids.filter(id => id in LCSC_DEVICES).map(id => ({ supplierId: id, libraryUuid: 'sys', uuid: LCSC_DEVICES[id] }));
            },
            get: async (uuid: string, libraryUuid?: string) => {
                calls.push(['lib_Device.get', uuid, libraryUuid]);
                if (fail.libGet) throw new Error('lookup failed');
                const supplierId = Object.keys(LCSC_DEVICES).find(id => LCSC_DEVICES[id] === uuid);
                return { uuid, libraryUuid, subPartNames: MULTI_UNIT[uuid] ?? [], property: { supplierId } };
            },
        },
        sch_PrimitiveWire: {
            modify: async (id: string, property: { net?: string }) => {
                calls.push(['wire.modify', id, property]);
                if (!state.wires.has(id)) return undefined;
                if (fail.dropNet) { fail.dropNet = false; return {}; }
                if (property.net !== undefined) (state.nets ??= {})[id] = property.net;
                return {};
            },
            get: async (id: string) => state.wires.has(id) ? { getState_Net: () => state.nets?.[id] } : undefined,
            create: async (...args: unknown[]) => {
                calls.push(['wire.create', ...args]);
                const line = args[0] as number[];
                const id = `w${next++}`;
                state.wires.set(id, line);
                return { getState_PrimitiveId: () => id };
            },
            getAll: async () => [...state.wires].map(([id, line]) => ({ getState_PrimitiveId: () => id, getState_Line: () => line })),
            getAllPrimitiveId: async () => {
                const late = [...listedLate].filter(([id, reads]) => reads > 0 && !state.wires.has(id)).map(([id]) => id);
                for (const [id, reads] of listedLate) listedLate.set(id, reads - 1);
                return [...state.wires.keys(), ...late];
            },
            delete: async (id: string) => {
                calls.push(['wire.delete', id]);
                if (stuckDeletes.has(id)) return true;
                return state.wires.delete(id);
            },
        },
        sch_PrimitiveText: {
            getAll: async () => [...state.texts].map(([id, content]) => ({ getState_PrimitiveId: () => id, getState_Content: () => content })),
            getAllPrimitiveId: async () => [...state.texts.keys()],
            delete: async (id: string) => { calls.push(['text.delete', id]); return state.texts.delete(id); },
        },
        dmt_Schematic: {
            getCurrentSchematicPageInfo: async () => {
                const sheet = [...state.components.values()].find(c => c.type === 'sheet');
                return { titleBlockData: { Width: { value: sheet?.otherProperty.Width }, Height: { value: sheet?.otherProperty.Height } } };
            },
        },
    };
    (globalThis as unknown as { eda: unknown }).eda = eda;

    const checkpoints = new Map<string, State>();
    const restores: string[] = [];
    const checkpointer = {
        save: async () => { const id = `cp${checkpoints.size + 1}`; checkpoints.set(id, clone(state)); return id; },
        restore: async (id?: string) => {
            restores.push(String(id));
            const saved = id ? checkpoints.get(id) : undefined;
            if (!saved) return false;
            const copy = clone(saved);
            state.components = copy.components; state.wires = copy.wires; state.texts = copy.texts;
            return true;
        },
    };
    const run = (ops: unknown[], dry_run = false) => editSchematic({ ops, dry_run }, { checkpointer, settleMs: 1 });
    return { state, calls, run, checkpoints, restores, stickyDeletes, stuckDeletes, listedLate, fail };
}

const resistor = (designator: string, x: number, y: number, extra: Partial<Comp> = {}): Partial<Comp> => ({
    designator, x, y, name: '={Value}', otherProperty: { Value: '10k' },
    pins: [{ number: '1', name: '1', dx: -20, dy: 0 }, { number: '2', name: '2', dx: 20, dy: 0 }], ...extra,
});
const ic = (designator: string, x: number, y: number): Partial<Comp> => ({
    designator, x, y, name: 'LMK00304',
    pins: [
        { number: '1', name: 'VDD', dx: -50, dy: 20 },
        { number: '2', name: 'GND', dx: -50, dy: 0 },
        { number: '3', name: 'GND', dx: -50, dy: -20 },
        { number: '4', name: 'REF_SEL', dx: 50, dy: 0 },
        { number: '5', name: 'NC', dx: 50, dy: -20, nc: true },
    ],
});

test('geometry helpers', () => {
    assert.deepEqual(orthogonalPath([[0, 0], [10, 20]]), [[0, 0], [10, 0], [10, 20]]);
    assert.deepEqual(orthogonalPath([[0, 0], [10, 20]], 'v-first'), [[0, 0], [0, 20], [10, 20]]);
    assert.deepEqual(orthogonalPath([[0, 0], [10, 0], [30, 0]]), [[0, 0], [30, 0]]);
    assert.deepEqual(orthogonalPath([[0, 0], [0, 0]]), [[0, 0]]);
    assert.deepEqual(rotateCw([0, 1], 90), [1, 0]);
    assert.deepEqual(rotateCw([0, -1], 90), [-1, 0]);
    assert.deepEqual(rotateCw([0, -1], 270), [1, 0]);
    assert.equal(inferFlagKind('', 'GND'), 'Ground');
    assert.equal(inferFlagKind('', 'AGND'), 'AnalogGround');
    assert.equal(inferFlagKind('Power-5V', 'X'), 'Power');
    assert.equal(inferFlagKind('', '+3V3'), 'Power');
    assert.equal(inferFlagKind('', 'MYNET'), undefined);
    assert.equal(inferPortDirection('Netport-OUT'), 'OUT');
    assert.equal(inferPortDirection('Port'), undefined);
    assert.equal(requiredMcpDocumentContext('edit-schematic', {}), 'schematic');
});

test('request schema accepts every op and rejects bad shapes', () => {
    const parsed = EditSchematicRequestSchema().parse({ ops: [
        { op: 'move', target: 'R1', x: 0, y: 0 },
        { op: 'move_by', target: 'R1', dx: 10, dy: 0 },
        { op: 'rotate', target: 'R1', rotation: 90 },
        { op: 'delete', targets: ['R1', { text: 'TODO' }] },
        { op: 'wire', from: 'U4.12', to: [10, 20] },
        { op: 'flag', pin: 'U4.1', kind: 'power', net: '+3V3', stub: 10 },
        { op: 'port', at: [0, 0], net: 'CLK' },
        { op: 'no_connect', pins: ['U4.5'] },
        { op: 'set_prop', target: 'R1', dnp: true },
        { op: 'page_size', size: 'A3' },
    ] });
    assert.equal(parsed.dry_run, false);
    assert.equal((parsed.ops[4] as { prefer?: string }).prefer, 'h-first');
    assert.equal((parsed.ops[7] as { value?: boolean }).value, true);
    const bad = (op: unknown) => assert.throws(() => EditSchematicRequestSchema().parse({ ops: [op] }));
    bad({ op: 'flag', kind: 'power', net: 'X' });
    bad({ op: 'port', pin: 'U1.1', net: 'X', stub: 10 });
    bad({ op: 'page_size', size: 'Custom' });
    bad({ op: 'set_prop', target: 'R1' });
    bad({ op: 'rotate', target: 'R1', rotation: 45 });
    bad({ op: 'wire', from: 'U4', to: [0, 0] });
    bad({ op: 'teleport', target: 'R1' });
});

test('dry run resolves pins and returns the plan without a checkpoint', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100), r1: resistor('R1', 300, 100) });
    const result = await page.run([
        { op: 'move_by', target: 'R1', dx: 0, dy: 40 },
        { op: 'wire', from: 'U4.REF_SEL', to: 'R1.1' },
    ], true);
    assert.equal(result.dry_run, true);
    assert.equal(result.applied, 0);
    assert.deepEqual(result.plan, ['0: move_by R1 by (0,40)', '1: wire U4.REF_SEL(150,100) -> R1.1(280,140)']);
    assert.equal(page.checkpoints.size, 0);
    assert.equal(page.calls.length, 0);
});

test('validation reports every bad op and applies nothing', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100), r1: resistor('R1', 300, 100) });
    await assert.rejects(page.run([
        { op: 'wire', from: 'U4.GND', to: 'R1.1' },
        { op: 'wire', from: 'U9.1', to: 'R1.1' },
        { op: 'wire', from: 'U4.5', to: 'R1.2' },
        { op: 'delete', targets: ['R1'] },
        { op: 'flag', pin: 'R1.2', kind: 'ground', net: 'GND' },
        { op: 'set_prop', target: 'R1', designator: 'U4' },
    ]), (error: Error) => {
        assert.match(error.message, /nothing applied/);
        assert.match(error.message, /op 0 \(wire\): pin U4.GND is ambiguous: matches pins 2, 3/);
        assert.match(error.message, /op 1 \(wire\): part U9 not found/);
        assert.match(error.message, /op 2 \(wire\): pin U4.5 has a no-connect marker/);
        assert.match(error.message, /op 4 \(flag\): part R1 was deleted by an earlier op/);
        assert.match(error.message, /op 5 \(set_prop\): part R1 was deleted/);
        return true;
    });
    assert.equal(page.checkpoints.size, 0);
    assert.equal(page.calls.length, 0);
});

test('move then wire uses the moved pin, one net-less segment per call', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100), r1: resistor('R1', 300, 100) });
    const result = await page.run([
        { op: 'move', target: 'R1', x: 300, y: 140 },
        { op: 'wire', from: 'U4.4', to: 'R1.1' },
    ]);
    assert.equal(result.applied, 2);
    assert.equal(result.checkpointId, 'cp1');
    const wires = page.calls.filter(c => c[0] === 'wire.create');
    assert.deepEqual(wires.map(c => c.slice(1)), [[[150, 100, 280, 100]], [[280, 100, 280, 140]]]);
    assert.equal((result.created['1'] as string[]).length, 2);
    assert.deepEqual(page.restores, []);
});

test('moving a part with wires warns that wire ends stay behind', async () => {
    const page = mockPage({ r1: resistor('R1', 300, 100) }, { wires: { w0: [280, 100, 200, 100] } });
    const result = await page.run([{ op: 'move_by', target: 'R1', dx: 0, dy: 20 }]);
    assert.match(result.warnings.join('\n'), /R1 moved; 1 wire end\(s\) stay/);
});

test('net flag move recreates it and later ops follow the new id', async () => {
    const page = mockPage({ f1: { type: 'netflag', net: 'GND', name: 'Ground', x: 10, y: 10, rotation: 0, pins: [] } });
    const result = await page.run([
        { op: 'move_by', target: 'f1', dx: 20, dy: 0 },
        { op: 'rotate', target: 'f1', rotation: 90 },
    ]);
    const flags = page.calls.filter(c => c[0] === 'createNetFlag');
    assert.deepEqual(flags[0], ['createNetFlag', 'Ground', 'GND', 30, 10, 0, false]);
    assert.deepEqual(flags[1], ['createNetFlag', 'Ground', 'GND', 30, 10, 90, false]);
    assert.ok(!page.calls.some(c => c[0] === 'component.modify'));
    assert.equal(result.deleted[0], 'f1');
    assert.equal(result.deleted[1], result.created['0']);
    assert.ok(page.state.components.has(result.created['1'] as string));
    assert.equal([...page.state.components.values()].filter(c => c.type === 'netflag').length, 1);
});

test('a moved flag keeps its read-back rotation; on a swapping build the partner is created and the old flag goes last', async () => {
    // Physically created with 90 (points left); this build reads it back as 270.
    const page = mockPage({ f1: { type: 'netflag', net: 'GND', name: 'Ground', x: 10, y: 10, rotation: 90, pins: [] } });
    page.fail.swap = true;
    const result = await page.run([{ op: 'move_by', target: 'f1', dx: 20, dy: 0 }]);
    const order = page.calls.filter(c => c[0] === 'createNetFlag' || c[0] === 'component.delete');
    assert.deepEqual(order.map(c => c[0] === 'createNetFlag' ? `create ${c[5]}` : `delete ${c[1]}`),
        ['create 270', 'delete n1', 'create 90', 'delete f1']);
    const id = result.created['0'] as string;
    assert.equal(page.state.components.get(id)!.rotation, 90, 'still points the same way');
    assert.equal(result.rotations!['0'], 270);
    assert.deepEqual(result.deleted, ['f1'], 'the rejected replacement is not reported');
    assert.equal([...page.state.components.values()].filter(c => c.type === 'netflag').length, 1);
});

test('rotate on a flag takes the read-back value; the batch reuses what it learned', async () => {
    const page = mockPage({
        f1: { type: 'netflag', net: 'GND', name: 'Ground', x: 10, y: 10, rotation: 0, pins: [] },
        p1: { type: 'netport', net: 'CLK', name: 'Netport-IN', x: 50, y: 10, rotation: 0, pins: [] },
    });
    page.fail.swap = true;
    const result = await page.run([
        { op: 'rotate', target: 'f1', rotation: 270 },
        { op: 'rotate', target: 'p1', rotation: 270 },
    ]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetFlag').map(c => c[5]), [270, 90]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetPort').map(c => c[5]), [90], 'second symbol: learned value first');
    assert.deepEqual(result.rotations, { 0: 270, 1: 270 });
});

test('without the swap a flag is recreated once and nothing extra is deleted', async () => {
    const page = mockPage({ f1: { type: 'netflag', net: 'GND', name: 'Ground', x: 10, y: 10, rotation: 90, pins: [] } });
    const result = await page.run([{ op: 'move', target: 'f1', x: 40, y: 10 }]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetFlag').map(c => c[5]), [90]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'component.delete').map(c => c[1]), ['f1']);
    assert.equal(result.rotations!['0'], 90);
});

test('a rejected flag on a pin takes its own zero-length wire, which is not reported as deleted', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100) });
    page.fail.swap = true;
    page.fail.flagLeavesDot = true;
    const result = await page.run([{ op: 'flag', pin: 'U4.3', kind: 'ground', net: 'GND', rotation: 270 }]);
    assert.deepEqual(result.deleted, []);
    assert.deepEqual(result.warnings, []);
    assert.equal([...page.state.wires.values()].filter(l => l[0] === 50 && l[1] === 80 && l[2] === 50 && l[3] === 80).length, 1, 'the accepted flag has its wire');

    // A wire that was there before and went with the rejected replacement is still reported, with the warning.
    const inPlace = mockPage({ p1: { type: 'netport', net: 'NET_A', name: 'Netport-OUT', x: 10, y: 10, rotation: 90, pins: [] } },
        { wires: { dot: [10, 10, 10, 10] } });
    inPlace.fail.swap = true;
    const renamed = await inPlace.run([{ op: 'set_net', target: 'p1', net: 'NET_B' }]);
    assert.deepEqual(renamed.deleted, ['dot', 'p1']);
    assert.match(renamed.warnings.join('\n'), /took its zero-length wire with it/);
});

test('a new flag with a default stub at 90/270 is placed first, then the stub runs to it', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100) });
    page.fail.swap = true;
    const result = await page.run([{ op: 'flag', pin: 'U4.3', kind: 'ground', net: 'GND', stub: 10, rotation: 270 }]);
    // create 270 turns ground right (reads 90): rejected; create 90 turns it left and reads 270. Pin U4.3 is (50,80).
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetFlag').map(c => c.slice(3, 6)), [[60, 80, 270], [40, 80, 90]]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'wire.create').map(c => c[1]), [[50, 80, 40, 80]]);
    const [id] = result.created['0'] as string[];
    assert.deepEqual([page.state.components.get(id)!.x, page.state.components.get(id)!.y], [40, 80]);
    assert.equal(result.rotations!['0'], 270);
    // An explicit stub_dir keeps the stub-first order.
    const fixed = mockPage({ u4: ic('U4', 100, 100) });
    fixed.fail.swap = true;
    await fixed.run([{ op: 'flag', pin: 'U4.3', kind: 'ground', net: 'GND', stub: 10, stub_dir: 'left', rotation: 270 }]);
    assert.deepEqual(fixed.calls.filter(c => c[0] === 'wire.create' || c[0] === 'createNetFlag').map(c => c[0]),
        ['wire.create', 'createNetFlag', 'createNetFlag']);
});

test('unknown flag kind must be given explicitly', async () => {
    const page = mockPage({ f1: { type: 'netflag', net: 'MYNET', name: '', pins: [] } });
    await assert.rejects(page.run([{ op: 'move_by', target: 'f1', dx: 10, dy: 0 }]), /pass flag_kind/);
    await page.run([{ op: 'move_by', target: 'f1', dx: 10, dy: 0, flag_kind: 'power' }]);
    assert.equal(page.calls.find(c => c[0] === 'createNetFlag')?.[1], 'Power');
});

test('delete parts, wires, texts by id or content; the sheet is refused', async () => {
    const page = mockPage(
        { u4: ic('U4', 100, 100), r1: resistor('R1', 0, 0), sheet: { type: 'sheet', pins: [] } },
        { wires: { w1: [0, 0, 10, 0] }, texts: { t1: 'TODO', t2: 'keep' } },
    );
    const result = await page.run([{ op: 'delete', targets: ['R1', 'w1', { text: 'TODO' }] }]);
    assert.deepEqual(result.deleted, ['r1', 'w1', 't1']);
    assert.ok(!page.state.components.has('r1') && !page.state.wires.has('w1') && !page.state.texts.has('t1'));
    assert.ok(page.state.texts.has('t2'));
    await assert.rejects(page.run([{ op: 'delete', targets: ['sheet'] }]), /drawing sheet cannot be deleted/);
    await assert.rejects(page.run([{ op: 'delete', targets: [{ text: 'nope' }] }]), /no text "nope"/);
});

test('delete takes a geometry run id "w1#1" as its whole wire and warns; an unknown base still fails', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) }, { wires: { w1: [0, 0, 10, 0], w2: [50, 0, 60, 0] } });
    const plan = await page.run([{ op: 'delete', targets: ['w1#1'] }], true);
    assert.deepEqual(plan.plan, ['0: delete wire w1']);
    assert.match(plan.warnings.join('\n'), /w1#1 is one run of wire w1; the op acts on the whole wire/);
    const result = await page.run([{ op: 'delete', targets: ['w1#1'] }]);
    assert.deepEqual(result.deleted, ['w1']);
    assert.ok(!page.state.wires.has('w1') && page.state.wires.has('w2'));
    await assert.rejects(page.run([{ op: 'delete', targets: ['zz#1'] }]), /target zz#1 not found/);
});

test('a delete that does not stick is retried, then verified', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    page.stickyDeletes.add('r1');
    await page.run([{ op: 'delete', targets: ['R1'] }]);
    assert.equal(page.calls.filter(c => c[0] === 'component.delete').length, 2);
    assert.ok(!page.state.components.has('r1'));
});

test('a deleted wire that getAllPrimitiveId still lists but get no longer finds counts as deleted at once', async () => {
    const page = mockPage({}, { wires: { w1: [0, 0, 10, 0], w2: [50, 0, 60, 0] } });
    // A stale id list, as EasyEDA 3.2 keeps after a quick run of deletes: listed by every read of this batch.
    page.listedLate.set('w1', 100);
    const result = await page.run([{ op: 'delete', targets: ['w1'] }]);
    assert.deepEqual(result.deleted, ['w1']);
    assert.equal(page.calls.filter(c => c[0] === 'wire.delete').length, 1);
    assert.equal(page.restores.length, 0);
    assert.ok(!page.state.wires.has('w1') && page.state.wires.has('w2'));
});

test('a wire delete that never shows says so and asks for a re-read', async () => {
    const page = mockPage({}, { wires: { w1: [0, 0, 10, 0] } });
    page.stuckDeletes.add('w1');
    await assert.rejects(page.run([{ op: 'delete', targets: ['w1'] }]),
        /delete did not persist for w1: still listed after 3 delete calls and another \d+ ms of re-reads\. EasyEDA may still finish the delete late, so re-read the page \(get_schematic include_geometry\) before retrying; all edits rolled back to checkpoint cp1/);
    assert.equal(page.calls.filter(c => c[0] === 'wire.delete').length, 3);
});

test('a failed delete still owns the zero-length wires its flags and ports took, so the rollback guard does not call them foreign', async () => {
    const page = mockPage({
        f1: { type: 'netflag', net: 'GND', name: 'Ground', x: 0, y: 0, pins: [{ number: '1', name: '', dx: 0, dy: 0 }] },
        p1: { type: 'netport', net: 'SIG', name: 'Netport-BI', x: 100, y: 0, pins: [{ number: '1', name: '', dx: 0, dy: 0 }] },
    }, { wires: { dot1: [0, 0, 0, 0], dot2: [100, 0, 100, 0], w9: [200, 0, 300, 0] } });
    page.stuckDeletes.add('w9');
    const scopes: Array<{ ownsNewRecords?: boolean; ids: string[] }> = [];
    await assert.rejects(
        editSchematic({ ops: [{ op: 'delete', targets: ['f1', 'p1', 'w9'] }] }, {
            settleMs: 1,
            checkpointer: {
                save: async () => 'cpD',
                restore: async () => { throw new Error('unguarded restore must not run'); },
                rollback: async (id, scope) => {
                    scopes.push({ ownsNewRecords: scope.ownsNewRecords, ids: [...(scope.ids ?? [])] });
                    return { rollback: 'restored', checkpointId: id };
                },
            },
        }),
        /op 0 \(delete: delete flag f1, port p1, wire w9\) failed: delete did not persist for w9: still listed after 3 delete calls .*; all edits rolled back to checkpoint cpD/,
    );
    assert.equal(scopes.length, 1);
    assert.equal(scopes[0].ownsNewRecords, true);
    for (const id of ['f1', 'p1', 'w9', 'dot1', 'dot2']) assert.ok(scopes[0].ids.includes(id), `${id} in the rollback scope`);
});

test('flag with stub draws a wire in the flag direction; ports need their own direction', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100) });
    const result = await page.run([
        { op: 'flag', pin: 'U4.VDD', kind: 'power', net: '+3V3', stub: 20 },
        { op: 'flag', pin: 'U4.3', kind: 'ground', net: 'GND', stub: 10, stub_dir: 'left', rotation: 90 },
        { op: 'port', pin: 'U4.REF_SEL', net: 'REF_SEL', direction: 'IN', stub: 30, stub_dir: 'right', rotation: 180 },
        { op: 'port', at: [500, 500], net: 'CLK' },
    ]);
    const wires = page.calls.filter(c => c[0] === 'wire.create').map(c => c[1]);
    assert.deepEqual(wires, [[50, 120, 50, 140], [50, 80, 40, 80], [150, 100, 180, 100]]);
    assert.ok(page.calls.every(c => c[0] !== 'wire.create' || c.length === 2), 'wires never get a net argument');
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetFlag').map(c => c.slice(1)), [
        ['Power', '+3V3', 50, 140, 0, false], ['Ground', 'GND', 40, 80, 90, false],
    ]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetPort').map(c => c.slice(1)), [
        ['IN', 'REF_SEL', 180, 100, 180, false], ['BI', 'CLK', 500, 500, 0, false],
    ]);
    assert.equal((result.created['0'] as string[]).length, 2);
    assert.equal(typeof result.created['3'], 'string');
});

test('no_connect clears a marker so a later wire to that pin validates', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100) });
    await page.run([
        { op: 'no_connect', pins: ['U4.NC'], value: false },
        { op: 'wire', from: 'U4.5', to: [200, 80] },
        { op: 'no_connect', pins: ['U4.REF_SEL'] },
    ]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'pin.setNc'), [['pin.setNc', 'u4', '5', false], ['pin.setNc', 'u4', '4', true]]);
});

test('no_connect is refused when the runtime setter is missing', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100) }, { noNcSetter: true });
    await assert.rejects(page.run([{ op: 'no_connect', pins: ['U4.4'] }]), /no-connect is unsupported/);
});

test('set_prop writes designator, Value, DNP and merges properties', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0), r2: resistor('R2', 0, 0, { name: '0R' }) });
    await page.run([
        { op: 'set_prop', target: 'R1', designator: 'R10', value: '4k7', dnp: true, props: { Note: 'x' } },
        { op: 'set_prop', target: 'R2', value: '22R' },
    ]);
    const r1 = page.state.components.get('r1')!;
    assert.equal(r1.designator, 'R10');
    assert.equal(r1.addIntoBom, false);
    assert.deepEqual(r1.otherProperty, { Value: '4k7', Note: 'x' });
    assert.equal(page.state.components.get('r2')!.name, '22R');
    await assert.rejects(page.run([{ op: 'set_prop', target: 'R2', designator: 'R10' }]), /R10 is already used/);
});

test('set_prop writes Manufacturer/Supplier Part to component state and verifies it there', async () => {
    const page = mockPage({ l1: resistor('L1', 0, 0) });
    await page.run([{ op: 'set_prop', target: 'L1', props: { 'Manufacturer Part': 'MPN-1', 'Supplier Part': 'C1234', Note: 'rf' } }]);
    const l1 = page.state.components.get('l1')!;
    assert.equal(l1.manufacturerId, 'MPN-1');
    assert.equal(l1.supplierId, 'C1234');
    assert.deepEqual(l1.otherProperty, { Value: '10k', Note: 'rf' });
    const write = page.calls.find(c => c[0] === 'component.modify')![2] as Record<string, unknown>;
    assert.equal(write.manufacturerId, 'MPN-1');
    assert.equal((write.otherProperty as Record<string, unknown>)['Manufacturer Part'], undefined);
});

test('page_size writes the sheet properties through the async setter', async () => {
    const page = mockPage({ sheet: { type: 'sheet', pins: [], otherProperty: { 'Page Size': 'A4', Width: '1170', Height: '825', Title: 'X' } } });
    const result = await page.run([{ op: 'page_size', size: 'A3' }]);
    assert.deepEqual(page.state.components.get('sheet')!.otherProperty, { 'Page Size': 'A3', Width: '1655', Height: '1170', Title: 'X' });
    assert.deepEqual(result.warnings, []);
    await page.run([{ op: 'page_size', size: 'Custom', width: 2000, height: 1400 }]);
    assert.equal(page.state.components.get('sheet')!.otherProperty.Width, '2000');
    // The page info lags (EasyEDA reports the old size for a while); the sheet itself is the truth.
    (globalThis as unknown as { eda: { dmt_Schematic: unknown } }).eda.dmt_Schematic = {
        getCurrentSchematicPageInfo: async () => ({ titleBlockData: { Width: { value: '1170' }, Height: { value: '825' } } }),
    };
    assert.deepEqual((await page.run([{ op: 'page_size', size: 'A2' }])).warnings, []);
});

test('a segment EasyEDA merges into the same wire is reported once', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0), r2: resistor('R2', 100, 100) });
    const eda = (globalThis as unknown as { eda: { sch_PrimitiveWire: { create: (...a: unknown[]) => Promise<unknown> } } }).eda;
    const create = eda.sch_PrimitiveWire.create;
    let first: unknown;
    eda.sch_PrimitiveWire.create = async (...args) => (first ??= await create(...args));
    const result = await page.run([{ op: 'wire', from: 'R1.2', to: 'R2.1' }]);
    assert.equal((result.created['0'] as string[]).length, 1);
    assert.deepEqual(result.warnings, []);
});

test('a stub merged into a wire that existed before warns', async () => {
    const page = mockPage({ u1: ic('U1', 0, 0) }, { wires: { old: [-50, 20, -50, 60] } });
    const eda = (globalThis as unknown as { eda: { sch_PrimitiveWire: { create: (...a: unknown[]) => Promise<unknown> } } }).eda;
    eda.sch_PrimitiveWire.create = async () => ({ getState_PrimitiveId: () => 'old' });
    const result = await page.run([{ op: 'label', pin: 'U1.1', net: 'SDA', stub_dir: 'left' }]);
    assert.deepEqual(result.created['0'], ['old']);
    assert.match(result.warnings.join('\n'), /op 0: stub merged into existing wire old; .*the label names that whole wire/);
});

test('rotate a part uses modify and warns when pins did not move', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    let result = await page.run([{ op: 'rotate', target: 'R1', rotation: 90 }]);
    assert.deepEqual(page.state.components.get('r1')!.pins.map(p => [p.dx, p.dy]), [[0, 20], [0, -20]]);
    assert.deepEqual(result.warnings, []);
    page.fail.rotateNoop = true;
    result = await page.run([{ op: 'rotate', target: 'R1', rotation: 180 }]);
    assert.match(result.warnings[0], /may have been a no-op/);
});

const rotationWrites = (calls: Array<[string, ...unknown[]]>) =>
    calls.filter(c => c[0] === 'component.modify' && (c[2] as { rotation?: number }).rotation !== undefined)
        .map(c => (c[2] as { rotation: number }).rotation);

test('rotate means the read-back value: a swapping build gets the partner written once', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    page.fail.swap = true;
    const result = await page.run([{ op: 'rotate', target: 'R1', rotation: 270 }]);
    assert.deepEqual(rotationWrites(page.calls), [270, 90]);
    const r1 = page.state.components.get('r1')!;
    assert.equal(r1.rotation, 90, 'physically the 90 turn');
    // A physical 90 clockwise turn: pin 1 (-20, 0) goes to (0, 20).
    assert.deepEqual(r1.pins.map(p => [p.number, p.dx, p.dy]), [['1', 0, 20], ['2', 0, -20]]);
    assert.equal(result.rotations!['0'], 270);
    assert.deepEqual(result.warnings, []);
});

test('rotate to the rotation a part already reads makes no call and leaves the pins alone', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0, { rotation: 90, pins: [{ number: '1', name: '1', dx: 0, dy: 20 }, { number: '2', name: '2', dx: 0, dy: -20 }] }) });
    page.fail.swap = true; // reads 270
    const result = await page.run([{ op: 'rotate', target: 'R1', rotation: 270 }]);
    assert.deepEqual(rotationWrites(page.calls), []);
    assert.deepEqual(page.state.components.get('r1')!.pins.map(p => [p.dx, p.dy]), [[0, 20], [0, -20]]);
    assert.equal(result.rotations!['0'], 270);
});

test('rotate without the swap writes once; a write that never shows fails and rolls back', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    await page.run([{ op: 'rotate', target: 'R1', rotation: 270 }]);
    assert.deepEqual(rotationWrites(page.calls), [270]);
    assert.deepEqual(page.state.components.get('r1')!.pins.map(p => [p.dx, p.dy]), [[0, -20], [0, 20]]);
    page.fail.rotateDrop = true;
    await assert.rejects(page.run([{ op: 'rotate', target: 'R1', rotation: 0 }]), /rotation reads 270 after writing 0, wanted 0; all edits rolled back/);
});

test('rotate with mirror reads the mirror back and writes it once more when it was dropped', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    page.fail.swap = true;
    await page.run([{ op: 'rotate', target: 'R1', rotation: 270, mirror: true }]);
    assert.equal(page.state.components.get('r1')!.mirror, true);
    assert.deepEqual(page.calls.filter(c => c[0] === 'component.modify').map(c => c[2]), [{ rotation: 270, mirror: true }, { rotation: 90 }]);

    const dropped = mockPage({ r1: resistor('R1', 0, 0) });
    dropped.fail.mirrorDrop = true;
    await dropped.run([{ op: 'rotate', target: 'R1', rotation: 90, mirror: true }]);
    assert.equal(dropped.state.components.get('r1')!.mirror, true);
    assert.deepEqual(dropped.calls.filter(c => c[0] === 'component.modify').map(c => c[2]), [{ rotation: 90, mirror: true }, { mirror: true }]);

    const stuck = mockPage({ r1: resistor('R1', 0, 0) });
    stuck.fail.mirrorDropAlways = true;
    await assert.rejects(stuck.run([{ op: 'rotate', target: 'R1', rotation: 0, mirror: true }]), /R1: mirror reads false after writing true; all edits rolled back/);
});

test('a turn that drifts the origin is written back to the clean position', async () => {
    const page = mockPage({ r1: resistor('R1', 100, 50) });
    page.fail.rotateDrift = true;
    await page.run([{ op: 'rotate', target: 'R1', rotation: 90 }]);
    assert.equal(page.state.components.get('r1')!.x, 100);
    assert.deepEqual(page.calls.filter(c => c[0] === 'component.modify').map(c => c[2]), [{ rotation: 90 }, { x: 100, y: 50 }]);
});

test('pins left off the 0.01 grid by a turn are reported', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0, { pins: [{ number: '1', name: '1', dx: -20.005, dy: 0 }, { number: '2', name: '2', dx: 20, dy: 0 }] }) });
    const result = await page.run([{ op: 'rotate', target: 'R1', rotation: 180 }]);
    assert.match(result.warnings.join('\n'), /op 0: R1 pins off the 0\.01 grid after the turn: 1\(20\.005/);
});

test('add when create turns the other way: create with the value, then one modify with the same value', async () => {
    const page = mockPage({});
    page.fail.createSwap = true;
    const result = await page.run([{ op: 'add', lcsc: 'C25744', designator: 'R2', x: 100, y: 50, rotation: 270 }]);
    assert.equal(page.calls.find(c => c[0] === 'component.create')![4], 270);
    assert.deepEqual(rotationWrites(page.calls), [270], 'modify reads back what it wrote, so the partner is never written');
    assert.equal(result.placed!['0'].rotation, 270);
    assert.equal(result.rotations!['0'], 270);
    assert.deepEqual(result.placed!['0'].pins.map(p => [p.number, p.x, p.y]), [['1', 100, 30], ['2', 100, 70]]);
});

test('when only create turns the other way, rotate writes once and a flag is created with the partner', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0), u4: ic('U4', 100, 100) });
    page.fail.createSwap = true;
    const result = await page.run([
        { op: 'rotate', target: 'R1', rotation: 90 },
        { op: 'flag', pin: 'U4.3', kind: 'ground', net: 'GND', rotation: 270 },
    ]);
    assert.deepEqual(rotationWrites(page.calls), [90]);
    assert.equal(page.state.components.get('r1')!.rotation, 90);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetFlag').map(c => c[5]), [270, 90]);
    assert.deepEqual(result.rotations, { 0: 90, 1: 270 });
});

test('a failing op restores the checkpoint by id and names the op', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100), r1: resistor('R1', 300, 100) }, { texts: { t1: 'TODO' } });
    page.fail.flag = true;
    await assert.rejects(page.run([
        { op: 'move', target: 'R1', x: 0, y: 0 },
        { op: 'delete', targets: [{ text: 'TODO' }] },
        { op: 'flag', pin: 'U4.1', kind: 'power', net: '+3V3' },
    ]), /op 2 \(flag: Power flag \+3V3 at U4.1\(50,120\) rot 0\) failed: Power flag \+3V3 was not created; all edits rolled back to checkpoint cp1/);
    assert.deepEqual(page.restores, ['cp1']);
    assert.equal(page.state.components.get('r1')!.x, 300);
    assert.ok(page.state.texts.has('t1'));
});

test('rollback failure is reported with the checkpoint id', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100) });
    page.fail.flag = true;
    page.checkpoints.clear();
    await assert.rejects(
        editSchematic({ ops: [{ op: 'flag', at: [0, 0], kind: 'ground', net: 'GND' }] }, {
            checkpointer: { save: async () => 'cpX', restore: async () => false },
        }),
        /ROLLBACK FAILED, restore checkpoint cpX manually/,
    );
});

test('guarded rollback scopes the touched ids and surfaces a refusal', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0), u4: ic('U4', 100, 100) });
    page.fail.flag = true;
    const scopes: Array<{ ownsNewRecords?: boolean; ids: string[] }> = [];
    await assert.rejects(
        editSchematic({ ops: [
            { op: 'move_by', target: 'R1', dx: 10, dy: 0 },
            { op: 'flag', at: [0, 0], kind: 'ground', net: 'GND' },
        ] }, {
            checkpointer: {
                save: async () => 'cpG',
                restore: async () => { throw new Error('unguarded restore must not run'); },
                rollback: async (id, scope) => {
                    scopes.push({ ownsNewRecords: scope.ownsNewRecords, ids: [...(scope.ids ?? [])] });
                    return { rollback: 'refused', reason: 'page changed by someone else since checkpoint', checkpointId: id, sample: ['COMPONENT:x9'] };
                },
            },
        }),
        (error: Error) => /op 1 \(flag/.test(error.message) && /ROLLBACK_REFUSED \{/.test(error.message) && /"checkpointId":"cpG"/.test(error.message),
    );
    assert.deepEqual(scopes, [{ ownsNewRecords: true, ids: ['r1'] }]);
});

test('a restored rollback whose read-back still differs says so', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    page.fail.flag = true;
    await assert.rejects(
        editSchematic({ ops: [
            { op: 'move_by', target: 'R1', dx: 10, dy: 0 },
            { op: 'flag', at: [0, 0], kind: 'ground', net: 'GND' },
        ] }, {
            checkpointer: {
                save: async () => 'cpV',
                restore: async () => { throw new Error('unguarded restore must not run'); },
                rollback: async id => ({ rollback: 'restored', checkpointId: id,
                    restore_check_error: 'the read-back still differs from the checkpoint in 1 record(s)' }),
            },
        }),
        /all edits rolled back to checkpoint cpV; restore_check_error: the read-back still differs from the checkpoint in 1 record\(s\)$/,
    );
});

test('aborted batches stop without restoring', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    const controller = new AbortController();
    let restored = false;
    await assert.rejects(editSchematic({ ops: [{ op: 'move_by', target: 'R1', dx: 1, dy: 0 }] }, {
        checkpointer: { save: async () => 'cp', restore: async () => { restored = true; return true; } },
        signal: controller.signal,
        guard: async () => { controller.abort(new Error('cancelled')); },
    }), /cancelled/);
    assert.equal(restored, false);
    assert.equal(page.state.components.get('r1')!.x, 0);
});

test('wire via points and v-first corners', async () => {
    const page = mockPage({ u4: ic('U4', 100, 100), r1: resistor('R1', 300, 200) });
    await page.run([
        { op: 'wire', from: 'U4.4', to: 'R1.1', prefer: 'v-first' },
        { op: 'wire', from: [0, 500], to: [100, 600], via: [[50, 500], [50, 600]] },
        { op: 'wire', from: [0, 500], to: [40, 530], via: [[20, 510]] },
    ]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'wire.create').map(c => c[1]), [
        [150, 100, 150, 200], [150, 200, 280, 200],
        [0, 500, 50, 500], [50, 500, 50, 600], [50, 600, 100, 600],
        [0, 500, 20, 500], [20, 500, 20, 510], [20, 510, 40, 510], [40, 510, 40, 530],
    ]);
});

test('a wire whose corner lands on another pin takes the other corner, or is refused', async () => {
    const vertical = (designator: string, x: number, y: number): Partial<Comp> => ({
        designator, x, y, pins: [{ number: '1', name: '1', dx: 0, dy: -20 }, { number: '2', name: '2', dx: 0, dy: 20 }],
    });
    // A tight layout: both corner orders short something (R3.2, or R2.1 along R2's own axis).
    const tight = mockPage({ r2: vertical('R2', 400, 300), r3: vertical('R3', 600, 300) });
    await assert.rejects(tight.run([{ op: 'wire', from: 'R2.2', to: 'R3.1' }]), /run over pin R3\.2\(600,320\)/);
    const page = mockPage({ r2: resistor('R2', 400, 320), r3: vertical('R3', 600, 300) });
    // h-first from R2.2 (420,320) to R3.1 (600,280) would turn at (600,320): R3.2.
    const result = await page.run([{ op: 'wire', from: 'R2.2', to: 'R3.1' }]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'wire.create').map(c => c[1]), [[420, 320, 420, 280], [420, 280, 600, 280]]);
    assert.match(result.warnings.join('\n'), /routed v-first: the h-first path ran over R3\.2\(600,320\)/);
    // Both corners blocked, and a straight run over a pin: refused, nothing drawn.
    const blocked = mockPage({ x: { designator: 'X1', x: 50, y: 50, pins: [{ number: '1', name: 'A', dx: 50, dy: -50 }, { number: '2', name: 'B', dx: -50, dy: 50 }] }, r1: resistor('R1', 300, 0) });
    await assert.rejects(blocked.run([{ op: 'wire', from: [0, 0], to: [100, 100] }]), /wire would run over pin X1\.1\(100,0\) and short it; add via points/);
    await assert.rejects(blocked.run([{ op: 'wire', from: [200, 0], to: [400, 0] }]), /run over pin R1\.1\(280,0\), R1\.2\(320,0\)/);
    assert.equal(blocked.calls.filter(c => c[0] === 'wire.create').length, 0);
});

test('multi-part units: pins across units, ambiguous moves, set_prop and delete on all units', async () => {
    const unit = (designator: string, x: number, pins: PinDef[]): Partial<Comp> => ({ designator, x, y: 0, name: 'LM358', pins });
    const page = mockPage({
        a: unit('U1.1', 0, [{ number: '1', name: 'OUTA', dx: 30, dy: 0 }, { number: '2', name: 'INA-', dx: -30, dy: 10 }]),
        b: unit('U1.2', 200, [{ number: '7', name: 'OUTB', dx: 30, dy: 0 }, { number: '6', name: 'INB-', dx: -30, dy: 10 }]),
    });
    const plan = await page.run([{ op: 'wire', from: 'U1.OUTA', to: 'U1.7' }], true);
    assert.deepEqual(plan.plan, ['0: wire U1.OUTA(30,0) -> U1.7(230,0)']);
    await assert.rejects(page.run([{ op: 'move', target: 'U1', x: 0, y: 0 }]), /U1 matches 2 units \(a, b\); use a primitive id/);
    await page.run([{ op: 'move', target: 'U1.2', x: 200, y: 50 }]);
    assert.equal(page.state.components.get('b')!.y, 50);
    await page.run([{ op: 'set_prop', target: 'U1', designator: 'U7' }]);
    assert.deepEqual([...page.state.components.values()].map(c => c.designator), ['U7', 'U7']);
    const result = await page.run([{ op: 'delete', targets: ['U7'] }]);
    assert.deepEqual(result.deleted, ['a', 'b']);
});

test('net port move reads its direction from the name', async () => {
    const page = mockPage({ p1: { type: 'netport', net: 'CLK', name: 'Netport-OUT', x: 10, y: 10, rotation: 180, mirror: true, pins: [] } });
    const result = await page.run([{ op: 'move', target: 'p1', x: 50, y: 60 }]);
    assert.deepEqual(page.calls.find(c => c[0] === 'createNetPort'), ['createNetPort', 'OUT', 'CLK', 50, 60, 180, true]);
    assert.deepEqual(result.deleted, ['p1']);
});

test('set_net recreates a port or flag in place with the new net; names a wire with a verified write', async () => {
    const page = mockPage({
        p1: { type: 'netport', net: 'NET_A', name: 'Netport-OUT', x: 10, y: 10, rotation: 180, mirror: true, pins: [] },
        f1: { type: 'netflag', net: 'GND', name: 'Ground', x: 40, y: 0, rotation: 0, pins: [] },
    }, { wires: { w1: [0, 0, 10, 0], dot: [10, 10, 10, 10] } });
    const plan = await page.run([{ op: 'set_net', target: 'p1', net: 'NET_B' }], true);
    assert.deepEqual(plan.plan, ['0: set_net port p1 NET_A to NET_B (recreate OUT)']);
    const result = await page.run([{ op: 'set_net', target: 'p1', net: 'NET_B' }, { op: 'set_net', target: 'f1', net: 'AGND', flag_kind: 'analog_ground' }]);
    assert.deepEqual(page.calls.find(c => c[0] === 'createNetPort'), ['createNetPort', 'OUT', 'NET_B', 10, 10, 180, true]);
    assert.deepEqual(page.calls.find(c => c[0] === 'createNetFlag')?.slice(1, 5), ['AnalogGround', 'AGND', 40, 0]);
    // The port sat on a zero-length wire, which goes with it: the bare replacement gets the not-connected warning.
    assert.deepEqual(result.deleted, ['p1', 'dot', 'f1']);
    assert.match(result.warnings.join('\n'), /op 0: deleting the old port took its zero-length wire with it/);
    const port = page.state.components.get(result.created['0'] as string)!;
    assert.deepEqual([port.net, port.x, port.y, port.rotation, port.mirror], ['NET_B', 10, 10, 180, true]);
    assert.equal(result.rotations!['0'], 180);

    page.fail.dropNet = true;
    const named = await page.run([{ op: 'set_net', target: 'w1#1', net: 'NET_C' }]);
    assert.equal(page.state.nets?.w1, 'NET_C');
    assert.equal(page.calls.filter(c => c[0] === 'wire.modify').length, 2, 'a dropped net write is retried once');
    assert.match(named.warnings.join('\n'), /w1#1 is one run of wire w1/);

    // Same net: no call, unless a hint asks for another kind of symbol.
    const flagId = result.created['1'] as string;
    const calls = page.calls.length;
    const same = await page.run([{ op: 'set_net', target: flagId, net: 'AGND' }]);
    assert.match(same.warnings.join('\n'), /already on AGND; nothing to do/);
    assert.equal(page.calls.slice(calls).filter(c => c[0] === 'createNetFlag').length, 0);
    await page.run([{ op: 'set_net', target: flagId, net: 'AGND', flag_kind: 'protect_ground' }]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetFlag').at(-1)?.slice(1, 3), ['ProtectGround', 'AGND']);

    await assert.rejects(page.run([{ op: 'set_net', target: 'zz', net: 'NET_C' }]), /target zz not found/);
    const parts = mockPage({ r1: resistor('R1', 0, 0) });
    await assert.rejects(parts.run([{ op: 'set_net', target: 'R1', net: 'NET_C' }]), /set_net does not support/);
    assert.equal(parts.checkpoints.size, 0, 'nothing applied');
});

test('move is absolute: the plan names the target point, and a modify acting as an offset fails and rolls back', async () => {
    const page = mockPage({ r1: resistor('R1', 40, 10) });
    const plan = await page.run([{ op: 'move', target: 'R1', x: 100, y: 50 }], true);
    assert.deepEqual(plan.plan, ['0: move R1 to (100,50), a shift of (60,40)']);
    page.fail.moveAsDelta = true;
    await assert.rejects(page.run([{ op: 'move', target: 'R1', x: 100, y: 50 }]), /moving R1: .*did not persist; all edits rolled back/);
    assert.equal(page.restores.length, 1);
    assert.deepEqual([page.state.components.get('r1')!.x, page.state.components.get('r1')!.y], [40, 10]);
});

test('a designator freed by a delete can be reused later in the batch', async () => {
    const page = mockPage({ r5: resistor('R5', 0, 0), r7: resistor('R7', 100, 0) });
    await page.run([{ op: 'delete', targets: ['R5'] }, { op: 'set_prop', target: 'R7', designator: 'R5' }]);
    assert.equal(page.state.components.get('r7')!.designator, 'R5');
});

test('a dropped modify is retried once, a second drop fails and rolls back', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0, { addIntoBom: true }) });
    page.fail.dropModify = true;
    await page.run([{ op: 'move', target: 'R1', x: 40, y: 0 }]);
    assert.equal(page.state.components.get('r1')!.x, 40);
    assert.equal(page.calls.filter(c => c[0] === 'component.modify').length, 2);
    page.fail.dropModifyAlways = true;
    await assert.rejects(page.run([{ op: 'set_prop', target: 'R1', dnp: true }]), /addIntoBom did not persist; all edits rolled back/);
});

test('wires deleted earlier in the batch do not trigger the moved-part warning', async () => {
    const page = mockPage({ r1: resistor('R1', 300, 100) }, { wires: { w0: [280, 100, 200, 100] } });
    const result = await page.run([{ op: 'delete', targets: ['w0'] }, { op: 'move_by', target: 'R1', dx: 0, dy: 20 }]);
    assert.deepEqual(result.warnings, []);
});

test('label draws a stub from the pin and names it, retrying a dropped name once', async () => {
    const page = mockPage({ u1: ic('U1', 0, 0) });
    page.fail.dropNet = true;
    const result = await page.run([{ op: 'label', pin: 'U1.REF_SEL', net: 'CLK_REF_SEL', stub_dir: 'right' }]);
    const [id] = result.created['0'] as string[];
    assert.deepEqual(page.state.wires.get(id), [50, 0, 70, 0]);
    assert.equal(page.state.nets![id], 'CLK_REF_SEL');
    assert.equal(page.calls.filter(c => c[0] === 'wire.modify').length, 2);
    await assert.rejects(page.run([{ op: 'label', pin: 'U1.5', net: 'X', stub_dir: 'right' }]), /no-connect marker/);
});

test('add places an LCSC part, sets its designator, clears stray no-connects and lists its pins', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    const plan = await page.run([{ op: 'add', lcsc: 'C25744', designator: 'R2', x: 100, y: 50 }], true);
    assert.match(plan.plan![0], /add R2 C25744 at \(100,50\) rot 0/);
    const result = await page.run([{ op: 'add', lcsc: 'C25744', designator: 'R2', x: 100, y: 50, rotation: 90, dnp: true }]);
    const id = result.created['0'] as string;
    const part = page.state.components.get(id)!;
    assert.equal(part.designator, 'R2');
    assert.equal(part.addIntoBom, false);
    assert.equal(part.pins[0].nc, false);
    assert.deepEqual(page.calls.find(c => c[0] === 'component.create'), ['component.create', 'd'.repeat(32), 100, 50, 90, false, false, true]);
    // Pin 1 at (-20, 0) turned 90 clockwise in Y-up coordinates lands at (0, 20).
    assert.deepEqual(result.placed!['0'].pins.map(p => [p.number, p.x, p.y]), [['1', 100, 70], ['2', 100, 30]]);
    assert.equal(result.placed!['0'].rotation, 90);
    assert.equal(page.calls.filter(c => c[0] === 'component.modify' && 'rotation' in (c[2] as object)).length, 0, 'no swap: create alone');
    await assert.rejects(page.run([{ op: 'add', lcsc: 'C25744', designator: 'R1', x: 0, y: 0 }]), /R1 is already used/);
    await assert.rejects(page.run([{ op: 'add', lcsc: 'C1', designator: 'R9', x: 0, y: 0 }]), /LCSC C1 not found/);
});

test('add with library_uuid lcsc uses the system library uuid; an unresolved alias applies nothing', async () => {
    const page = mockPage({ r1: resistor('R1', 0, 0) });
    const eda = (globalThis as unknown as { eda: Record<string, unknown> }).eda;
    let system: string | undefined = 'a1b2'.repeat(8);
    eda.lib_LibrariesList = { getSystemLibraryUuid: async () => system };
    const device = { library_uuid: 'lcsc', uuid: 'd'.repeat(32) };
    await page.run([{ op: 'add', device, designator: 'R2', x: 100, y: 50 }]);
    assert.deepEqual(page.calls.find(c => c[0] === 'component.create.library'), ['component.create.library', 'a1b2'.repeat(8)]);
    await page.run([{ op: 'add', device: { library_uuid: 'f'.repeat(32), uuid: 'd'.repeat(32) }, designator: 'R3', x: 200, y: 50 }]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'component.create.library').at(-1), ['component.create.library', 'f'.repeat(32)]);

    system = undefined;
    const before = page.calls.length;
    await assert.rejects(page.run([{ op: 'add', device, designator: 'R4', x: 300, y: 50 }]), /could not be resolved to the system library; use lcsc: "Cxxxx"/);
    assert.equal(page.calls.slice(before).filter(c => c[0] === 'component.create').length, 0);
    assert.equal(page.checkpoints.size, 2, 'refused at validation: no checkpoint');
});

test('no_connect takes one pin like flag and port do', async () => {
    const page = mockPage({ u1: ic('U1', 0, 0) });
    await page.run([{ op: 'no_connect', pin: 'U1.4' }]);
    assert.equal(page.state.components.get('u1')!.pins[3].nc, true);
});

test('schema: label needs stub_dir, add needs one device source, no_connect one of pin/pins', () => {
    const parse = (op: unknown) => EditSchematicRequestSchema().safeParse({ ops: [op] }).success;
    assert.equal(parse({ op: 'label', pin: 'U1.4', net: 'A', stub_dir: 'left' }), true);
    assert.equal(parse({ op: 'label', pin: 'U1.4', net: 'A' }), false);
    assert.equal(parse({ op: 'label', pin: 'U1.4', net: 'A\nB', stub_dir: 'left' }), false);
    assert.equal(parse({ op: 'add', lcsc: 'C25744', designator: 'R1', x: 0, y: 0 }), true);
    assert.equal(parse({ op: 'add', designator: 'R1', x: 0, y: 0 }), false);
    assert.equal(parse({ op: 'add', device: { library_uuid: 'l', uuid: '2c9ec4b1854b512a' }, designator: 'R1', x: 0, y: 0 }), false);
    assert.equal(parse({ op: 'no_connect', pin: 'U1.4', pins: ['U1.3'] }), false);
    assert.equal(parse({ op: 'no_connect' }), false);
});

test('the zero-length wire under a flag on a pin is kept; a flag with no wire warns; left label stubs fit their text', async () => {
    const page = mockPage({ u1: ic('U1', 0, 0) }, { wires: { keep: [5, 5, 5, 5] } });
    page.fail.flagLeavesDot = true;
    const kept = await page.run([{ op: 'flag', pin: 'U1.2', kind: 'ground', net: 'GND' }]);
    // EasyEDA connects a flag on a pin only through that wire.
    assert.equal([...page.state.wires.keys()].filter(id => id.startsWith('dot')).length, 1);
    assert.ok(page.state.wires.has('keep'));
    assert.deepEqual(kept.warnings, []);
    const stubbed = await page.run([{ op: 'flag', pin: 'U1.3', kind: 'ground', net: 'GND', stub: 10, stub_dir: 'left' }]);
    assert.deepEqual(stubbed.warnings, []);
    page.fail.flagLeavesDot = false;
    const bare = await page.run([{ op: 'port', pin: 'U1.4', net: 'SDA', direction: 'BI' }]);
    assert.match(bare.warnings.join('\n'), /no wire under the BI port SDA/);
    assert.equal(page.restores.length, 0);
    const result = await page.run([{ op: 'label', pin: 'U1.1', net: 'SENSOR_SDA', stub_dir: 'left' }]);
    const [id] = result.created['0'] as string[];
    assert.deepEqual(page.state.wires.get(id), [-50, 20, -155, 20]);
});

test('rotating a flag in place: the zero-length wire deleted with the old flag is ours, and a bare replacement warns', async () => {
    const page = mockPage({ u1: ic('U1', 0, 0), g: { type: 'netflag', net: 'GND', name: 'Ground', x: -50, y: 0, rotation: 0,
        mirror: false, otherProperty: {}, pins: [{ number: '1', name: '', dx: 0, dy: 0 }] } }, { wires: { dot: [-50, 0, -50, 0] } });
    const result = await page.run([{ op: 'rotate', target: 'g', rotation: 90 }]);
    assert.ok(result.deleted.includes('dot'));
    assert.match(result.warnings.join('\n'), /took its zero-length wire with it, and no wire is under the replacement at \(-50,0\)/);
    assert.equal(page.state.wires.has('dot'), false);
});

test('set_net reads a port direction from its library symbol when its name is the net', async () => {
    const page = mockPage({ p1: { type: 'netport', net: 'SIG_X', name: 'SIG_X', libName: 'Netport-OUT', x: 10, y: 10, rotation: 0, pins: [] } });
    await page.run([{ op: 'set_net', target: 'p1', net: 'SIG_Y' }]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'createNetPort').map(c => c.slice(1, 3)), [['OUT', 'SIG_Y']]);
});

test('a flag moved off its wire end warns that it connects to nothing; one moved onto a wire end does not', async () => {
    const page = mockPage({ f1: { type: 'netflag', net: '+3V3', name: '+3V3', libName: 'Power-5V', x: 10, y: 10, rotation: 0, pins: [] } },
        { wires: { w1: [0, 10, 10, 10], w2: [40, 30, 40, 50] } });
    let result = await page.run([{ op: 'move_by', target: 'f1', dx: 0, dy: -20 }]);
    assert.match(result.warnings.join('\n'), /op 0: the flag \+3V3 now sits at \(10,-10\) on no wire end or pin/);
    result = await page.run([{ op: 'move', target: result.created!['0'] as string, x: 40, y: 30 }]);
    assert.deepEqual(result.warnings, []);
});

test('pins that share a number are refused with their positions; unique names on that part still resolve', async () => {
    const page = mockPage({ j1: { designator: 'J1', x: 0, y: 0, name: 'CONN', pins: [
        { number: '5', name: 'SHIELD', dx: -30, dy: 0 },
        { number: '5', name: 'SHIELD', dx: 30, dy: 0 },
        { number: '1', name: 'SIG', dx: 0, dy: 20 },
    ] }, r1: resistor('R1', 100, 100) });
    await assert.rejects(page.run([{ op: 'wire', from: 'J1.5', to: 'R1.1' }]), (error: Error) => {
        assert.match(error.message, /pin J1\.5: 2 pins share number 5 \(at \(-30,0\), \(30,0\)\)/);
        assert.match(error.message, /\[x, y\] for a wire end, at: \[x, y\] for a flag or port/);
        return true;
    });
    // The same name on both is the shared-number case too, not a name ambiguity.
    await assert.rejects(page.run([{ op: 'wire', from: 'J1.SHIELD', to: 'R1.1' }]), /2 pins share number 5/);
    const result = await page.run([{ op: 'wire', from: 'J1.SIG', to: 'R1.1' }, { op: 'wire', from: [30, 0], to: 'R1.2' }]);
    assert.equal(result.applied, 2);
});

test('a port moved off a pin whose zero-length wire stays behind warns with that wire; it is never deleted', async () => {
    const port = { type: 'netport', net: 'SIG_A', name: 'Netport-BI', x: -50, y: 0, rotation: 0, mirror: false, otherProperty: {},
        pins: [{ number: '1', name: '', dx: 0, dy: 0 }] };
    const kept = mockPage({ u1: ic('U1', 0, 0), p1: port }, { wires: { dot: [-50, 0, -50, 0], w1: [-80, 0, -80, 20] } });
    kept.fail.keepDot = true;
    const result = await kept.run([{ op: 'move_by', target: 'p1', dx: -30, dy: 0 }]);
    assert.match(result.warnings.join('\n'), /op 0: zero-length wire dot left at the old position \(-50,0\); it may still carry net SIG_A/);
    assert.ok(kept.state.wires.has('dot'));
    assert.equal(result.deleted.includes('dot'), false);
    assert.equal(kept.calls.some(c => c[0] === 'wire.delete'), false);

    // The usual case: the delete takes the wire, so there is nothing left to warn about.
    const taken = mockPage({ u1: ic('U1', 0, 0), p1: port }, { wires: { dot: [-50, 0, -50, 0], w1: [-80, 0, -80, 20] } });
    const clean = await taken.run([{ op: 'move_by', target: 'p1', dx: -30, dy: 0 }]);
    assert.doesNotMatch(clean.warnings.join('\n'), /left at the old position/);

    // Turning in place leaves the wire under the replacement: no warning.
    const turned = mockPage({ u1: ic('U1', 0, 0), p1: port }, { wires: { dot: [-50, 0, -50, 0] } });
    turned.fail.keepDot = true;
    const inPlace = await turned.run([{ op: 'rotate', target: 'p1', rotation: 180 }]);
    assert.doesNotMatch(inPlace.warnings.join('\n'), /left at the old position/);

    // Another symbol still on the old point keeps the wire in use.
    const shared = mockPage({ u1: ic('U1', 0, 0), p1: port, f1: { type: 'netflag', net: 'SIG_A', name: 'Power', x: -50, y: 0,
        rotation: 0, mirror: false, otherProperty: {}, pins: [] } }, { wires: { dot: [-50, 0, -50, 0], w1: [-80, 0, -80, 20] } });
    shared.fail.keepDot = true;
    const covered = await shared.run([{ op: 'move_by', target: 'p1', dx: -30, dy: 0 }]);
    assert.doesNotMatch(covered.warnings.join('\n'), /left at the old position/);
});

test('add places the units of a multi-unit device under one designator, each unit once', async () => {
    const page = mockPage();
    const result = await page.run([
        { op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 },
        { op: 'add', lcsc: 'C99001', designator: 'Q9', unit: 'DUAL.2', x: 100, y: 0 },
    ]);
    assert.deepEqual(page.calls.filter(c => c[0] === 'component.create.unit').map(c => c[1]), ['DUAL.1', 'DUAL.2']);
    assert.equal(result.placed!['0'].unit, 'DUAL.1');
    assert.equal(result.placed!['1'].unit, 'DUAL.2');
    assert.deepEqual([...page.state.components.values()].map(c => [c.designator, c.subPartName]), [['Q9', 'DUAL.1'], ['Q9', 'DUAL.2']]);

    const refused = async (ops: unknown[], pattern: RegExp) => {
        const other = mockPage({ r1: resistor('R1', 300, 0) });
        await assert.rejects(other.run(ops), pattern);
        assert.equal(other.calls.some(c => c[0] === 'component.create'), false, 'nothing applied');
    };
    // The same unit twice, a different device under the designator, a unit the device lacks, or no unit at all.
    await refused([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 },
        { op: 'add', lcsc: 'C99001', designator: 'Q9', unit: 'DUAL.1', x: 100, y: 0 }], /designator Q9 is already used \(unit DUAL\.1 is already placed\)/);
    await refused([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 },
        { op: 'add', lcsc: 'C99002', designator: 'Q9', unit: '.2', x: 100, y: 0 }], /Q9 is another device/);
    await refused([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.3', x: 0, y: 0 }], /device has no unit \.3 \(units: DUAL\.1, DUAL\.2\)/);
    await refused([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: 'DUAL.3', x: 0, y: 0 }], /device has no unit DUAL\.3/);
    // A single-unit device takes no unit, by index or by name.
    await refused([{ op: 'add', lcsc: 'C25744', designator: 'Q9', unit: '.2', x: 0, y: 0 }], /lists no units for this device/);
    await refused([{ op: 'add', lcsc: 'C25744', designator: 'Q9', unit: 'A', x: 0, y: 0 },
        { op: 'add', lcsc: 'C25744', designator: 'Q9', unit: 'B', x: 100, y: 0 }], /lists no units for this device; drop unit A/);
    await refused([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 },
        { op: 'add', lcsc: 'C99001', designator: 'Q9', x: 100, y: 0 }], /designator Q9 is already used$/m);
    await refused([{ op: 'add', lcsc: 'C99001', designator: 'R1', unit: '.1', x: 0, y: 0 }], /R1 is not a known unit of a multi-unit device/);

    // Units over several batches: a placed unit is known by its supplier part, not by its short component uuid.
    const batches = mockPage();
    await batches.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 }]);
    assert.notEqual([...batches.state.components.values()][0].deviceUuid, 'e'.repeat(32));
    await batches.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.2', x: 100, y: 0 }]);
    assert.deepEqual([...batches.state.components.values()].map(c => [c.designator, c.subPartName]), [['Q9', 'DUAL.1'], ['Q9', 'DUAL.2']]);
    await assert.rejects(batches.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 200, y: 0 }]), /unit DUAL\.1 is already placed/);
    await assert.rejects(batches.run([{ op: 'add', lcsc: 'C99002', designator: 'Q9', unit: '.1', x: 200, y: 0 }]), /Q9 is another device/);
    // A library device given by uuid is known by the supplier part of its library entry.
    const byDevice = mockPage();
    await byDevice.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 }]);
    await byDevice.run([{ op: 'add', device: { library_uuid: 'sys', uuid: 'e'.repeat(32) }, designator: 'Q9', unit: '.2', x: 100, y: 0 }]);
    assert.deepEqual([...byDevice.state.components.values()].map(c => c.subPartName), ['DUAL.1', 'DUAL.2']);
    await assert.rejects(byDevice.run([{ op: 'add', device: { library_uuid: 'sys', uuid: 'f'.repeat(32) }, designator: 'Q9', unit: '.2', x: 200, y: 0 }]),
        /Q9 is another device/);

    // A placed unit without a supplier part is matched by a stored part reference, and refused without one.
    const short = '0123456789abcdef';
    const byRef = mockPage({ q1: { designator: 'Q9', x: 0, y: 0, subPartName: 'DUAL.1', deviceUuid: short, pins: [],
        otherProperty: { 'EasyEDA Copilot Part Ref': JSON.stringify({ uuid: 'e'.repeat(32), libraryUuid: 'sys' }) } } });
    await byRef.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.2', x: 100, y: 0 }]);
    assert.deepEqual(byRef.calls.filter(c => c[0] === 'component.create.unit').map(c => c[1]), ['DUAL.2']);
    const unknown = mockPage({ q1: { designator: 'Q9', x: 0, y: 0, subPartName: 'DUAL.1', deviceUuid: short, pins: [] } });
    await assert.rejects(unknown.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.2', x: 100, y: 0 }]),
        /the placed Q9 has no supplier part or part reference/);

    // A create that places another unit than asked fails and rolls back.
    const wrong = mockPage();
    wrong.fail.wrongUnit = true;
    await assert.rejects(wrong.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.2', x: 0, y: 0 }]), /create placed unit DUAL\.1, wanted DUAL\.2/);
    assert.equal(wrong.state.components.size, 0);

    // The object create returns may not read the unit yet: the part is read again.
    const late = mockPage();
    late.fail.lateUnit = true;
    const lateResult = await late.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.2', x: 0, y: 0 }]);
    assert.equal(lateResult.placed!['0'].unit, 'DUAL.2');

    // With the library entry unreadable, ".N" cannot be resolved; a full name is placed and must read back.
    const blind = mockPage();
    blind.fail.libGet = true;
    await assert.rejects(blind.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: '.1', x: 0, y: 0 }]), /could not be read, so \.1 cannot be resolved/);
    assert.equal((await blind.run([{ op: 'add', lcsc: 'C99001', designator: 'Q9', unit: 'DUAL.1', x: 0, y: 0 }])).placed!['0'].unit, 'DUAL.1');
    const single = mockPage();
    single.fail.libGet = true;
    await assert.rejects(single.run([{ op: 'add', lcsc: 'C25744', designator: 'Q9', unit: 'A', x: 0, y: 0 },
        { op: 'add', lcsc: 'C25744', designator: 'Q9', unit: 'B', x: 100, y: 0 }]), /Q9: create placed a part that reads no unit, wanted A/);
    assert.equal(single.state.components.size, 0);
});
