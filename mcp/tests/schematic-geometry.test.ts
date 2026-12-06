import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bridge } from '../src/bridge';
import { registerCircuitTools } from '../src/tools/circuit';
import { schematicRequest } from '../src/utils/schematic-request';

test('get_schematic options pick the extension event', () => {
    // Only this read asks for the geometry fallback; extract, beautify and make_pcb_layout send no such flag.
    assert.deepEqual(schematicRequest({}), { kind: 'netlist', event: 'get-schematic', body: { geometry_fallback: true } });
    assert.deepEqual(schematicRequest({ get_full_schematic: true }), { kind: 'netlist', event: 'get-multi-page-schematic', body: { geometry_fallback: true } });
    assert.deepEqual(schematicRequest({ include_geometry: true }), { kind: 'scene', event: 'get-schematic-scene', body: {} });
    assert.deepEqual(schematicRequest({ include_geometry: true, region: { x0: 50, y0: 40, x1: 10, y1: 20 } }), {
        kind: 'scene', event: 'get-schematic-scene', body: { region: { x0: 10, y0: 20, x1: 50, y1: 40 } },
    });
    assert.throws(() => schematicRequest({ include_geometry: true, get_full_schematic: true }), /current page only/);
    assert.throws(() => schematicRequest({ region: { x0: 0, y0: 0, x1: 1, y1: 1 } }), /include_geometry/);
});

type Handler = (args: unknown, extra: { signal: AbortSignal }) => Promise<{ content: { type: string; text: string }[] }>;

function getSchematicTool(responses: Record<string, unknown>) {
    const requests: { event: string; body: unknown }[] = [];
    const bridge = {
        getVersionWarning: async () => undefined,
        requestEasyEda: async (event: string, body?: unknown) => {
            requests.push({ event, body });
            return responses[event];
        },
    } as unknown as Bridge;
    let tool: { schema: { parse(value: unknown): unknown }; handler: Handler } | undefined;
    const server = {
        registerTool: (name: string, definition: { inputSchema: { parse(value: unknown): unknown } }, handler: Handler) => {
            if (name === 'get_schematic') tool = { schema: definition.inputSchema, handler };
        },
    };
    registerCircuitTools(server as never, bridge);
    assert.ok(tool, 'get_schematic is registered');
    const call = async (args: unknown) => {
        const result = await tool!.handler(tool!.schema.parse(args), { signal: new AbortController().signal });
        return JSON.parse(result.content[0].text);
    };
    return { call, requests, schema: tool.schema };
}

test('get_schematic output is unchanged without include_geometry', async () => {
    const circuit = { components: [{ designator: 'R1', pins: [], value: '10k', part_uuid: null, pos: { x: 1, y: 2, rotate: 0, mirror: false } }] };
    const { call, requests } = getSchematicTool({ 'get-schematic': circuit });
    assert.deepEqual(await call({}), { components: [{ designator: 'R1', pins: [], value: '10k', part_uuid: null }] });
    assert.deepEqual(requests, [{ event: 'get-schematic', body: { geometry_fallback: true } }]);
    // When the extension took the nets from geometry, its warnings reach the caller.
    const fallback = { ...circuit, warnings: ['netlist export failed (x); pin nets come from this page\'s wires'] };
    const { call: callFallback } = getSchematicTool({ 'get-schematic': fallback });
    assert.deepEqual((await callFallback({})).warnings, fallback.warnings);
});

test('include_geometry returns the scene as is and passes the region', async () => {
    const scene = {
        version: 1, parts: [], wires: [{ id: 'w1', points: [[0, 0], [10, 0]] }], netSymbols: [], texts: [],
        region: { x0: 0, y0: 0, x1: 20, y1: 20 },
    };
    const { call, requests, schema } = getSchematicTool({ 'get-schematic-scene': scene });
    assert.deepEqual(await call({ include_geometry: true, region: { x0: 20, y0: 20, x1: 0, y1: 0 } }), scene);
    assert.deepEqual(requests, [{ event: 'get-schematic-scene', body: { region: { x0: 0, y0: 0, x1: 20, y1: 20 } } }]);
    assert.throws(() => schema.parse({ include_geometry: true, region: { x0: 0, y0: 0, x1: 'a', y1: 1 } }));
    await assert.rejects(call({ include_geometry: true, get_full_schematic: true }), /current page only/);
});
