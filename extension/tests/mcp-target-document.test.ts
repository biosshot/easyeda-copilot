import assert from 'node:assert/strict';
import test from 'node:test';
import { assertMcpDocumentContext } from '../src/eda/mcp-document-context.ts';
import { MCP_TARGET_DOCUMENT_FIELD, withMcpTargetDocument } from '../src/eda/mcp-target-document.ts';

const SCH = 1;
const PCB = 3;

const globals = globalThis as typeof globalThis & { eda: unknown; EDMT_EditorDocumentType: unknown; ESYS_LogType: unknown };
globals.EDMT_EditorDocumentType = { SCHEMATIC_PAGE: SCH, PCB };
globals.ESYS_LogType = { WARNING: 'warning' };

type Editor = { current?: string; calls: string[]; logs: string[] };

/** Fake editor: documents by UUID; `stuck` UUIDs open a tab but never become current. */
function useEditor(options: { current?: string; documents: Record<string, number>; stuck?: string[]; failOpen?: string[] }): Editor {
    const editor: Editor = { current: options.current, calls: [], logs: [] };
    const info = (uuid?: string) => uuid ? { uuid, tabId: `tab-${uuid}`, documentType: options.documents[uuid] } : undefined;
    globals.eda = {
        dmt_SelectControl: { getCurrentDocumentInfo: async () => info(editor.current) },
        dmt_EditorControl: {
            openDocument: async (uuid: string) => {
                editor.calls.push(`open:${uuid}`);
                if (options.failOpen?.includes(uuid) || !(uuid in options.documents)) return undefined;
                if (!options.stuck?.includes(uuid)) editor.current = uuid;
                return `tab-${uuid}`;
            },
            activateDocument: async (tabId: string) => {
                editor.calls.push(`activate:${tabId}`);
                const uuid = tabId.replace(/^tab-/, '');
                if (!(uuid in options.documents)) return false;
                editor.current = uuid;
                return true;
            },
        },
        sys_Log: { add: (message: string) => editor.logs.push(message) },
    };
    return editor;
}

const fast = { settleMs: 0, restoreSettleMs: 0, pollMs: 1, switchTimeoutMs: 20, delay: (ms: number) => new Promise<void>(r => setTimeout(r, ms)) };
const currentUuid = async () => (await (globals.eda as any).dmt_SelectControl.getCurrentDocumentInfo())?.uuid;

test('without the field the command runs on the active tab untouched', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, 'page-B': SCH } });
    const seen = await withMcpTargetDocument('get-schematic', {}, undefined, currentUuid, fast);
    assert.equal(seen, 'page-A');
    assert.deepEqual(editor.calls, []);
});

test('an already-active target runs without switching', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH } });
    const seen = await withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'page-A' }, undefined, currentUuid, fast);
    assert.equal(seen, 'page-A');
    assert.deepEqual(editor.calls, []);
});

test('a background execute_js on another tab is refused before switching; on the active tab it runs', async () => {
    const editor = useEditor({ current: 'pcb-A', documents: { 'pcb-A': PCB, 'pcb-B': PCB } });
    let ran = false;
    await assert.rejects(
        withMcpTargetDocument('execute-js', { [MCP_TARGET_DOCUMENT_FIELD]: 'pcb-B', detach: true }, undefined, async () => { ran = true; }, fast),
        /Background execute_js runs on the active tab only: open pcb-B with open_document first/,
    );
    assert.equal(ran, false);
    assert.deepEqual(editor.calls, []);
    assert.equal(await withMcpTargetDocument('execute-js', { [MCP_TARGET_DOCUMENT_FIELD]: 'pcb-A', detach: true }, undefined, currentUuid, fast), 'pcb-A');
    assert.deepEqual(editor.calls, []);
});

test('switches to the target, runs, and returns to the original tab', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, 'page-B': SCH } });
    const seen = await withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'page-B' }, undefined, currentUuid, fast);
    assert.equal(seen, 'page-B');
    assert.equal(editor.current, 'page-A');
    assert.deepEqual(editor.calls, ['open:page-B', 'activate:tab-page-A']);
});

test('returns to the original tab when the command fails', async () => {
    const editor = useEditor({ current: 'board', documents: { board: PCB, 'page-B': SCH } });
    await assert.rejects(
        withMcpTargetDocument('execute-js', { [MCP_TARGET_DOCUMENT_FIELD]: 'page-B' }, undefined, async () => {
            throw new Error('script failed');
        }, fast),
        { message: 'script failed' },
    );
    assert.equal(editor.current, 'board');
});

test('rejects a target of the wrong document type before running and restores', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, board: PCB } });
    let ran = false;
    await assert.rejects(
        withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'board' }, undefined, async () => { ran = true; }, fast),
        { message: 'Target document board is a PCB; get-schematic needs a schematic page.' },
    );
    assert.equal(ran, false);
    assert.equal(editor.current, 'page-A');
});

test('wrong type is also reported when the target is already active', async () => {
    useEditor({ current: 'board', documents: { board: PCB } });
    await assert.rejects(
        withMcpTargetDocument('assemble-circuit', { [MCP_TARGET_DOCUMENT_FIELD]: 'board' }, undefined, async () => undefined, fast),
        /board is a PCB; assemble-circuit needs a schematic page/,
    );
});

test('PCB read events addressed to a schematic page fail with the needs-a-PCB message and restore', async () => {
    for (const event of ['check-pcb-drc', 'inspect-net', 'get-pcb-raw', 'get-pcb-stack-layers']) {
        const editor = useEditor({ current: 'board', documents: { board: PCB, 'page-A': SCH } });
        await assert.rejects(
            withMcpTargetDocument(event, { [MCP_TARGET_DOCUMENT_FIELD]: 'page-A' }, undefined, async () => undefined, fast),
            { message: `Target document page-A is a schematic page; ${event} needs a PCB.` },
        );
        assert.equal(editor.current, 'board');
    }
});

test('a target that cannot be opened fails clearly', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH } });
    await assert.rejects(
        withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'missing' }, undefined, async () => undefined, fast),
        /Cannot open target document missing/,
    );
    assert.equal(editor.current, 'page-A');
});

test('a target that never becomes active times out and restores', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, schematic: 0 }, stuck: ['schematic'] });
    await assert.rejects(
        withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'schematic' }, undefined, async () => undefined, fast),
        /did not become active within 20 ms \(active: page-A\)/,
    );
    assert.equal(editor.current, 'page-A');
});

test('falls back to openDocument when the original tab cannot be activated', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, 'page-B': SCH } });
    (globals.eda as any).dmt_EditorControl.activateDocument = async () => false;
    await withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'page-B' }, undefined, async () => undefined, fast);
    assert.deepEqual(editor.calls, ['open:page-B', 'open:page-A']);
    assert.equal(editor.current, 'page-A');
});

test('a stopped command leaves the editor on the target instead of moving it under the next command', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, 'page-B': SCH } });
    const controller = new AbortController();
    await withMcpTargetDocument('execute-js', { [MCP_TARGET_DOCUMENT_FIELD]: 'page-B' }, controller.signal, async () => {
        controller.abort(new Error('timeout'));
    }, fast);
    assert.equal(editor.current, 'page-B');
    assert.match(editor.logs.join('\n'), /left on the target/);
});

test('a failing restore is logged and does not hide the command result', async () => {
    const editor = useEditor({ current: 'page-A', documents: { 'page-A': SCH, 'page-B': SCH } });
    (globals.eda as any).dmt_EditorControl.activateDocument = async () => { throw new Error('tab gone'); };
    (globals.eda as any).dmt_EditorControl.openDocument = async (uuid: string) => {
        if (uuid === 'page-A') throw new Error('cannot reopen');
        editor.current = uuid;
        return `tab-${uuid}`;
    };
    assert.equal(await withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: 'page-B' }, undefined, async () => 'ok', fast), 'ok');
    assert.match(editor.logs.join('\n'), /failed to return to page-A: cannot reopen/);
});

test('a managed-operation pin on the addressed document passes after the switch', async () => {
    useEditor({ current: 'page-A', documents: { 'page-A': SCH, 'page-B': SCH } });
    const body = { [MCP_TARGET_DOCUMENT_FIELD]: 'page-B', __easyedaCopilotDocumentUuid: 'page-B' };
    await assert.rejects(assertMcpDocumentContext('assemble-circuit', body), /target document changed/);
    await withMcpTargetDocument('assemble-circuit', body, undefined, () => assertMcpDocumentContext('assemble-circuit', body), fast);
});

test('rejects an empty target UUID', async () => {
    useEditor({ current: 'page-A', documents: { 'page-A': SCH } });
    await assert.rejects(
        withMcpTargetDocument('get-schematic', { [MCP_TARGET_DOCUMENT_FIELD]: ' ' }, undefined, async () => undefined, fast),
        /non-empty string/,
    );
});
