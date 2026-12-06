import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { CheckpointScopes } from '../src/eda/checkpoint-scopes';
import { executeJsRuns } from '../src/eda/execute-js-runs';
import { EXECUTE_JS_REPLY_MARGIN_MS } from '@copilot/shared/types/execute-js';
import { withTimeout } from '../src/timeout';
import { withMcpTargetDocument } from '../src/eda/mcp-target-document';
import { shortDelay } from '../src/eda/editor-timers';

const src = join(__dirname, '../src');
const extensionVersion = JSON.parse(readFileSync(join(__dirname, '../extension.json'), 'utf8')).version;
const runtime = buildSync({
    stdin: {
        contents: readFileSync(join(src, 'mcp-client.ts'), 'utf8')
            + '\nexport const testQueue = { state, queue: mcpCommandQueue, run: handleQueuedMcpMessage, enqueue: enqueueMcpCommand, cancel: cancelMcpCommand, refreshMetadata: refreshEasyEdaMetadata, connect: tryConnectMcp, stop: stopMcpScan };',
        loader: 'ts', resolveDir: src,
    },
    bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['./eda/*', '@copilot/shared/types/eda', 'p-queue'],
}).outputFiles[0].text;

function fixture(
    save: () => Promise<string | null>,
    assembleBoard = async () => {},
    getCurrentProjectInfo = async () => ({ friendlyName: 'Fixture project' }),
    abortController: unknown = AbortController,
    sysEnvironment: unknown = {},
) {
    const replies: any[] = [];
    const events: any[] = [];
    const module = { exports: {} as any };
    let receive: ((event: { data: string }) => Promise<void>) | undefined;
    runInNewContext(runtime, {
        module, exports: module.exports, setTimeout, clearTimeout, setInterval, clearInterval, AbortController: abortController,
        ESCH_PrimitiveComponentType: {}, ESYS_LogType: {},
        eda: {
            sys_Environment: sysEnvironment,
            sys_Log: { add() {} },
            sys_Message: { showToastMessage() {} },
            sys_WebSocket: { close() {}, register(_id: string, _url: string, callback: typeof receive) { receive = callback; }, send(_id: string, value: string) {
                const message = JSON.parse(value);
                const body = JSON.parse(message.body);
                events.push({ event: message.event, body });
                replies.push(body);
            } },
            dmt_Project: { getCurrentProjectInfo },
        },
        require(id: string) {
            if (id === './eda/checkpoint-scopes') return { CheckpointScopes };
            if (id === './eda/execute-js-runs') return { executeJsRuns };
            if (id === './eda/checkpointer') return { checkpointer: { save } };
            if (id === './eda/pcb-assemble') return { assembleBoard };
            if (id === './eda/utils') return { withTimeout };
            if (id === './eda/mcp-document-context') return { assertMcpDocumentContext: async () => {} };
            if (id === './eda/mcp-target-document') return { withMcpTargetDocument };
            if (id === './eda/editor-timers') return { shortDelay };
            return {};
        },
    });
    const { state, queue, enqueue: submit, cancel, refreshMetadata, connect, stop } = module.exports.testQueue;
    state.isRegistered = true;
    const enqueue = (id: string, deadline = Date.now() + 1000, event = 'checkpoint-save', body = {}) => submit({
        event, body: JSON.stringify({ ...body, id, __easyedaCopilotDeadlineAt: deadline }),
    }, state.connectionEpoch);
    return {
        enqueue, replies, events, state, queue, refreshMetadata,
        cancel: (id: string) => cancel({ body: JSON.stringify({ id }) }),
        async receive(message: unknown) {
            state.isRegistered = false;
            state.isScanEnabled = true;
            connect();
            state.isRegistered = true;
            try { await receive!({ data: JSON.stringify(message) }); }
            finally { stop(false); }
        },
    };
}

test('transport immediately replies when a command fails before entering the queue', async () => {
    let executed = false;
    const broken = fixture(async () => { executed = true; return 'checkpoint'; }, undefined, undefined, null);
    await broken.receive({ event: 'checkpoint-save', body: JSON.stringify({ id: 'missing-controller' }) });
    assert.equal(executed, false);
    assert.equal(broken.queue.size, 0);
    assert.equal(broken.replies.length, 1);
    assert.equal(broken.replies[0].id, 'missing-controller');
    assert.equal(broken.replies[0].ok, false);
    assert.match(broken.replies[0].error, /AbortController.*constructor/);
});

test('malformed command bodies do not throw again while attempting an error reply', async () => {
    const f = fixture(async () => 'checkpoint');
    await f.receive({ event: 'checkpoint-save', body: '{invalid json' });
    assert.equal(f.replies.length, 0);
    assert.equal(f.queue.size, 0);
});

test('heartbeat metadata refresh updates the project name only when it changes', async () => {
    let projectName = 'Project A';
    const f = fixture(async () => 'checkpoint', async () => {}, async () => ({ friendlyName: projectName }));
    await f.refreshMetadata(f.state.connectionEpoch);
    assert.equal(f.events.at(-1).event, 'easyeda:hello');
    assert.equal(f.events.at(-1).body.projectName, 'Project A');
    assert.equal(f.events.at(-1).body.extensionVersion, extensionVersion);
    assert.equal(f.events.at(-1).body.edaEdition, 'easyeda');

    const sent = f.events.length;
    await f.refreshMetadata(f.state.connectionEpoch);
    assert.equal(f.events.length, sent);

    projectName = 'Project B';
    await f.refreshMetadata(f.state.connectionEpoch);
    assert.equal(f.events.at(-1).body.projectName, 'Project B');
    assert.equal(f.events.at(-1).body.instanceId, f.state.instanceId);
});

test('edition metadata handles Chinese, international, missing and throwing APIs', async () => {
    for (const [environment, expected] of [
        [{ isJLCEDAProEdition: () => true }, 'jlceda'],
        [{ isJLCEDAProEdition: () => false }, 'easyeda'],
        [{}, 'easyeda'],
        [undefined, 'easyeda'],
        [{ get isJLCEDAProEdition() { throw new Error('blocked getter'); } }, 'easyeda'],
        [{ isJLCEDAProEdition() { throw new Error('blocked call'); } }, 'easyeda'],
    ] as const) {
        const f = fixture(async () => 'checkpoint', undefined, undefined, AbortController, environment);
        await f.refreshMetadata(f.state.connectionEpoch);
        assert.equal(f.events.at(-1).body.edaEdition, expected);
    }
});

test('actual MCP handler releases its queue and suppresses the late success reply', async () => {
    let complete!: (value: string) => void;
    let calls = 0;
    const f = fixture(() => ++calls === 1 ? new Promise(resolve => { complete = resolve; }) : Promise.resolve('next'));
    const first = f.enqueue('first', Date.now() + 30);
    const second = f.enqueue('second');
    await Promise.all([first, second]);
    assert.equal(f.replies.length, 2);
    assert.equal(f.replies[0].id, 'first');
    assert.equal(f.replies[0].ok, false);
    assert.match(f.replies[0].error, /timed out/);
    assert.equal(f.replies[1].id, 'second');
    assert.equal(f.replies[1].result.checkpointId, 'next');
    complete('late');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.replies.length, 2);
});

test('execute-js timeout reply beats the queue deadline and carries phase, logs and a pending run', async () => {
    const f = fixture(async () => 'checkpoint');
    await f.enqueue('js', Date.now() + EXECUTE_JS_REPLY_MARGIN_MS + 60, 'execute-js', {
        code: 'console.log("waiting"); await new Promise(() => {});', runId: 'queue-run',
    });
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].ok, true, 'structured reply, not the queue watchdog error');
    const reply = f.replies[0].result;
    assert.equal(reply.checkpoint, 'checkpoint');
    assert.equal(reply.error.phase, 'execute');
    assert.match(reply.error.message, /timed out/);
    assert.equal(reply.logs.some((entry: { text: string }) => entry.text === 'waiting'), true);
    assert.deepEqual(reply.pending, { runId: 'queue-run' });
    await f.enqueue('status', Date.now() + 1000, 'execute-js-status', { runId: 'queue-run' });
    assert.equal(f.replies[1].ok, true);
    assert.equal(f.replies[1].result.status, 'running');
});

test('execute-js-status is answered while another command holds the queue', async () => {
    let release!: (value: string) => void;
    let started = false;
    const f = fixture(() => { started = true; return new Promise(resolve => { release = resolve; }); });
    executeJsRuns.late('status-bypass-run', Date.now(), new Promise(() => {}));
    const blocking = f.enqueue('blocking', Date.now() + 5000);
    for (let i = 0; i < 20 && !started; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, true, 'the blocking command is running');
    await f.receive({ event: 'execute-js-status', body: JSON.stringify({ id: 'status', runId: 'status-bypass-run' }) });
    assert.equal(f.replies.length, 1, 'status reply arrives before the blocking command finishes');
    assert.equal(f.replies[0].id, 'status');
    assert.equal(f.replies[0].ok, true);
    assert.equal(f.replies[0].result.status, 'running');
    assert.equal(f.events[0].event, 'execute-js-status:result');
    release('checkpoint');
    await blocking;
});

test('a background execute-js frees the queue at once; execute-js-cancel bypasses the queue', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = fixture(async () => 'checkpoint', undefined, undefined, AbortController, { wait: () => gate, value: 5 });
    await f.enqueue('bg', Date.now() + 5000, 'execute-js', {
        code: 'await eda.sys_Environment.wait(); return eda.sys_Environment.value;', runId: 'queue-bg-run', detach: true,
    });
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].ok, true);
    assert.equal(f.replies[0].result.error, undefined);
    assert.equal(f.replies[0].result.detached, true);
    assert.deepEqual(f.replies[0].result.pending, { runId: 'queue-bg-run' });
    await f.enqueue('next', Date.now() + 1000);
    assert.equal(f.replies[1].id, 'next', 'the next command runs while the script waits');
    assert.equal(executeJsRuns.status('queue-bg-run').status, 'running');
    await f.receive({ event: 'execute-js-cancel', body: JSON.stringify({ id: 'cancel', runId: 'queue-bg-run' }) });
    assert.equal(f.events.at(-1).event, 'execute-js-cancel:result');
    assert.deepEqual(f.replies.at(-1).result, { status: 'cancel_requested', runId: 'queue-bg-run' });
    release();
    await new Promise(resolve => setImmediate(resolve));
    const status = executeJsRuns.status('queue-bg-run');
    assert.equal(status.status, 'settled');
    assert.equal(status.status === 'settled' && status.result.error?.revoked, true);
});

test('execute-js-status reports a run that has not replied yet as running, not unknown', async () => {
    let release!: (value: string) => void;
    let saving = false;
    const f = fixture(() => { saving = true; return new Promise(resolve => { release = resolve; }); });
    const run = f.enqueue('active-js', Date.now() + 5000, 'execute-js', { code: 'return 1;', runId: 'status-active-run' });
    for (let i = 0; i < 20 && !saving; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(saving, true, 'execute-js is saving its checkpoint');
    await f.receive({ event: 'execute-js-status', body: JSON.stringify({ id: 'status', runId: 'status-active-run' }) });
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].id, 'status');
    assert.equal(f.replies[0].result.status, 'running');
    release('checkpoint');
    await run;
    assert.equal(executeJsRuns.status('status-active-run').status, 'replied');
});

test('a command that times out while checkpointing cannot start a late board mutation', async () => {
    let complete!: (value: string) => void;
    let mutations = 0;
    const f = fixture(
        () => new Promise(resolve => { complete = resolve; }),
        async () => { mutations++; },
    );
    await f.enqueue('assembly', Date.now() + 30, 'assemble-board', { board: {} });
    assert.equal(f.replies[0].ok, false);
    complete('late-checkpoint');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mutations, 0);
});

test('board assembly fails closed when its checkpoint cannot be saved', async () => {
    let mutations = 0;
    const f = fixture(async () => null, async () => { mutations++; });
    await f.enqueue('assembly', Date.now() + 1000, 'assemble-board', { board: {} });
    assert.equal(f.replies[0].ok, false);
    assert.match(f.replies[0].error, /Failed to create PCB placement checkpoint/);
    assert.equal(mutations, 0);
});

test('actual MCP handler never starts a request whose deadline expired in the queue', async () => {
    let calls = 0;
    const f = fixture(async () => { calls++; return 'checkpoint'; });
    await f.enqueue('expired', Date.now() - 1);
    assert.equal(calls, 0);
    assert.match(f.replies[0].error, /expired before execution/);
});


test('cancelled queued command never starts, and another command can complete', async () => {
    let resume!: (id: string) => void;
    let calls = 0;
    const f = fixture(() => ++calls === 1 ? new Promise(resolve => { resume = resolve; }) : Promise.resolve('next'));
    const first = f.enqueue('first');
    await new Promise(resolve => setImmediate(resolve));
    const cancelled = f.enqueue('cancelled');
    const next = f.enqueue('next');
    assert.equal(f.queue.size, 2);
    f.cancel('cancelled');
    await cancelled;
    assert.equal(f.queue.size, 1);
    resume('first');
    await Promise.all([first, cancelled, next]);
    assert.equal(calls, 2);
    assert.equal(f.replies.some(reply => reply.id === 'cancelled' && reply.ok), false);
    assert.equal(f.replies.at(-1).id, 'next');
});

test('cancel during checkpoint prevents a late mutation and suppresses late success', async () => {
    let resume!: (id: string) => void;
    let mutations = 0;
    const f = fixture(() => new Promise(resolve => { resume = resolve; }), async () => { mutations++; });
    const pending = f.enqueue('cancelled', Date.now() + 1000, 'assemble-board', { board: {} });
    await new Promise(resolve => setImmediate(resolve));
    f.cancel('cancelled');
    await pending;
    resume('checkpoint');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mutations, 0);
    assert.equal(f.replies.some(reply => reply.ok), false);
});

test('a targeted command switches and restores inside its own queue slot', async () => {
    const outer = globalThis as typeof globalThis & { eda?: unknown; EDMT_EditorDocumentType?: unknown };
    const previous = { eda: outer.eda, types: outer.EDMT_EditorDocumentType };
    let current = 'page-A';
    const log: string[] = [];
    outer.EDMT_EditorDocumentType = { SCHEMATIC_PAGE: 1, PCB: 3 };
    outer.eda = {
        dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: current, tabId: `tab-${current}`, documentType: 1 }) },
        dmt_EditorControl: {
            openDocument: async (uuid: string) => { log.push(`open:${uuid}`); current = uuid; return `tab-${uuid}`; },
            activateDocument: async (tabId: string) => { log.push(`activate:${tabId}`); current = tabId.slice(4); return true; },
        },
        sys_Log: { add() {} },
    };
    try {
        const f = fixture(async () => { log.push(`save:${current}`); return `checkpoint-${current}`; });
        await Promise.all([
            f.enqueue('targeted', Date.now() + 5000, 'checkpoint-save', { __easyedaCopilotTargetDocumentUuid: 'page-B' }),
            f.enqueue('active', Date.now() + 5000),
        ]);
        assert.deepEqual(log, ['open:page-B', 'save:page-B', 'activate:tab-page-A', 'save:page-A']);
        assert.deepEqual(f.replies.map(reply => [reply.id, reply.result?.checkpointId]), [
            ['targeted', 'checkpoint-page-B'], ['active', 'checkpoint-page-A'],
        ]);
    } finally {
        outer.eda = previous.eda;
        outer.EDMT_EditorDocumentType = previous.types;
    }
});
