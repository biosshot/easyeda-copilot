import test from 'node:test';
import assert from 'node:assert/strict';

const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
    ESCH_PrimitiveType: { COMPONENT: 'Component' },
    ESCH_PrimitiveComponentType: { COMPONENT: 'part', DRAWING: 'sheet', NET_FLAG: 'netflag', NET_PORT: 'netport' },
    EDMT_EditorDocumentType: { SCHEMATIC_PAGE: 1, PCB: 3 },
    ESYS_NetlistType: { ALLEGRO: 'Allegro', EASYEDA_PRO: 'EasyEDA' },
    ESYS_ToastMessageType: { INFO: 'info', ERROR: 'error' },
    ESYS_LogType: { INFO: 'info', WARNING: 'warn', FATAL_ERROR: 'fatal' },
});
globals.eda = { sys_Environment: { getEditorCurrentVersion: () => '3.2.206' } };

type Pin = { number: string; name: string; x: number; y: number; nc?: boolean };
type Comp = {
    id: string; type: string; designator?: string; name?: string; device?: string; net?: string;
    x: number; y: number; rotation?: number; mirror?: boolean; other?: Record<string, unknown>; pins?: Pin[];
};

const component = (c: Comp) => ({
    getState_PrimitiveType: () => 'Component',
    getState_PrimitiveId: () => c.id,
    getState_ComponentType: () => c.type,
    getState_Designator: () => c.designator,
    getState_SubPartName: () => undefined,
    getState_Name: () => c.name,
    getState_Component: () => (c.device ? { libraryUuid: 'lib', uuid: 'u', name: c.device } : undefined),
    getState_ManufacturerId: () => undefined,
    getState_SupplierId: () => undefined,
    getState_OtherProperty: () => c.other ?? {},
    getState_Net: () => c.net,
    getState_X: () => c.x,
    getState_Y: () => c.y,
    getState_Rotation: () => c.rotation ?? 0,
    getState_Mirror: () => c.mirror ?? false,
    getState_Footprint: () => undefined,
});
const pin = (p: Pin) => ({
    getState_PinNumber: () => p.number,
    getState_PinName: () => p.name,
    getState_X: () => p.x,
    getState_Y: () => p.y,
    getState_NoConnected: () => p.nc === true,
});
const wire = (id: string, net: string, line: unknown) => ({
    getState_PrimitiveId: () => id, getState_Net: () => net, getState_Line: () => line,
});
const attribute = (a: { id: string; parent: string; key: string; value: string; x: number | null; y: number | null; visible?: boolean; align?: number | null; size?: number | null }) => ({
    getState_PrimitiveId: () => a.id,
    getState_ParentPrimitiveId: () => a.parent,
    getState_Key: () => a.key,
    getState_Value: () => a.value,
    getState_KeyVisible: () => false,
    getState_ValueVisible: () => a.visible ?? true,
    getState_X: () => a.x,
    getState_Y: () => a.y,
    getState_Rotation: () => 0,
    getState_FontSize: () => a.size ?? null,
    getState_AlignMode: () => a.align ?? null,
});

// Two parts, a power and a ground flag, an A4 sheet, three connected wires and a dangling one.
const COMPONENTS: Comp[] = [
    { id: 'sheet1', type: 'sheet', x: 0, y: 0, other: { Width: 1170, Height: 825, 'Page Size': 'A4' } },
    {
        id: 'r1', type: 'part', designator: 'R1', name: '={Value}', device: 'RES-0603', x: 100, y: 100,
        other: { Value: '10k' },
        pins: [{ number: '1', name: '', x: 80, y: 100 }, { number: '2', name: '', x: 120, y: 100 }],
    },
    {
        id: 'c1', type: 'part', designator: 'C1', name: '100n', x: 200, y: 80, rotation: 90,
        pins: [{ number: '1', name: '', x: 200, y: 100 }, { number: '2', name: '', x: 200, y: 59.99999999 }],
    },
    { id: 'u1', type: 'part', designator: 'U1', name: 'TEST', x: 400, y: 100, pins: [
        { number: '1', name: 'IN', x: 380, y: 110 }, { number: '2', name: 'EN', x: 380, y: 90, nc: true },
        { number: '3', name: 'OUT', x: 420, y: 110 },
    ] },
    { id: 'vcc', type: 'netflag', name: 'Power', net: 'VCC', x: 80, y: 140, pins: [{ number: '1', name: '', x: 80, y: 140 }] },
    { id: 'gnd', type: 'netflag', name: 'Ground', net: 'GND', x: 200, y: 40, pins: [{ number: '1', name: '', x: 200, y: 40 }] },
];
const WIRES = [
    wire('w1', 'VCC', [80, 140, 80, 100]),
    wire('w2', '', [120, 100, 160, 100, 160, 100, 200, 100]),
    wire('w3', 'GND', [200, 60, 200, 40]),
    wire('w4', '', [300, 300, 340, 300, 400, 400, 400, 450]),
];
const ATTRIBUTES = [
    attribute({ id: 'a1', parent: 'r1', key: 'Designator', value: 'R1', x: 95, y: 106, align: 3 }),
    attribute({ id: 'a2', parent: 'r1', key: 'Name', value: '={Value}', x: 95, y: 86, align: 1 }),
    attribute({ id: 'a3', parent: 'r1', key: 'Footprint', value: 'R0603', x: 0, y: 0, visible: false }),
    attribute({ id: 'a4', parent: 'w1', key: 'NET', value: 'VCC', x: 82, y: 120, align: 2 }),
    attribute({ id: 'a5', parent: 'c1', key: 'Designator', value: 'C1', x: null, y: null }),
];
// 'IN' names no wire or flag on the page, so get_schematic's page filter drops it: U1.1 gets no net.
const NETLIST = `$PACKAGES
$NETS
VCC ; R1.1
$1N5 ; R1.2 C1.1
GND ; C1.2
'IN' ; U1.1
$END`;
// Native boxes: R1 as documented, the ground flag Y-negated, everything else unknown.
const NATIVE: Record<string, unknown> = {
    r1: { minX: 80, minY: 96, maxX: 120, maxY: 104 },
    gnd: { minX: 189.5, minY: -40, maxX: 210.5, maxY: -20.5 },
};

function installEda(overrides: Record<string, unknown> = {}) {
    const primitives = COMPONENTS.map(component);
    const byId = new Map(COMPONENTS.map((c, index) => [c.id, primitives[index]]));
    const calls: string[] = [];
    globals.eda = {
        sys_Environment: { getEditorCurrentVersion: () => '3.2.206' },
        sys_Message: { showToastMessage: () => undefined },
        sys_Log: { add: () => undefined },
        dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 1, uuid: 'page-1' }) },
        dmt_Schematic: {
            getCurrentSchematicPageInfo: async () => ({
                showTitleBlock: true,
                titleBlockData: {
                    Symbol: { showTitle: false, showValue: false, value: 'Drawing-Symbol_A4' },
                    'Title Block Position': { showTitle: false, showValue: false, value: 3 },
                },
            }),
        },
        sch_ManufactureData: { getNetlistFile: async () => ({ text: async () => NETLIST }) },
        sch_Primitive: {
            getPrimitivesBBox: async (ids: string[]) => { calls.push(`bbox:${ids[0]}`); return NATIVE[ids[0]]; },
        },
        sch_PrimitiveComponent: {
            getAll: async (type?: string, allPages?: boolean) => {
                calls.push(`components:${String(type)}:${String(allPages)}`);
                return primitives;
            },
            get: async (ids: string | string[]) => Array.isArray(ids) ? ids.map(id => byId.get(id)) : byId.get(ids),
            getAllPinsByPrimitiveId: async (id: string) => (COMPONENTS.find(c => c.id === id)?.pins ?? []).map(pin),
        },
        sch_PrimitiveWire: { getAll: async () => WIRES },
        sch_PrimitiveAttribute: { getAll: async () => ATTRIBUTES },
        sch_PrimitiveText: {
            getAll: async () => [{
                getState_PrimitiveId: () => 't1', getState_Content: () => 'NOTE', getState_X: () => 500, getState_Y: () => 500,
                getState_Rotation: () => 0, getState_FontSize: () => 10, getState_AlignMode: () => 1,
            }],
        },
        ...overrides,
    };
    return calls;
}

test('reads a small page into the exact SchematicScene v1', async () => {
    const calls = installEda();
    const { readSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = await readSchematicScene();
    assert.ok(calls.includes('components:undefined:false'), 'reads the current page only');
    assert.deepEqual(scene, {
        version: 1,
        documentUuid: 'page-1',
        sheet: { bbox: { x0: 0, y0: 0, x1: 1170, y1: 825 }, size: 'A4', titleBlock: { x0: 460, y0: 0, x1: 1170, y1: 190 } },
        parts: [
            {
                id: 'r1', designator: 'R1', x: 100, y: 100, rotation: 0, mirror: false,
                bbox: { x0: 80, y0: 96, x1: 120, y1: 104 },
                pins: [
                    { number: '1', name: '', x: 80, y: 100, net: 'VCC', side: 'left' },
                    { number: '2', name: '', x: 120, y: 100, net: '$1N5', side: 'right' },
                ],
                value: '10k', deviceName: 'RES-0603',
            },
            {
                id: 'c1', designator: 'C1', x: 200, y: 80, rotation: 90, mirror: false,
                bbox: { x0: 190, y0: 60, x1: 210, y1: 100 },
                pins: [
                    { number: '1', name: '', x: 200, y: 100, net: '$1N5', side: 'top' },
                    { number: '2', name: '', x: 200, y: 60, net: 'GND', side: 'bottom' },
                ],
                value: '100n',
            },
            {
                id: 'u1', designator: 'U1', x: 400, y: 100, rotation: 0, mirror: false,
                bbox: { x0: 380, y0: 80, x1: 420, y1: 120 },
                pins: [
                    { number: '1', name: 'IN', x: 380, y: 110, side: 'left' },
                    { number: '2', name: 'EN', x: 380, y: 90, noConnect: true, side: 'left' },
                    { number: '3', name: 'OUT', x: 420, y: 110, side: 'right' },
                ],
                value: 'TEST',
            },
        ],
        wires: [
            { id: 'w1', points: [[80, 140], [80, 100]], net: 'VCC' },
            { id: 'w2', points: [[120, 100], [160, 100], [200, 100]], net: '$1N5' },
            { id: 'w3', points: [[200, 60], [200, 40]], net: 'GND' },
            { id: 'w4#0', points: [[300, 300], [340, 300]] },
            { id: 'w4#1', points: [[400, 400], [400, 450]] },
        ],
        netSymbols: [
            { id: 'vcc', kind: 'power', net: 'VCC', x: 80, y: 140, rotation: 0, bbox: { x0: 74.5, y0: 140, x1: 85.5, y1: 150.5 } },
            { id: 'gnd', kind: 'ground', net: 'GND', x: 200, y: 40, rotation: 0, bbox: { x0: 189.5, y0: 20.5, x1: 210.5, y1: 40 } },
            { id: 'a4', kind: 'netlabel', net: 'VCC', x: 80, y: 140, rotation: 0, bbox: { x0: 82, y0: 116.5, x1: 94.6, y1: 123.5 } },
        ],
        texts: [
            { id: 'a1', kind: 'designator', text: 'R1', bbox: { x0: 95, y0: 106, x1: 103.4, y1: 113 }, ownerId: 'r1', approx: true },
            { id: 'a2', kind: 'value', text: '10k', bbox: { x0: 95, y0: 79, x1: 107.6, y1: 86 }, ownerId: 'r1', approx: true },
            { id: 'a4', kind: 'other', text: 'VCC', bbox: { x0: 82, y0: 116.5, x1: 94.6, y1: 123.5 }, ownerId: 'w1', approx: true },
            { id: 't1', kind: 'free', text: 'NOTE', bbox: { x0: 500, y0: 490, x1: 524, y1: 500 }, approx: true },
        ],
        warnings: [
            '1 visible attribute(s) have no position; skipped',
            'part bbox estimated from pins (no native bbox): C1, U1',
            'native bbox accepted with Y negated: GND',
            'net flag bbox estimated from the default glyph: VCC',
        ],
    });
});

test('region keeps only objects whose box meets it', async () => {
    installEda();
    const { readSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = await readSchematicScene({ region: { x0: 210, y0: 120, x1: 150, y1: 30 } });
    assert.deepEqual(scene.region, { x0: 150, y0: 30, x1: 210, y1: 120 });
    assert.deepEqual(scene.parts.map(p => p.id), ['c1']);
    assert.deepEqual(scene.wires.map(w => w.id), ['w2', 'w3']);
    assert.deepEqual(scene.netSymbols.map(s => s.id), ['gnd']);
    assert.deepEqual(scene.texts, []);
    assert.ok(scene.sheet, 'the sheet frame is kept as context');
    await assert.rejects(readSchematicScene({ region: { x0: 0, y0: 0, x1: 'a', y1: 1 } }), /finite/);
});

test('missing native APIs and a failed netlist still give a scene with warnings', async () => {
    installEda({
        sch_Primitive: undefined,
        sch_ManufactureData: { getNetlistFile: async () => { throw new Error('export failed'); } },
        sch_Netlist: undefined,
        sch_PrimitiveAttribute: { getAll: async () => { throw new Error('attribute API down'); } },
        sch_PrimitiveText: undefined,
    });
    const { readSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = await readSchematicScene();
    const r1 = scene.parts.find(p => p.id === 'r1')!;
    assert.deepEqual(r1.bbox, { x0: 80, y0: 90, x1: 120, y1: 110 }, 'pin hull padded above and below');
    // Nets fall back to the wires and flags on the pins.
    assert.deepEqual(r1.pins.map(p => p.net), ['VCC', undefined]);
    assert.equal(scene.parts.find(p => p.id === 'c1')!.pins[1].net, 'GND');
    assert.deepEqual(scene.texts, []);
    assert.deepEqual(scene.warnings, [
        'attributes unreadable for 9 object(s)',
        'free texts unreadable',
        'netlist unavailable (Failed export netlist (getNetlistFile: export failed; getNetlistFile(EasyEDA): export failed); get_schematic include_geometry still gives per-pin nets from wires and flags); pin nets come from wires and flags',
        'part bbox estimated from pins (no native bbox): R1, C1, U1',
        'net flag bbox estimated from the default glyph: VCC, GND',
    ]);
});

// The same nets as NETLIST in EasyEDA's own export format; U1.2 and U1.3 are on no net ('').
const EASYEDA_NETLIST = JSON.stringify({ version: '1', components: {
    a1: { props: { Designator: 'R1' }, pinInfoMap: { 1: { number: '1', name: '', net: 'VCC' }, 2: { number: '2', name: '', net: '$1N5' } } },
    a2: { props: { Designator: 'C1' }, pinInfoMap: { 1: { number: '1', name: '', net: '$1N5' }, 2: { number: '2', name: '', net: 'GND' } } },
    a3: { props: { Designator: 'U1' }, pinInfoMap: {
        1: { number: '1', name: 'IN', net: 'IN' }, 2: { number: '2', name: 'EN', net: '' }, 3: { number: '3', name: 'OUT', net: '' },
    } },
} });

test('when both Allegro exports fail, pin nets come from the EasyEDA-format export', async () => {
    const asked: unknown[] = [];
    installEda({
        sch_ManufactureData: { getNetlistFile: async (_name: unknown, type: unknown) => {
            asked.push(type);
            return type === 'EasyEDA' ? { text: async () => EASYEDA_NETLIST } : undefined;
        } },
        sch_Netlist: { getNetlist: async () => { throw new Error('i is not iterable'); } },
    });
    const { readSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = await readSchematicScene();
    assert.deepEqual(asked, ['Allegro', 'EasyEDA']);
    const nets = Object.fromEntries(scene.parts.flatMap(p => p.pins.map(pin => [`${p.designator}.${pin.number}`, pin.net])));
    // Same as the Allegro read: 'IN' is not on this page, so the page filter drops it; '' pins have no net.
    assert.deepEqual(nets, { 'R1.1': 'VCC', 'R1.2': '$1N5', 'C1.1': '$1N5', 'C1.2': 'GND', 'U1.1': undefined, 'U1.2': undefined, 'U1.3': undefined });
    assert.ok(!scene.warnings.some(w => /netlist unavailable/.test(w)));
});

test('a netlist export that returns no file says so, with the active document type', async () => {
    installEda({
        sch_ManufactureData: { getNetlistFile: async () => undefined },
        sch_Netlist: { getNetlist: async () => { throw new Error('i is not iterable'); } },
    });
    const { exportProjectNetlist } = await import('../src/eda/schematic');
    await assert.rejects(exportProjectNetlist(), (error: Error) => {
        assert.match(error.message, /getNetlistFile: no file \(active document type 1\); getNetlist: i is not iterable; getNetlistFile\(EasyEDA\): no file/);
        return true;
    });
});

test('a hanging or failing bbox API is abandoned after three misses', async () => {
    let asked = 0;
    installEda({ sch_Primitive: { getPrimitivesBBox: async () => { asked++; throw new Error('beta'); } } });
    const { readSchematicScene } = await import('../src/eda/schematic-scene');
    await readSchematicScene();
    // parts: 3 misses; flags: 2; texts: 3 of 4 visible texts.
    assert.equal(asked, 8);
});

test('refuses a non-schematic document', async () => {
    installEda({ dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb' }) } });
    const { readSchematicScene } = await import('../src/eda/schematic-scene');
    await assert.rejects(readSchematicScene(), /schematic page/);
});

test('wire lines: flat segments, nested polylines and odd encodings', async () => {
    const { wireSegments, stitchSegments } = await import('../src/eda/schematic-scene');
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    // Flat 4-number segments (EasyEDA 3.x), with float noise and a zero-length piece.
    assert.deepEqual(wireSegments([0, 0, 10.000001, 0, 10, 0, 10, 0], warn), [[[0, 0], [10, 0]]]);
    // Nested polylines as the typings describe them.
    assert.deepEqual(wireSegments([[0, 0, 10, 0, 10, 10], [20, 0, 30, 0]], warn), [
        [[0, 0], [10, 0]], [[10, 0], [10, 10]], [[20, 0], [30, 0]],
    ]);
    // A flat list that is not a multiple of 4 is one polyline, never dropped.
    assert.deepEqual(wireSegments([0, 0, 10, 0, 10, 10], warn), [[[0, 0], [10, 0]], [[10, 0], [10, 10]]]);
    assert.deepEqual(wireSegments([0, 0, 10], warn), []);
    assert.deepEqual(wireSegments('bad', warn), []);
    assert.deepEqual(warnings, ['read as one polyline', 'unreadable line of 3 values']);

    // A T: the chain stops at the branch point instead of running through it.
    assert.deepEqual(stitchSegments([
        [[0, 0], [10, 0]], [[10, 0], [20, 0]], [[10, 0], [10, 10]], [[20, 0], [20, -5]],
    ]), [[[0, 0], [10, 0]], [[10, 0], [20, 0], [20, -5]], [[10, 0], [10, 10]]]);
    // Segments listed out of order still join.
    assert.deepEqual(stitchSegments([[[10, 0], [20, 0]], [[0, 0], [10, 0]]]), [[[0, 0], [10, 0], [20, 0]]]);
});

test('text boxes follow the alignment point and rotation', async () => {
    const { estimateTextBox } = await import('../src/eda/schematic-scene');
    assert.deepEqual(estimateTextBox('AB', 0, 0, 10, 5, 0), { x0: -6, y0: -5, x1: 6, y1: 5 });
    assert.deepEqual(estimateTextBox('AB', 0, 0, 10, 9, 0), { x0: -12, y0: 0, x1: 0, y1: 10 });
    // Rotation 90 turns clockwise: a left-bottom text then runs downwards.
    assert.deepEqual(estimateTextBox('AB', 0, 0, 10, 3, 90), { x0: 0, y0: -12, x1: 10, y1: 0 });
});

test('pin sides: corners follow the origin, then the fuller edge; true ties stay unknown', async () => {
    const { pinSides } = await import('../src/eda/schematic-scene');
    assert.deepEqual(pinSides([[0, 0], [0, 10], [0, 20], [40, 20]], [20, 10]), ['left', 'left', 'left', 'right']);
    assert.deepEqual(pinSides([[0, 0], [0, 10], [0, 20], [40, 20]]), ['left', 'left', 'left', 'top']);
    assert.deepEqual(pinSides([[0, 0], [40, 20]]), [undefined, undefined]);
    assert.deepEqual(pinSides([[5, 5]]), [undefined]);
});

test('native boxes that miss their pins or anchor are rejected and reported', async () => {
    const { buildSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = buildSchematicScene({
        components: [
            { id: 'p1', componentType: 'part', designator: 'J1', x: 0, y: 0, rotation: 0, mirror: false,
                pins: [{ number: '1', name: '', x: -20, y: 0 }], nativeBBox: { minX: 0, minY: 0, maxX: 5, maxY: 5 } },
            { id: 'logo', componentType: 'part', designator: 'LOGO1', x: 100, y: 100, rotation: 0, mirror: false,
                pins: [], nativeBBox: { minX: 0, minY: 0, maxX: 5, maxY: 5 } },
        ],
        wires: [{ id: 'w1', line: [-20, 0, -40, 0] }],
        attributes: [{
            id: 'n1', parentId: 'w1', key: 'NET', value: 'SDA', keyVisible: true, valueVisible: true,
            x: -40, y: 2, rotation: 0, fontSize: 10, alignMode: 3, nativeBBox: { minX: 100, minY: 100, maxX: 110, maxY: 110 },
        }],
        texts: [],
    });
    assert.deepEqual(scene.parts.map(p => p.bbox), [
        { x0: -20, y0: -10, x1: 10, y1: 10 },
        { x0: 90, y0: 90, x1: 110, y1: 110 },
    ]);
    assert.deepEqual(scene.texts, [{ id: 'n1', kind: 'other', text: 'SDA', ownerId: 'w1', approx: true, bbox: { x0: -40, y0: 2, x1: -22, y1: 12 } }]);
    assert.deepEqual(scene.netSymbols.map(s => [s.kind, s.net]), [['netlabel', 'SDA']]);
    assert.deepEqual(scene.wires, [{ id: 'w1', points: [[-20, 0], [-40, 0]] }]);
    assert.deepEqual(scene.warnings, [
        'native part bbox rejected (does not hold the pins); estimated from pins: J1, LOGO1',
        'native text bbox rejected (does not hold the anchor) for 1 text(s); estimated',
        'sheet size unavailable; sheet omitted',
    ]);
});

test('a wire label read through sch_PrimitiveAttribute (key "Name") becomes a netlabel; part Name stays a value', async () => {
    const { buildSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = buildSchematicScene({
        components: [{ id: 'p1', componentType: 'part', designator: 'R1', x: 0, y: 0, rotation: 0, mirror: false,
            pins: [{ number: '1', name: '', x: -20, y: 0 }] }],
        wires: [{ id: 'w1', line: [-20, 0, -40, 0] }],
        attributes: [
            { id: 'n1', parentId: 'w1', key: 'Name', value: 'CLK_REF_SEL', keyVisible: false, valueVisible: true, x: -37, y: 2, rotation: 0, fontSize: 10, alignMode: 3 },
            { id: 'v1', parentId: 'p1', key: 'Name', value: '10k', keyVisible: false, valueVisible: true, x: 0, y: -10, rotation: 0, fontSize: 10, alignMode: 3 },
            { id: 'rel', parentId: 'w1', key: 'Relevance', value: '[]', keyVisible: false, valueVisible: false, x: Number.NaN, y: 0, rotation: 0, fontSize: 10, alignMode: 3 },
        ],
        texts: [],
    });
    assert.deepEqual(scene.netSymbols.map(s => [s.kind, s.net, s.id]), [['netlabel', 'CLK_REF_SEL', 'n1']]);
    assert.deepEqual([scene.netSymbols[0].x, scene.netSymbols[0].y], [-40, 0]);
    assert.deepEqual(scene.texts.map(t => [t.id, t.kind, t.text]), [['n1', 'other', 'CLK_REF_SEL'], ['v1', 'value', '10k']]);
});

test('a no-connect pin with a wire on it is reported', async () => {
    const { buildSchematicScene } = await import('../src/eda/schematic-scene');
    const scene = buildSchematicScene({
        components: [{ id: 'r3', componentType: 'part', designator: 'R3', x: 600, y: 300, rotation: 90, mirror: false,
            pins: [{ number: '1', name: '1', x: 600, y: 280 }, { number: '2', name: '2', x: 600, y: 320, noConnected: true }] }],
        wires: [{ id: 'w', line: [[600, 280, 600, 320], [600, 320, 400, 320]] }],
        attributes: [], texts: [],
    });
    assert.match((scene.warnings ?? []).join('\n'), /no-connect pin\(s\) with a wire on them: .*: R3\.2$/m);
});

test('zero-length wires under flags are kept, a flag with no wire is reported, off-grid pins and single-part ".1" suffixes', async () => {
    const { buildSchematicScene } = await import('../src/eda/schematic-scene');
    const part = (id: string, designator: string, subPartName: string, x: number, pins: Array<[string, number, number]>) => ({
        id, componentType: 'part', designator, subPartName, x, y: 0, rotation: 0, mirror: false,
        pins: pins.map(([number, px, py]) => ({ number, name: '', x: px, y: py })),
    });
    const flag = (id: string, net: string, x: number, y: number) => ({
        id, componentType: 'netflag', name: 'Ground', net, x, y, rotation: 0, mirror: false, pins: [{ number: '1', name: '', x, y }],
    });
    const scene = buildSchematicScene({
        components: [
            part('r', 'R1', 'RES.1', 0, [['1', -20, 0], ['2', 20.0000000000002, 0]]),
            part('ua', 'U1', 'IC.1', 200, [['1', 180, 0]]),
            part('ub', 'U1', 'IC.2', 400, [['1', 380, 0]]),
            part('t', 'T1', 'XFMR.1', 888.5, [['1', 868.5, 0]]),
            flag('g1', 'GND', -20, 0), flag('g2', 'GND', 180, 0),
        ],
        wires: [
            { id: 'dot', line: [[-20, 0, -20, 0]] },
            { id: 'stray', line: [500, 500, 500, 500] },
        ],
        attributes: [], texts: [],
    });
    assert.deepEqual(scene.parts.map(p => p.designator), ['R1', 'U1.1', 'U1.2', 'T1']);
    const pins = new Map(scene.parts.flatMap(p => p.pins.map(pin => [`${p.designator}.${pin.number}`, pin.net])));
    assert.equal(pins.get('R1.1'), 'GND', 'joined through its zero-length wire');
    assert.equal(pins.get('U1.1.1'), undefined, 'a flag that only touches the pin is not connected');
    const warnings = (scene.warnings ?? []).join('\n');
    assert.match(warnings, /1 zero-length wire\(s\) under flags or ports: .*keep them/);
    assert.match(warnings, /zero-length wire\(s\) with no flag or port on them .*: stray/);
    assert.match(warnings, /flag or port touching a pin with no wire, not connected .*: GND on U1\.1\.1/);
    assert.match(warnings, /pins off the integer grid .*: T1$/m);
    assert.doesNotMatch(warnings, /safe to delete|off the integer grid.*R1/);
});

test('a multi-page read exports the netlist once and gets the same pins as separate exports; a failed export is not retried', async () => {
    let exports = 0;
    const counted = { getNetlistFile: async (_: unknown, type: string) => {
        if (type === 'Allegro') exports++;
        return { text: async () => NETLIST };
    } };
    installEda({ sch_ManufactureData: counted });
    const { getSchematic, sharedProjectNetlist } = await import('../src/eda/schematic');
    const pages = [['r1'], ['c1'], ['u1']];
    const options = { disableExtractPartUuid: true, disableExtractPos: true };
    const separate = [];
    for (const ids of pages) separate.push(await getSchematic(ids, options));
    assert.equal(exports, 3);
    exports = 0;
    const netlist = sharedProjectNetlist();
    const shared = [];
    for (const ids of pages) shared.push(await getSchematic(ids, { ...options, netlist }));
    assert.equal(exports, 1);
    assert.deepEqual(shared, separate);
    assert.equal(shared[0].components[0].pins[1].signal_name, '$1N5');

    let attempts = 0;
    installEda({
        sch_ManufactureData: { getNetlistFile: async () => { attempts++; throw new Error('export failed'); } },
        sch_Netlist: { getNetlist: async () => { throw new Error('i is not iterable'); } },
    });
    const failing = sharedProjectNetlist();
    for (const ids of pages) await assert.rejects(getSchematic(ids, { ...options, netlist: failing }), /export failed/);
    assert.equal(attempts, 2, 'one export: the Allegro file, then the EasyEDA file, once for all pages');
});

test('a read that allows it takes pin nets from geometry when the netlist export fails; other reads still fail', async () => {
    installEda({
        sch_ManufactureData: { getNetlistFile: async () => { throw new Error('export failed'); } },
        sch_Netlist: { getNetlist: async () => { throw new Error('i is not iterable'); } },
    });
    const { getSchematic } = await import('../src/eda/schematic');
    const options = { disableExtractPartUuid: true, disableExtractPos: true };
    await assert.rejects(getSchematic(['r1', 'c1', 'u1'], options), /Failed export netlist/);
    const circuit = await getSchematic(['r1', 'c1', 'u1'], { ...options, geometryFallback: {} });
    const nets = Object.fromEntries(circuit.components.flatMap(c => c.pins.map(p => [`${c.designator}.${p.pin_number}`, p.signal_name])));
    // VCC and GND from the flags at the wire ends, R1.2-C1.1 an unnamed island, U1 on no wire.
    assert.deepEqual(nets, { 'R1.1': 'VCC', 'R1.2': '$geo1', 'C1.1': '$geo1', 'C1.2': 'GND', 'U1.1': '', 'U1.2': '', 'U1.3': '' });
    assert.equal(circuit.warnings?.length, 1);
    assert.match(circuit.warnings![0], /^netlist export failed \(Failed export netlist .*export failed.*\); pin nets come from this page's wires/);
    assert.match(circuit.warnings![0], /unnamed nets are \$geo<n>, and other pages join by name only/);
});

test('the geometry fallback joins a flag to its pin through the zero-length wire under it, flat or nested', async () => {
    // U1.1 has a flag on a zero-length wire (flat line), U1.3 one on a nested zero-length line, U1.2 a flag with no wire.
    const flags: Comp[] = [
        { id: 'agnd', type: 'netflag', name: 'Ground', net: 'AGND', x: 380, y: 110, pins: [{ number: '1', name: '', x: 380, y: 110 }] },
        { id: 'en', type: 'netflag', name: 'Power', net: 'EN', x: 380, y: 90, pins: [{ number: '1', name: '', x: 380, y: 90 }] },
        { id: 'vout', type: 'netflag', name: 'Power', net: 'VOUT', x: 420, y: 110, pins: [{ number: '1', name: '', x: 420, y: 110 }] },
    ];
    const all = [...COMPONENTS, ...flags];
    installEda({
        sch_ManufactureData: { getNetlistFile: async () => { throw new Error('export failed'); } },
        sch_Netlist: { getNetlist: async () => { throw new Error('i is not iterable'); } },
        sch_PrimitiveComponent: {
            getAll: async () => all.map(component),
            get: async (ids: string | string[]) => Array.isArray(ids)
                ? ids.map(id => component(all.find(c => c.id === id)!)) : component(all.find(c => c.id === ids)!),
            getAllPinsByPrimitiveId: async (id: string) => (all.find(c => c.id === id)?.pins ?? []).map(pin),
        },
        sch_PrimitiveWire: { getAll: async () => [...WIRES, wire('dot1', '', [380, 110, 380, 110]), wire('dot2', '', [[420, 110, 420, 110]])] },
    });
    const { getSchematic } = await import('../src/eda/schematic');
    const circuit = await getSchematic(['r1', 'c1', 'u1'], { disableExtractPartUuid: true, disableExtractPos: true, geometryFallback: {} });
    const nets = Object.fromEntries(circuit.components.flatMap(c => c.pins.map(p => [`${c.designator}.${p.pin_number}`, p.signal_name])));
    assert.equal(nets['U1.1'], 'AGND', 'flat zero-length wire under the flag');
    assert.equal(nets['U1.3'], 'VOUT', 'nested zero-length wire under the flag');
    assert.equal(nets['U1.2'], '', 'a flag with no wire under it does not connect');
    assert.equal(nets['R1.1'], 'VCC');
});
