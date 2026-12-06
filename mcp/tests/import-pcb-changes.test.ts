import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bridge } from '../src/bridge';
import { registerPcbTools } from '../src/tools/pcb';

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };
type Handler = (args: unknown, extra: { signal: AbortSignal }) => Promise<ToolResult>;
type Tool = { schema: { parse(value: unknown): unknown }; handler: Handler };

function importTool(reply: unknown) {
    const requests: { event: string; body: Record<string, unknown> }[] = [];
    const bridge = {
        getVersionWarning: async () => undefined,
        getPinnedDocumentUuid: () => undefined,
        requestEasyEda: async (event: string, body: Record<string, unknown> = {}) => {
            requests.push({ event, body });
            return reply;
        },
    } as unknown as Bridge;
    const tools = new Map<string, Tool>();
    const server = {
        registerTool: (name: string, definition: { inputSchema: Tool['schema'] }, handler: Handler) => {
            tools.set(name, { schema: definition.inputSchema, handler });
        },
    };
    registerPcbTools(server as never, bridge);
    const tool = tools.get('import_pcb_changes')!;
    const call = async (args: unknown) => {
        const result = await tool.handler(tool.schema.parse(args), { signal: new AbortController().signal });
        return { result, body: JSON.parse(result.content[0].text) };
    };
    return { call, requests };
}

const DRY = { status: 'dry_run', count: 1, changes: ['C1|Add Component|C1|-|C1|true'], verdict: 'would_apply', reasons: [], notes: [] };

test('without dry_run the request body is unchanged', async () => {
    const { call, requests } = importTool({ success: true });
    await call({ schematic_uuid: 'sch-1' });
    assert.deepEqual(requests, [{ event: 'import-pcb-changes', body: { schematicUuid: 'sch-1' } }]);
});

test('dry_run sends its limits and returns the rows', async () => {
    const { call, requests } = importTool(DRY);
    const { body } = await call({ dry_run: true, allow: ['\\|Add Component\\|'], expect_count: 1 });
    assert.deepEqual(requests[0].body, { schematicUuid: undefined, dryRun: true, allow: ['\\|Add Component\\|'], expectCount: 1 });
    assert.equal(body.verdict, 'would_apply');
    assert.equal(body.count, 1);
});

test('allow or expect_count without dry_run is refused before the editor is asked', async () => {
    const { call, requests } = importTool(DRY);
    await assert.rejects(call({ allow: ['^Net'] }), /pass dry_run: true/);
    await assert.rejects(call({ expect_count: 2 }), /pass dry_run: true/);
    assert.equal(requests.length, 0);
});

test('unknown keys are refused, so a misspelt dry_run never opens a real import', async () => {
    const { call, requests } = importTool(DRY);
    for (const args of [{ dryRun: true }, { dryrun: true }, { apply: true }, { dry_run: true, extra: 1 }]) {
        await assert.rejects(call(args), /unrecognized|unknown/i, JSON.stringify(args));
    }
    assert.equal(requests.length, 0);
});

test('a bad allow pattern is refused before the editor is asked', async () => {
    const { call, requests } = importTool(DRY);
    await assert.rejects(call({ dry_run: true, allow: ['('] }), /not a valid regular expression/);
    assert.equal(requests.length, 0);
});

test('an extension without dry-run support is reported, not taken for a dry run', async () => {
    const { call } = importTool({ success: true, message: 'the import dialog window opens' });
    const { body } = await call({ dry_run: true });
    assert.equal(body.status, 'unsupported');
    assert.match(body.notes[0], /Click Cancel in EasyEDA/);
});

test('auto_apply is passed on only when given', async () => {
    const { call, requests } = importTool({ success: true, applied: true });
    await call({ schematic_uuid: 'sch-1', auto_apply: true });
    await call({ schematic_uuid: 'sch-1', auto_apply: false });
    assert.deepEqual(requests.map(request => request.body), [
        { schematicUuid: 'sch-1', autoApply: true },
        { schematicUuid: 'sch-1', autoApply: false },
    ]);
});

test('dry_run with auto_apply is refused before the editor is asked', async () => {
    const { call, requests } = importTool(DRY);
    await assert.rejects(call({ dry_run: true, auto_apply: true }), /cannot be combined/);
    assert.equal(requests.length, 0);
    await call({ dry_run: true, auto_apply: false });
    assert.equal(requests[0].body.autoApply, undefined, 'a dry run never sends autoApply');
});
