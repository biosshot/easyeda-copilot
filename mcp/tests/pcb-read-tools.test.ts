import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rm, stat } from 'node:fs/promises';
import { DRC_ROW_COLUMNS } from '@copilot/shared/types/pcb/explain';
import type { Bridge } from '../src/bridge';
import { currentTarget } from '../src/operations/cancellation';
import { documentRequestBody, EXPECTED_DOCUMENT_FIELD, TARGET_DOCUMENT_FIELD } from '../src/operations/document-target';
import { registerDrcTools } from '../src/tools/drc';
import { registerPcbTools } from '../src/tools/pcb';
import { NO_OUTLINE_NOTE } from '../src/tools/pcb/pcb-preview';

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
type Handler = (args: unknown, extra: { signal: AbortSignal }) => Promise<ToolResult>;
type Tool = { description: string; schema: { parse(value: unknown): unknown }; handler: Handler };

/** Registers the PCB read tools against a fake bridge that builds request bodies like the real one. */
function pcbReadTools(responses: Record<string, unknown> = {}, pin?: string) {
    const requests: { event: string; body: Record<string, unknown> }[] = [];
    const bridge = {
        getVersionWarning: async () => undefined,
        getPinnedDocumentUuid: () => pin,
        requestEasyEda: async (event: string, body: Record<string, unknown> = {}) => {
            requests.push({ event, body: documentRequestBody(body, currentTarget()) });
            const response = responses[event];
            return typeof response === 'function' ? response(body) : response ?? {};
        },
    } as unknown as Bridge;
    const tools = new Map<string, Tool>();
    const server = {
        registerTool: (name: string, definition: { description: string; inputSchema: Tool['schema'] }, handler: Handler) => {
            tools.set(name, { description: definition.description, schema: definition.inputSchema, handler });
        },
    };
    registerDrcTools(server as never, bridge);
    registerPcbTools(server as never, bridge);
    const call = async (name: string, args: unknown = {}) => {
        const tool = tools.get(name);
        assert.ok(tool, name + ' is registered');
        return tool.handler(tool.schema.parse(args), { signal: new AbortController().signal });
    };
    return { tools, call, requests };
}

const PCB_READ_TOOLS: Array<[string, Record<string, unknown>]> = [
    ['get_pcb_drc_rules', {}],
    ['check_pcb_drc', {}],
    ['inspect_net', { net: 'NET_A' }],
    ['inspect_component', { designator: 'R1' }],
    ['get_current_pcb', {}],
    ['get_pcb_stack_layers', {}],
    ['preview_pcb', {}],
];

test('PCB read tools send an explicit document_uuid as both target and expected document', async () => {
    for (const [name, args] of PCB_READ_TOOLS) {
        const { call, requests } = pcbReadTools({}, 'pinned-page');
        await call(name, { ...args, document_uuid: 'pcb-1' }).catch(() => undefined);
        assert.ok(requests.length > 0, name + ' reached the bridge');
        for (const request of requests) {
            assert.equal(request.body[TARGET_DOCUMENT_FIELD], 'pcb-1', name);
            assert.equal(request.body[EXPECTED_DOCUMENT_FIELD], 'pcb-1', name);
            assert.equal('document_uuid' in request.body, false, name);
        }
    }
});

test('PCB read tools ignore a pinned schematic page and leave the body unchanged without document_uuid', async () => {
    for (const pin of ['pinned-page', undefined]) {
        for (const [name, args] of PCB_READ_TOOLS) {
            const { call, requests } = pcbReadTools({}, pin);
            await call(name, args).catch(() => undefined);
            assert.ok(requests.length > 0, name + ' reached the bridge');
            for (const request of requests) {
                assert.equal(TARGET_DOCUMENT_FIELD in request.body, false, name);
                assert.equal(EXPECTED_DOCUMENT_FIELD in request.body, false, name);
            }
        }
    }
});

test('PCB read tool descriptions name document_uuid instead of only asking to open the PCB', () => {
    const { tools } = pcbReadTools();
    for (const name of [...PCB_READ_TOOLS.map(([tool]) => tool), 'preview_pcb']) {
        const description = tools.get(name)!.description;
        assert.match(description, /document_uuid/, name);
        assert.doesNotMatch(description, /Open the target PCB document first/, name);
    }
});

test('check_pcb_drc passes bbox and writes every row to a file only when asked', async () => {
    const rows = [['Clearance Error', 'Track', '(NET_A): R1_1', '', 1, 2, 'TOP', '', '', 'a1'], ['Clearance Error', '', '', '', null, null, '', '', '', '']];
    const categories = [{ name: 'Clearance Error', violation_count: 2, list: [] }];
    const done = { status: 'done', started_at: '1970-01-01T00:00:00.000Z', elapsed_ms: 5 };
    const { call, requests } = pcbReadTools({ 'check-pcb-drc': (body: Record<string, unknown>) => ({ ...done, categories, ...(body.rows ? { rows } : {}) }) });
    const plain = JSON.parse((await call('check_pcb_drc', { limit: 5 })).content[0].text);
    assert.deepEqual(plain, { ...done, categories });
    assert.deepEqual(requests[0].body, { limit: 5, wait_ms: 45_000 });

    const bbox = { x: 0, y: 0, width: 10, height: 5 };
    const withFile = JSON.parse((await call('check_pcb_drc', { bbox, all_rows_file: true, wait_s: 10 })).content[0].text);
    assert.deepEqual(requests[1].body, { limit: 24, wait_ms: 10_000, bbox, rows: true });
    assert.deepEqual(withFile.categories, categories);
    assert.equal('rows' in withFile, false);
    assert.equal(withFile.all_rows_file.rows, 2);
    const saved = JSON.parse(await readFile(withFile.all_rows_file.path, 'utf8'));
    assert.deepEqual(saved.rows, rows);
    assert.deepEqual(saved.columns, DRC_ROW_COLUMNS);
    await rm(withFile.all_rows_file.path);
});

test('check_pcb_drc passes a running or aborted run through and writes no file for it', async () => {
    const running = { status: 'running', started_at: '1970-01-01T00:00:00.000Z', elapsed_ms: 45_000, hint: 'call again' };
    const { call } = pcbReadTools({ 'check-pcb-drc': running });
    assert.deepEqual(JSON.parse((await call('check_pcb_drc', { all_rows_file: true })).content[0].text), running);
    const { tools } = pcbReadTools();
    assert.throws(() => tools.get('check_pcb_drc')!.schema.parse({ wait_s: 121 }));
    assert.match(tools.get('check_pcb_drc')!.description, /sync_current_document/);
});

test('check_schematic_drc is a schematic read: it follows document_uuid or the pin and passes the result through', async () => {
    const summary = { status: 'warnings', counts: { warn: 2 }, note: 'counts only' };
    for (const [pin, args, target] of [[undefined, {}, undefined], ['pinned-page', {}, 'pinned-page'], ['pinned-page', { document_uuid: 'page-2' }, 'page-2']] as const) {
        const { call, requests } = pcbReadTools({ 'check-schematic-drc': summary }, pin);
        assert.deepEqual(JSON.parse((await call('check_schematic_drc', args)).content[0].text), summary);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].event, 'check-schematic-drc');
        assert.equal(requests[0].body.limit, 24);
        assert.equal(requests[0].body[TARGET_DOCUMENT_FIELD], target);
        assert.equal('document_uuid' in requests[0].body, false);
    }
    const { tools } = pcbReadTools();
    const description = tools.get('check_schematic_drc')!.description;
    assert.match(description, /whole project/);
    assert.match(description, /no messages or positions/);
    assert.match(description, /does not prove every flag or port is connected/);
    assert.match(description, /"unknown"/);
    assert.match(description, /never a pass/);
    assert.match(description, /linked PCB/);
    assert.throws(() => tools.get('check_schematic_drc')!.schema.parse({ limit: 0 }));
});

test('check_pcb_drc description warns about stale results and names the recovery', () => {
    const description = pcbReadTools().tools.get('check_pcb_drc')!.description;
    assert.match(description, /re-run after sync_current_document/);
    assert.match(description, /ratline end/);
    assert.match(description, /rebuild every pour the vias cross/);
});

test('preview_pcb renders a PCB without a board outline and says how it was framed', async () => {
    const raw = { components: [], pads: [], arcs: [], vias: [], polygons: [],
        tracks: [{ x1: 2, y1: 2, x2: 8, y2: 4, width: 0.25, layer: 'TOP', net: 'NET_A' }] };
    const { call } = pcbReadTools({ 'get-pcb-raw': raw });
    const result = JSON.parse((await call('preview_pcb', {})).content[0].text);
    assert.ok((await stat(result.image_path)).size > 0);
    assert.ok(result.notes.includes(NO_OUTLINE_NOTE));
    await rm(result.image_path);

    const withBoard = pcbReadTools({ 'get-pcb-raw': { ...raw, board: { polygon: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 6 }] } } });
    const framed = JSON.parse((await withBoard.call('preview_pcb', {})).content[0].text);
    assert.equal(framed.notes.includes(NO_OUTLINE_NOTE), false);
    await rm(framed.image_path);
});

test('get_current_pcb include_geometry writes the dump to a file and returns counts', async () => {
    const dump = {
        format: 'pcb-geometry/1', units: 'mm', fill_ring_is_stroke_centerline: true, filter: {}, layers: { 1: 'TOP' },
        tracks: [{ id: 't1', net: 'N', layer: 1, width: 0.2, points: [[0, 0], [1, 0]] }], counts: { tracks: 1 }, warnings: [],
    };
    const { call, requests } = pcbReadTools({ 'get-pcb-geometry': dump });
    const result = await call('get_current_pcb', { include_geometry: true, bbox: { x: 0, y: 0, width: 10, height: 5 }, layers: ['TOP', 'INNER_2', 1], nets: ['N'] });
    assert.equal(result.isError, undefined);
    assert.deepEqual(requests.map(r => r.event), ['get-pcb-geometry']);
    assert.deepEqual(requests[0].body, { bbox: { x: 0, y: 0, width: 10, height: 5 }, layers: [1, 16], nets: ['N'] });
    const reply = JSON.parse(result.content[0].text);
    assert.deepEqual(reply.counts, { tracks: 1 });
    assert.equal(reply.fill_ring_is_stroke_centerline, true);
    assert.equal('warnings' in reply, false);
    assert.deepEqual(JSON.parse(await readFile(reply.saved_to, 'utf8')), dump);
    await rm(reply.saved_to);

    await assert.rejects(call('get_current_pcb', { include_geometry: true, layers: ['NOPE'] }), /Unknown layer "NOPE"/);
    const without = pcbReadTools({ 'get-pcb': { components: [] } });
    await assert.rejects(without.call('get_current_pcb', { nets: ['N'] }), /need include_geometry/);
    assert.deepEqual(without.requests, []);
});
