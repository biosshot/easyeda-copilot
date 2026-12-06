import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(new URL('../../package.json', import.meta.url));
// Bundle the production reader and DRC adapter. Only replace utils' editor/bootstrap
// dependencies, retaining its exact unit conversions and string handling.
const utils = ts.createSourceFile('utils.ts', await readFile(root + 'extension/src/eda/utils.ts', 'utf8'), ts.ScriptTarget.Latest, true);
const helpers = utils.statements.filter(node => ['round', 'milToMm', 'mmToMil', 'safeString'].includes(node.name?.text))
  .map(node => node.getText(utils)).join('\n');
const bundled = await build({
  stdin: { contents: 'export * from "./extension/src/eda/pcb"; export * from "./extension/src/eda/pcb-geometry"; export * from "./extension/src/eda/drc"; export * from "./extension/src/eda/drc-runs"; export * from "./shared/types/pcb/explain";', resolveDir: root },
  bundle: true, write: false, platform: 'node', format: 'cjs',
  plugins: [{ name: 'native-reader-fixture', setup(builder) {
    builder.onLoad({ filter: /[\\/]src[\\/]eda[\\/]utils\.ts$/ }, () => ({
      contents: helpers + '\nexport const VERSION_EDASYEDA = [3, 2, 149];', loader: 'ts',
    }));
  } }],
});

const states = values => Object.fromEntries(Object.entries(values).map(([key, value]) => ['getState_' + key, () => value]));
const layers = { TOP: 1, BOTTOM: 2, MULTI: 12, INNER_1: 15, BOARD_OUTLINE: 11 };
Object.assign(layers, Object.fromEntries(Object.entries(layers).map(([key, value]) => [value, key])));
let board, serial = 0, checks = 0;
function reset() {
  board = { components: [], pads: [], lines: [], arcs: [], vias: [], pours: [], fills: [], poureds: [], polylines: [], regions: [], drc: [], doc: 'pcb-fixture', drcCalls: 0, bboxCalls: [], pinCalls: [] };
  module.exports.drcRuns?.clear();
}
function pad(x, y = 0, extra = {}) {
  return states({ PrimitiveId: 'pad-' + serial++, PadNumber: '1', Net: 'TEST', X: x, Y: y,
    Layer: 1, Pad: ['ELLIPSE', 20, 20], Rotation: 0, Metallization: false, Hole: null, ...extra });
}
function component(designator, pins) {
  board.pads.push(...pins);
  const c = { ...states({ Designator: designator, X: pins[0].getState_X(), Y: pins[0].getState_Y(),
    Layer: pins[0].getState_Layer(), Pads: pins.map(p => ({ primitiveId: p.getState_PrimitiveId(), padNumber: p.getState_PadNumber(), net: p.getState_Net() })),
    OtherProperty: { Value: 'fixture' }, Footprint: { name: 'fixture' }, Rotation: 0, PrimitiveId: 'cmp-' + designator }), getAllPins: async () => pins, pins };
  board.components.push(c);
  return c;
}
function line(x1, y1, x2, y2, layer = 1, width = 10) {
  const l = states({ PrimitiveId: 'line-' + serial++, Net: 'TEST', Layer: layer, StartX: x1, StartY: y1, EndX: x2, EndY: y2, LineWidth: width });
  board.lines.push(l);
  return l;
}
function via(x, y, diameter = 24) {
  board.vias.push(states({ PrimitiveId: 'via-' + serial++, Net: 'TEST', X: x, Y: y, Diameter: diameter, HoleDiameter: 12 }));
}
const item = (type, obj1, obj2) => ({ errorType: type, obj1: { suffix: obj1 }, obj2: obj2 ? { suffix: obj2 } : undefined,
  explanation: { str: 'Distance {distance}', param: { distance: '0.1mm' } } });
const group = (name, items, category = 'Connection Error') => ({ name: category, list: [{ name, list: items }] });
const eda = {
  dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: board.doc }) },
  pcb_PrimitiveComponent: { getAll: async () => board.components,
    getAllPinsByPrimitiveId: async id => { board.pinCalls.push(id); return board.components.find(c => c.getState_PrimitiveId() === id)?.pins; } },
  pcb_PrimitivePad: { getAll: async () => board.pads },
  pcb_Primitive: { getPrimitivesByPrimitiveId: async ids => board.pads.filter(p => ids.includes(p.getState_PrimitiveId())),
    getPrimitivesBBox: async ids => { board.bboxCalls.push(ids[0]); return board.bboxes?.[ids[0]]; } },
  pcb_PrimitivePoured: { getAll: async () => board.poureds },
  pcb_PrimitivePolyline: { getAll: async () => board.polylines },
  pcb_PrimitiveRegion: { getAll: async () => board.regions },
  pcb_PrimitiveLine: { getAll: async () => { if (board.lineError) throw new Error('native line read failed'); return board.lines; } },
  pcb_PrimitiveArc: { getAll: async () => board.arcs },
  pcb_PrimitiveVia: { getAll: async () => board.vias },
  pcb_PrimitivePour: { getAll: async () => board.pours },
  pcb_PrimitiveFill: { getAll: async () => board.fills },
  pcb_Layer: { getAllLayers: async () => [1, 2, 15].map(id => ({ id, layerStatus: 1, type: 'SIGNAL' })) },
  pcb_Drc: { check: async (...args) => {
    assert.deepEqual(args, [true, false, true]);
    board.drcCalls++;
    if (board.drcHang) return new Promise(() => {});
    if (board.drcGate) { const gate = board.drcGate; board.drcGate = undefined; return gate.then(() => board.drc); }
    if (board.switchDocument) board.doc = 'different-board';
    if (board.drcError) throw new Error('native DRC failed');
    return board.drc;
  } },
};
const module = { exports: {} };
vm.runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, require, console, eda, setTimeout, clearTimeout,
  EPCB_LayerId: layers, EPCB_LayerType: { SIGNAL: 'SIGNAL' }, EDMT_EditorDocumentType: { PCB: 3 },
  EPCB_PrimitivePadShapeType: { POLYLINE_COMPLEX_POLYGON: 'POLYGON', REGULAR_POLYGON: 'NGON' },
});
const { getPcb, getPcbRaw, getPcbGeometry, inspectNet, inspectComponent, InspectPcbNetSchema, ExplainPcbSchema, ExplainPcbComponentSchema } = module.exports;
const plain = value => JSON.parse(JSON.stringify(value));
const inspect = async (net = 'TEST', limit = 24, waitMs) => plain(InspectPcbNetSchema().parse(await inspectNet(net, limit, waitMs)));
const pcb = async () => plain(ExplainPcbSchema().parse(await getPcb()));
const test = async (name, callback) => { reset(); await callback(); checks++; console.log('PASS ' + name); };


await test('net totals use mm once and retain all native copper', async () => {
  component('J1', [pad(0)]); component('J2', [pad(1000)]); component('J3', [pad(3000)]);
  line(0, 0, 1000, 0);
  board.drc = [group('TEST', [item('Connection Error', '(TEST): J3_1')])];
  const r = await inspect();
  assert.deepEqual(r.pads, ['J1.1', 'J2.1', 'J3.1']);
  assert.equal(r.length, 25.4);
  assert.deepEqual(r.width, { min: 0.254, max: 0.254 });
  assert.deepEqual(r.bbox, { left: -0.127, right: 25.527, top: 0.127, bottom: -0.127 });
  assert.equal(r.drc.violations[0].obj1, '(TEST): J3_1');
  for (const removed of ['units', 'document_uuid', 'connected_pads', 'unconnected_pads', 'connectivity', 'direct_distance', 'detour_ratio']) {
    assert.equal(removed in r, false);
  }
});
await test('unrouted net still runs DRC; net filtering precedes truncation', async () => {
  component('J1', [pad(0)]); component('J2', [pad(1000)]);
  board.drc = [group('Clearance', [
    ...Array.from({ length: 40 }, () => item('Clearance Error', '(OTHER): U9_1')),
    item('Clearance Error', '(TEST): J1_1', '(OTHER): U9_1'),
  ], 'Clearance Error'), group('TEST', [item('Connection Error', '(TEST): J1_1'), item('Connection Error', '(TEST): J2_1')])];
  const r = await inspect('TEST', 1);
  assert.equal(r.found, true);
  assert.equal(r.segments, 0); assert.equal(r.length, 0); assert.equal(r.width, null);
  assert.equal(board.drcCalls, 1);
  assert.equal(r.drc.violation_count, 3);
  assert.equal(r.drc.violations.length, 1);
  assert.equal(r.drc.truncated, true);
  assert.equal(r.drc.violations[0].message, 'Distance 0.1mm');
  const full = await inspect('TEST', 200);
  assert.equal(Object.hasOwn(full.drc, 'truncated'), false);
  assert.equal(full.drc.violations[2].obj1, '(TEST): J2_1');
});
await test('one net summary covers separate tracks on different layers without tracing islands', async () => {
  line(0, 0, 1000, 0); line(3000, 0, 3500, 0, 2, 20); line(0, 0, 100, 0, 15, 5);
  via(9000, 9000); // Count vias by net even when far from every track.
  const r = await inspect();
  assert.equal(r.length, 40.64);
  assert.equal(r.segments, 3); assert.equal(r.vias, 1);
  assert.deepEqual(r.layer, ['TOP', 'BOTTOM', 'INNER_1', 'MULTI']);
  assert.deepEqual(r.width, { min: 0.127, max: 0.508 });
  assert.equal((await pcb()).wires.length, 1);
});
await test('pad shapes and pad-contact APIs are not read', async () => {
  const p = pad(0);
  p.getState_Pad = () => { throw new Error('Unexpected pad geometry read'); };
  component('J1', [p]);
  line(0, 0, 1000, 0);
  const r = await inspect();
  assert.deepEqual(r.pads, ['J1.1']); assert.equal(r.length, 25.4);
});
await test('arcs contribute circular length and one native segment without tessellation', async () => {
  board.arcs.push(states({ PrimitiveId: 'arc', Net: 'TEST', Layer: 1, StartX: 0, StartY: 0, EndX: 100, EndY: 100, ArcAngle: 90, LineWidth: 10 }));
  const r = await inspect();
  assert.equal(r.length, 3.9898); assert.equal(r.segments, 1);
  assert.deepEqual(r.bbox, { left: -0.127, right: 2.667, top: 2.667, bottom: -0.127 });
});
await test('arc bounds include extrema between endpoints', async () => {
  board.arcs.push(states({ PrimitiveId: 'arc', Net: 'TEST', Layer: 2, StartX: -100, StartY: 0, EndX: 100, EndY: 0, ArcAngle: 180, LineWidth: 10 }));
  assert.deepEqual((await inspect()).bbox, { left: -2.667, right: 2.667, top: 0.127, bottom: -2.667 });
  board.arcs[0].getState_ArcAngle = () => -180;
  assert.deepEqual((await inspect()).bbox, { left: -2.667, right: 2.667, top: 2.667, bottom: -0.127 });
});
await test('source pour outlines do not suppress tracks or claim pad connections', async () => {
  component('J1', [pad(0)]); line(0, 0, 1000, 0);
  const outline = [-50, 50, 'L', 1050, 50, 1050, -50, -50, -50];
  board.pours = [states({ Net: 'TEST', Layer: 1, ComplexPolygon: { getSource: () => outline } }),
    states({ Net: 'TEST', Layer: 15, ComplexPolygon: { getSource: () => outline } })];
  const r = await inspect();
  assert.equal(r.length, 25.4);
  assert.equal(r.polygons.length, 2);
  assert.equal('geometry' in r.polygons[0], false);
  assert.equal(r.polygons[0].connects, undefined);
  assert.equal(r.polygons[0].pads_in_outline, undefined);
});
await test('pad membership is unique and includes standalone PCB pads', async () => {
  component('J1', [pad(0), pad(1000)]);
  const standalone = pad(3000); board.pads.push(standalone);
  assert.deepEqual((await inspect()).pads, ['J1.1', 'pad:' + standalone.getState_PrimitiveId()]);
});
await test('footprint-local pad IDs do not duplicate component pads as standalone pads', async () => {
  const p = pad(0, 0, { PrimitiveId: 'component-e15' });
  const c = component('J1', [p]);
  c.getState_Pads = () => [{ primitiveId: 'e15', padNumber: '1', net: 'TEST' }];
  board.pads.push(pad(100, 0, { PrimitiveId: 'e15' }));
  assert.deepEqual((await inspect()).pads, ['J1.1', 'pad:e15']);
});
await test('via-only net has a count, bounds and no invented track width', async () => {
  via(100, 0);
  const r = await inspect();
  assert.equal(r.found, true); assert.equal(r.vias, 1); assert.equal(r.segments, 0); assert.equal(r.width, null);
  assert.deepEqual(r.bbox, { left: 2.2352, right: 2.8448, top: 0.3048, bottom: -0.3048 });
});
await test('missing net and single-pad net remain distinguishable without connectivity verdicts', async () => {
  const missing = await inspect('MISSING');
  assert.equal(missing.found, false); assert.equal(missing.drc.violation_count, 0);
  component('J1', [pad(0)]);
  assert.equal((await inspect()).found, true);
});
await test('native connection references are preserved without pad-name parsing', async () => {
  board.drc = [group('TEST_OTHER', [item('Connection Error', '(TEST_OTHER): J1_1')]),
    group('TEST', [item('Connection Error', '(TEST): e45'), item('Connection Error', ': e46')])];
  const r = await inspect();
  assert.equal(r.drc.violation_count, 2);
  assert.equal(r.drc.violations[0].obj1, '(TEST): e45');
  assert.equal(r.drc.violations[1].obj1, ': e46');
});
await test('net names with parentheses match literally, including the second DRC object', async () => {
  board.drc = [group('Clearance', [item('Clearance Error', '(OTHER): U1_1', '(A(B)): U2_1'),
    item('Clearance Error', '(A(B)_OTHER): U3_1')], 'Clearance Error')];
  assert.equal((await inspect('A(B)')).drc.violation_count, 1);
});
await test('non-copper graphics and other nets are excluded from statistics', async () => {
  line(0, 0, 1000, 0, 11);
  line(0, 0, 1000, 0).getState_Net = () => 'OTHER';
  const r = await inspect();
  assert.equal(r.found, false); assert.equal(r.length, 0); assert.equal(r.width, null);
});
for (const value of [true, false, null, { success: true }]) await test('malformed native DRC cannot become a clean result: ' + JSON.stringify(value), async () => {
  board.drc = value;
  await assert.rejects(inspect(), /did not return detailed results/);
});
await test('native read and DRC failures are propagated', async () => {
  board.lineError = true; await assert.rejects(inspect(), /native line read failed/);
  board.lineError = false; board.drcError = true; await assert.rejects(inspect(), /native DRC failed/);
});
await test('changing the active document rejects mixed-board evidence', async () => {
  board.switchDocument = true;
  await assert.rejects(inspect(), /Active PCB changed/);
});
await test('compact DRC preserves repair IDs and messages without native payloads', async () => {
  const finding = { ...item('Clearance Error', '(TEST): e17', '(OTHER): U1_1'),
    objs: ['track-uuid', 'pad-uuid'], ruleName: 'spacing', layer: 'Top Layer',
    pos: { x: -6.88996, y: 9.005115 },
    explanation: { str: 'Distance {distance}', param: { distance: '0.111mm' },
      errData: { obj1: 'track-uuid', obj2: 'pad-uuid', minDistance: 0.438569 } } };
  board.drc = [group('Clearance', [finding, finding, finding], 'Clearance Error')];
  const net = await inspect('TEST', 1);
  assert.equal(net.drc.violation_count, 3);
  assert.equal(net.drc.truncated, true);
  const v = net.drc.violations[0];
  assert.deepEqual(v.primitive_ids, finding.objs);
  assert.equal(v.rule_name, 'spacing'); assert.equal(v.layer, 'Top Layer');
  assert.equal(v.message, 'Distance 0.111mm');
  assert.equal(Object.hasOwn(v, 'native'), false);
  assert.equal(Object.hasOwn((await module.exports.checkPcbDrc(1))[0].list[0].list[0], 'native'), false);
  const all = plain((await module.exports.checkPcbDrc(1)).map(c => module.exports.SimplifiedDrcCategorySchema().parse(c)));
  assert.equal(all[0].violation_count, 3); assert.equal(all[0].truncated, true);
  assert.equal(all[0].list[0].violation_count, 3); assert.equal(all[0].list[0].truncated, true);
  const { errorType, ...groupedViolation } = v;
  assert.equal(errorType, 'Clearance Error');
  assert.deepEqual(all[0].list[0].list[0], groupedViolation);
  const complete = await module.exports.checkPcbDrc(10);
  assert.equal(Object.hasOwn(complete[0], 'truncated'), false);
  assert.equal(Object.hasOwn(complete[0].list[0], 'truncated'), false);
  assert.equal(Object.hasOwn(complete[0].list[0].list[0], 'errorType'), false);
  module.exports.SimplifiedDrcCategorySchema().parse(complete[0]);
});
await test('compact DRC carries mm positions, object type and distances', async () => {
  const finding = { ...item('Clearance Error', '(NET_A): R1_1', '(NET_B): R2_1'), errorObjType: 'Track',
    pos: { x: 412.3, y: -150.2 },
    explanation: { str: 'Distance {distance}', param: { distance: '0.1mm', minDistance: '0.1mm', shouldBe: '0.15mm' } } };
  board.drc = [group('Clearance', [finding], 'Clearance Error')];
  const [category] = plain((await module.exports.checkPcbDrc(24)).map(c => module.exports.SimplifiedDrcCategorySchema().parse(c)));
  const v = category.list[0].list[0];
  assert.deepEqual(v.pos, [104.724, -38.151]);
  assert.equal(v.obj_type, 'Track');
  assert.equal(v.min_distance, '0.1mm'); assert.equal(v.should_be, '0.15mm');
  // Values only present in errData are passed through unscaled.
  const fromErrData = module.exports.simplifyItem({ errorType: 'x', explanation: { errData: { minDistance: 0.5 } } });
  assert.equal(fromErrData.min_distance, 0.5); assert.equal(Object.hasOwn(fromErrData, 'pos'), false);
});
await test('nested DRC groups are walked at any depth and keep their net for inspect_net', async () => {
  const deep = { ...item('Connection Error', 'R9_1'), pos: { x: 0, y: 0 } };
  board.drc = [{ name: 'Connection Error', list: [{ name: 'TEST', list: [{ name: 'Sub', list: [deep, deep] }] },
    { name: 'OTHER', list: [item('Connection Error', '(OTHER): R8_1')] }] }];
  const [category] = plain(await module.exports.checkPcbDrc(24));
  assert.equal(category.violation_count, 3);
  assert.deepEqual(category.list.map(g => [g.name, g.violation_count]), [['TEST / Sub', 2], ['OTHER', 1]]);
  module.exports.SimplifiedDrcCategorySchema().parse(category);
  assert.equal((await inspect('TEST')).drc.violation_count, 2);
});
await test('bbox filters before counts and truncation; rows hold every filtered finding', async () => {
  const at = (x, y) => ({ ...item('Clearance Error', '(NET_A): R1_1'), pos: { x, y } });
  const inside = Array.from({ length: 5 }, (_, i) => at(100 + i, 100));
  board.drc = [group('Clearance', [...inside, at(5000, 5000), item('Clearance Error', 'no position')], 'Clearance Error')];
  const all = plain(await module.exports.checkPcbDrc(2));
  assert.equal(all[0].violation_count, 7); assert.equal(all[0].truncated, true);
  const bbox = { x: 20, y: 20, width: 10, height: 10 };
  const filtered = plain(await module.exports.checkPcbDrc(5, { bbox }));
  assert.equal(filtered[0].violation_count, 5); assert.equal(Object.hasOwn(filtered[0], 'truncated'), false);
  assert.equal((await module.exports.checkPcbDrc(5, { bbox: { x: -50, y: -50, width: 1, height: 1 } })).length, 0);
  const rows = plain(module.exports.drcRows(board.drc));
  assert.equal(rows.length, 7);
  rows.forEach(row => module.exports.DrcRowSchema().parse(row));
  assert.deepEqual(rows[0].slice(0, 7), ['Clearance Error', '', '(NET_A): R1_1', '', 25.4, 25.4, '']);
  assert.deepEqual(rows[6].slice(4, 6), [null, null]);
  assert.equal(module.exports.drcRows(board.drc, { bbox }).length, 5);
  assert.throws(() => module.exports.readDrcBbox({ x: 0, y: 0, width: 0, height: 1 }), /positive width/);
  assert.equal(module.exports.readDrcBbox(undefined), undefined);
});
await test('a DRC that does not finish still returns the net geometry with drc.status running', async () => {
  component('J1', [pad(0)]); component('J2', [pad(1000)]); line(0, 0, 1000, 0);
  board.drcHang = true;
  const r = await inspect('TEST', 24, 5);
  assert.deepEqual(r.pads, ['J1.1', 'J2.1']); assert.equal(r.length, 25.4); assert.equal(r.found, true);
  assert.equal(r.drc.status, 'running'); assert.match(r.drc.hint, /check_pcb_drc again/);
  // A second inspection joins the same native run instead of stacking another.
  assert.equal((await inspect('TEST', 24, 5)).drc.status, 'running');
  assert.equal(board.drcCalls, 1);
  const command = await module.exports.checkPcbDrcCommand({ limit: 5, wait_ms: 5 });
  assert.equal(command.status, 'running'); assert.equal(board.drcCalls, 1);
});
await test('inspect_net marks a DRC result that an earlier call started', async () => {
  component('J1', [pad(0)]);
  let release; board.drcGate = new Promise(resolve => { release = resolve; });
  assert.equal((await inspect('TEST', 24, 5)).drc.status, 'running');
  release(); await new Promise(resolve => setImmediate(resolve));
  const collected = (await inspect('TEST', 24, 5)).drc;
  assert.equal(collected.violation_count, 0); assert.equal(collected.started_by_earlier_call, true);
  const fresh = (await inspect('TEST')).drc;
  assert.equal(Object.hasOwn(fresh, 'started_by_earlier_call'), false);
  assert.equal(board.drcCalls, 2);
});
await test('check-pcb-drc command returns status done with categories and rows', async () => {
  board.drc = [group('Clearance', [{ ...item('Clearance Error', '(NET_A): R1_1'), pos: { x: 100, y: 100 } }], 'Clearance Error')];
  const reply = plain(await module.exports.checkPcbDrcCommand({ limit: 5, rows: true }));
  assert.equal(reply.status, 'done'); assert.equal(reply.categories[0].violation_count, 1);
  assert.equal(reply.rows.length, 1); assert.equal(Object.hasOwn(reply, 'raw'), false);
  assert.equal(typeof reply.started_at, 'string'); assert.equal(typeof reply.duration_ms, 'number');
  await assert.rejects(module.exports.checkPcbDrcCommand({ bbox: { x: 0 } }), /bbox needs/);
});
await test('raw PCB reads without a board outline return the board undefined with pads and tracks', async () => {
  component('R1', [pad(0), pad(100)]); line(0, 0, 100, 0);
  const raw = plain(await getPcbRaw());
  assert.equal(raw.board, undefined);
  assert.equal(raw.pads.length, 2); assert.equal(raw.tracks.length, 1);
  assert.deepEqual(raw.components.map(c => c.designator), ['R1']);
});
await test('pad hole sizes and offsets from pcb_PrimitivePad are mil like the pad shape', async () => {
  component('J1', [pad(0, 0, { Layer: 12, Pad: ['ELLIPSE', 70.866, 70.866], Hole: ['ROUND', 39.37, 39.37], HoleOffsetX: 0, HoleOffsetY: 0, HoleRotation: 0 }),
    pad(200, 0, { Layer: 12, Pad: ['OVAL', 60, 100], Hole: ['SLOT', 39.37, 78.74], HoleOffsetX: 10, HoleOffsetY: 0, HoleRotation: 0 })]);
  const [round, slot] = plain(await getPcbRaw()).pads;
  assert.deepEqual(round.shape, ['ELLIPSE', 1.8, 1.8]);
  assert.deepEqual(round.hole.data, ['ROUND', 1, 1]);
  assert.deepEqual(slot.hole.data, ['SLOT', 1, 2]);
  assert.equal(slot.hole.offsetX, 0.254);
});
await test('components carry rotation and primitive id; inspect_component adds bbox and pad positions', async () => {
  const c = component('U1', [pad(1000, 500, { PadNumber: '1', Net: 'NET_A', Rotation: 90 }),
    pad(1100, 500, { PadNumber: '1', Net: 'NET_A', Rotation: 90 }), pad(1000, 600, { PadNumber: '2', Net: 'NET_B', Layer: 2, Rotation: 0 }),
    pad(1100, 600, { PadNumber: '3', Net: 'NET_B', Layer: 12, Rotation: undefined })]);
  c.getState_Rotation = () => 90;
  component('R1', [pad(1200, 500)]);
  board.bboxes = { 'cmp-U1': { minX: 950, minY: 450, maxX: 1150, maxY: 650 } };
  const overview = await pcb();
  const u1 = overview.components.find(item => item.designator === 'U1');
  assert.equal(u1.rotate, 90); assert.equal(u1.primitive_id, 'cmp-U1');
  assert.equal(Object.hasOwn(u1, 'bbox'), false); assert.equal(Object.hasOwn(u1, 'pad_positions'), false);
  const inspected = plain(ExplainPcbComponentSchema().parse(await inspectComponent(await getPcb(), 'U1', 10)));
  assert.equal(inspected.rotate, 90); assert.equal(inspected.primitive_id, 'cmp-U1');
  // The origin keeps the pad positions' precision: 1000 / 500 mil are 25.4 / 12.7 mm, not 0.1 mm steps.
  assert.deepEqual([u1.x, u1.y, inspected.x, inspected.y], [25.4, 12.7, 25.4, 12.7]);
  c.getState_X = () => 800; c.getState_Y = () => 200;
  const moved = (await pcb()).components.find(item => item.designator === 'U1');
  assert.deepEqual([moved.x, moved.y], [20.32, 5.08], '800 / 200 mil read as 20.32 / 5.08 mm');
  c.getState_X = () => 1000; c.getState_Y = () => 500;
  assert.deepEqual(inspected.bbox, { left: 24.13, right: 29.21, top: 16.51, bottom: 11.43 });
  // Same-numbered pads stay separate here, unlike the membership list.
  assert.equal(inspected.pads.length, 3);
  assert.deepEqual(inspected.pad_positions, [
    { pad: '1', x: 25.4, y: 12.7, net: 'NET_A', layer: 'TOP', rotation: 90 },
    { pad: '1', x: 27.94, y: 12.7, net: 'NET_A', layer: 'TOP', rotation: 90 },
    { pad: '2', x: 25.4, y: 15.24, net: 'NET_B', layer: 'BOTTOM', rotation: 0 },
    { pad: '3', x: 27.94, y: 15.24, net: 'NET_B', layer: 'MULTI' },
  ]);
  // Through-hole pads (multi-layer) pass the strict schema and the LLM schema.
  assert.ok(ExplainPcbComponentSchema({ forLLM: true }).parse(inspected).pad_positions.some(p => p.layer === 'MULTI'));
  assert.deepEqual(inspected.nearest_components.map(item => item.designator), ['R1']);
  // Missing native details degrade to absent fields.
  board.bboxes = {};
  const r1 = plain(await inspectComponent(await getPcb(), 'R1', 1));
  assert.equal(Object.hasOwn(r1, 'bbox'), false); assert.equal(r1.pad_positions.length, 1);
  // An editor without these methods throws synchronously; the component is still returned.
  const { getPrimitivesBBox } = eda.pcb_Primitive, { getAllPinsByPrimitiveId } = eda.pcb_PrimitiveComponent;
  try {
    eda.pcb_Primitive.getPrimitivesBBox = undefined;
    eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId = () => { throw new TypeError('not a function'); };
    const bare = plain(await inspectComponent(await getPcb(), 'U1', 10));
    assert.equal(bare.primitive_id, 'cmp-U1');
    assert.equal(Object.hasOwn(bare, 'bbox'), false); assert.equal(Object.hasOwn(bare, 'pad_positions'), false);
  } finally {
    eda.pcb_Primitive.getPrimitivesBBox = getPrimitivesBBox;
    eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId = getAllPinsByPrimitiveId;
  }
});
await test('geometry dump: ids, mm, poured 10-mil units, holes by source, regions and outline', async () => {
  const source = points => ({ getSource: () => points });
  board.polylines.push(states({ PrimitiveId: 'outline-1', Layer: 11, Polygon: source([0, 0, 'L', 4000, 0, 4000, 2000, 0, 2000]) }),
    states({ PrimitiveId: 'silk-poly', Net: '', Layer: 3, LineWidth: 5, Polygon: source([0, 0, 'L', 10, 0, 10, 10]) }),
    states({ PrimitiveId: 'doc-poly', Layer: 13, LineWidth: 10, Polygon: source([4000, 4000, 'L', 4100, 4000]) }));
  const u1 = component('U1', [pad(1000, 1000, { PadNumber: '1', Net: 'NET_A', Layer: 12, Rotation: 90, Hole: ['ROUND', 12], HoleOffsetX: 2, HoleOffsetY: 0, HoleRotation: 0 }),
    pad(1100, 1000, { PadNumber: '2', Net: 'GND', Pad: ['RECT', 40, 20, 0] })]);
  u1.getState_X = () => 1050;
  board.bboxes = { 'cmp-U1': { minX: 950, minY: 950, maxX: 1150, maxY: 1050 } };
  // A bottom part whose pins are not pcb_PrimitivePad records: the hole is read in 10-mil units.
  const pin = states({ PrimitiveId: 'pin-q1', PadNumber: '1', Net: 'NET_A', Layer: 12, X: 3000, Y: 1000, Rotation: 90, Pad: ['OVAL', 30, 60], Hole: ['SLOT', 1.2, 3] });
  board.components.push({ ...states({ Designator: 'Q1', X: 3000, Y: 1000, Layer: 2, Pads: [], Rotation: 90, PrimitiveId: 'cmp-Q1' }), pins: [pin] });
  line(1000, 1000, 2000, 1000); line(2000, 1000, 2000, 1500, 15, 8); line(2000, 1500, 3000, 1000, 2);
  line(0, 1900, 4000, 1900, 3, 6);
  board.arcs.push(states({ PrimitiveId: 'arc-1', Net: 'TEST', Layer: 1, StartX: 0, StartY: 0, EndX: 100, EndY: 0, ArcAngle: 90, LineWidth: 10 }));
  via(2000, 1000); via(2000, 1500, 30);
  board.pours.push(states({ PrimitiveId: 'pour-1', Net: 'GND', Layer: 2, ComplexPolygon: source([0, 0, 'L', 4000, 0, 4000, 2000, 0, 2000]),
    PourName: 'GND_BOTTOM', PourPriority: 2, LineWidth: 8 }));
  board.poureds.push(states({ PourPrimitiveId: 'pour-1', PourFills: [{ fill: true, lineWidth: 0, path: source([10, 10, 'L', 390, 10, 390, 190, 10, 190]) },
    { fill: false, lineWidth: 2, path: source([100, 100, 'L', 120, 100]) }] }), states({ PourPrimitiveId: 'gone', PourFills: [] }));
  board.regions.push(states({ PrimitiveId: 'region-1', Layer: 1, ComplexPolygon: source([0, 0, 'L', 100, 0, 100, 100]), RuleType: [7], RegionName: 'KEEP' }));
  // A free board pad is not owned by any part.
  board.pads.push(pad(500, 500, { PrimitiveId: 'free-1', Net: 'GND', Layer: 12, Hole: ['ROUND', 40] }));

  const dump = plain(await getPcbGeometry({}));
  assert.equal(dump.format, 'pcb-geometry/1'); assert.equal(dump.units, 'mm'); assert.equal(dump.fill_ring_is_stroke_centerline, true);
  assert.deepEqual(dump.outline, [{ id: 'outline-1', sources: [[0, 0, 'L', 101.6, 0, 101.6, 50.8, 0, 50.8]] }]);
  assert.deepEqual(dump.tracks.map(t => [t.layer, t.width, t.points]), [[1, 0.254, [[25.4, 25.4], [50.8, 25.4]]], [15, 0.2032, [[50.8, 25.4], [50.8, 38.1]]], [2, 0.254, [[50.8, 38.1], [76.2, 25.4]]]]);
  assert.ok(dump.tracks.every(t => t.id.startsWith('line-') && t.net === 'TEST'));
  assert.deepEqual(dump.lines.map(l => [l.layer, l.width]), [[3, 0.1524]]);
  assert.deepEqual(dump.polylines, [{ id: 'silk-poly', net: '', layer: 3, width: 0.127, sources: [[0, 0, 'L', 0.254, 0, 0.254, 0.254]] },
    { id: 'doc-poly', net: '', layer: 13, width: 0.254, sources: [[101.6, 101.6, 'L', 104.14, 101.6]] }], 'silk and document polylines are dumped, not only the outline');
  assert.equal(dump.counts.polylines, 2);
  assert.deepEqual(dump.arcs, [{ id: 'arc-1', net: 'TEST', layer: 1, width: 0.254, start: [0, 0], end: [2.54, 0], angle: 90 }]);
  assert.deepEqual(dump.vias.map(v => [v.x, v.y, v.diameter, v.drill]), [[50.8, 25.4, 0.6096, 0.3048], [50.8, 38.1, 0.762, 0.3048]]);
  const [cu1, cq1] = dump.components;
  assert.deepEqual([cu1.id, cu1.designator, cu1.x, cu1.side, cu1.bbox], ['cmp-U1', 'U1', 26.67, 'top', { left: 24.13, right: 29.21, bottom: 24.13, top: 26.67 }]);
  assert.deepEqual(cu1.pads[0], { id: u1.pins[0].getState_PrimitiveId(), number: '1', net: 'NET_A', layer: 12, x: 25.4, y: 25.4, rotation: 90,
    shape: ['ELLIPSE', 0.508, 0.508], hole: { kind: 'ROUND', width: 0.3048, offset_x: 0.0508, offset_y: 0, rotation: 0 }, hole_diameter: 0.3048 });
  assert.deepEqual(cu1.pads[1].shape, ['RECT', 1.016, 0.508, 0]);
  assert.deepEqual([cq1.designator, cq1.side, cq1.rotation, cq1.layer], ['Q1', 'bottom', 90, 2]);
  assert.deepEqual(cq1.pads[0].hole, { kind: 'SLOT', width: 0.3048, height: 0.762 });
  assert.equal('hole_diameter' in cq1.pads[0], false);
  assert.match(dump.warnings.join('\n'), /pin record \(10-mil units\) without offsets/);
  assert.deepEqual(dump.pads.map(p => [p.id, p.hole_diameter]), [['free-1', 1.016]], 'pads owned through getAllPins are not free pads');
  assert.deepEqual(dump.pours, [{ id: 'pour-1', net: 'GND', layer: 2, name: 'GND_BOTTOM', priority: 2, line_width_native: 8,
    sources: [[0, 0, 'L', 101.6, 0, 101.6, 50.8, 0, 50.8]] }]);
  assert.deepEqual(dump.fills.map(f => [f.pour_id, f.net, f.layer, f.fill, f.line_width, f.sources]), [
    ['pour-1', 'GND', 2, true, 0, [[2.54, 2.54, 'L', 99.06, 2.54, 99.06, 48.26, 2.54, 48.26]]],
    ['pour-1', 'GND', 2, false, 0.508, [[25.4, 25.4, 'L', 30.48, 25.4]]]]);
  assert.match(dump.warnings.join('\n'), /poured fill of unknown pour gone/);
  assert.deepEqual(dump.regions, [{ id: 'region-1', layer: 1, name: 'KEEP', rule_types: [7], sources: [[0, 0, 'L', 2.54, 0, 2.54, 2.54]] }]);
  assert.deepEqual(dump.layers, { 1: 'TOP', 2: 'BOTTOM', 3: 'TOP_SILKSCREEN', 11: 'BOARD_OUTLINE', 12: 'MULTI', 13: 'DOCUMENT', 15: 'INNER_1' });
  assert.equal(dump.counts.components_read, 2); assert.equal(dump.counts.tracks, 3);

  // The window is applied before the per-part calls: a far part costs no bbox or pin read.
  component('FAR', [pad(100000, 100000, { Net: 'FAR' })]);
  // A part whose origin is more than 10 mm outside the window but whose pad is inside it:
  // it is not read, and its pad is owned through the part's state pads, not a free pad.
  const wide = component('WIDE', [pad(1000, 900, { Net: 'NET_B' })]);
  wide.getState_X = () => 3000; wide.getState_Y = () => 3000;
  board.bboxCalls.length = 0; board.pinCalls.length = 0;
  // The bridge adds transport fields to the request body; they are not part of the filter.
  const windowed = plain(await getPcbGeometry({ bbox: { x: 20, y: 20, width: 10, height: 10 }, id: 'request-1',
    __easyedaCopilotDeadlineAt: 1, __easyedaCopilotDocumentUuid: 'pcb-fixture', __easyedaCopilotTargetDocumentUuid: 'pcb-fixture' }));
  assert.deepEqual(windowed.filter, { bbox: { x: 20, y: 20, width: 10, height: 10 } });
  assert.deepEqual(board.bboxCalls, ['cmp-U1']); assert.deepEqual(board.pinCalls, ['cmp-U1']);
  assert.deepEqual(windowed.components.map(c => c.designator), ['U1']);
  assert.deepEqual(windowed.tracks.length, 1, 'only the track that reaches the window');
  assert.equal(windowed.counts.components_on_board, 4); assert.equal(windowed.counts.components_read, 1);
  assert.equal(windowed.outline.length, 1, 'the outline is always kept');
  assert.deepEqual(windowed.polylines, [], 'polylines outside the window are left out');
  assert.deepEqual(windowed.pads, [], 'the unread part pad is owned through its state pads, not a free pad');
  assert.match(windowed.warnings.join('\n'), /1 pad\(s\) in the window belong to parts whose origin is more than 10 mm outside it/);
  assert.equal(dump.warnings.some(w => /in the window/.test(w)), false, 'no window, no unread parts');
  const otherNet = plain(await getPcbGeometry({ bbox: { x: 20, y: 20, width: 10, height: 10 }, nets: ['GND'] }));
  assert.equal(otherNet.warnings.some(w => /in the window/.test(w)), false, 'an unread pad the filter would drop is not counted');

  // Layer and net filters.
  const bottom = plain(await getPcbGeometry({ layers: [2] }));
  assert.deepEqual(bottom.filter, { layers: [2] });
  assert.deepEqual(bottom.tracks.map(t => t.layer), [2]);
  assert.deepEqual(bottom.lines, []); assert.deepEqual(bottom.polylines, []); assert.deepEqual(bottom.arcs, []); assert.equal(bottom.vias.length, 2, 'vias span every copper layer');
  assert.deepEqual(bottom.pours.map(p => p.id), ['pour-1']); assert.deepEqual(bottom.regions, []);
  assert.deepEqual(bottom.components.find(c => c.designator === 'U1').pads.map(p => p.layer), [12], 'multi-layer pads stay with a copper layer');
  const gnd = plain(await getPcbGeometry({ nets: ['GND'] }));
  assert.deepEqual(gnd.tracks, []); assert.deepEqual(gnd.vias, []); assert.deepEqual(gnd.polylines, [], 'net-less polylines go under a net filter');
  assert.deepEqual(gnd.components.map(c => [c.designator, c.pads.map(p => p.number)]), [['U1', ['2']]]);
  assert.deepEqual(gnd.fills.length, 2); assert.equal(gnd.regions.length, 1, 'regions are kept under a net filter');
});
await test('geometry dump: a failed native read leaves its section empty with a warning, not a clean board', async () => {
  component('U1', [pad(1000, 1000)]);
  line(1000, 1000, 2000, 1000);
  board.pours.push(states({ PrimitiveId: 'pour-1', Net: 'GND', Layer: 2, ComplexPolygon: { getSource: () => [0, 0, 'L', 100, 0, 100, 100] } }));
  board.poureds.push(states({ PourPrimitiveId: 'pour-1', PourFills: [{ fill: true, lineWidth: 0, path: { getSource: () => [0, 0, 'L', 10, 0, 10, 10] } }] }));
  assert.deepEqual(plain(await getPcbGeometry({})).warnings, []);

  board.lineError = true;
  const { pcb_PrimitivePour, pcb_PrimitiveFill, pcb_PrimitiveComponent } = eda;
  try {
    eda.pcb_PrimitivePour = { getAll: async () => { throw new Error('pour read failed'); } };
    eda.pcb_PrimitiveFill = undefined; // An editor without the class: the read throws synchronously.
    const dump = plain(await getPcbGeometry({}));
    assert.equal(dump.counts.tracks, 0); assert.equal(dump.counts.pours, 0); assert.equal(dump.counts.fills, 0);
    const text = dump.warnings.join('\n');
    assert.match(text, /pcb_PrimitiveLine\.getAll\(\) failed \(native line read failed\): tracks and lines are empty/);
    assert.match(text, /pcb_PrimitivePour\.getAll\(\) failed \(pour read failed\): pours are empty and poured fills are left out/);
    assert.match(text, /pcb_PrimitiveFill\.getAll\(\) failed .*explicit fills are empty/);
    assert.doesNotMatch(text, /unknown pour/, 'no per-fill warnings when the pours are not read');

    board.lineError = false;
    eda.pcb_PrimitivePour = pcb_PrimitivePour;
    eda.pcb_PrimitiveComponent = { getAll: pcb_PrimitiveComponent.getAll, getAllPinsByPrimitiveId: async () => { throw new Error('busy'); } };
    const pinless = plain(await getPcbGeometry({}));
    assert.deepEqual(pinless.components.map(c => [c.designator, c.pads.length]), [['U1', 0]]);
    assert.match(pinless.warnings.join('\n'), /pins of U1 could not be read: that part has no pads in the dump/);
  } finally {
    board.lineError = false;
    Object.assign(eda, { pcb_PrimitivePour, pcb_PrimitiveFill, pcb_PrimitiveComponent });
  }
});
console.log('PCB inspection checks passed (' + checks + ').');
