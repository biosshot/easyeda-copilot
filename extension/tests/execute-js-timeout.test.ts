import test from 'node:test';
import assert from 'node:assert/strict';
import { executeJavaScript } from '../src/eda/execute-js';
import { ExecuteJsRuns } from '../src/eda/execute-js-runs';

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

test('timeout clears only the private API copy, before late JS resumes', async () => {
    const pending = deferred<void>();
    const finished = deferred<void>();
    let captured: Record<string, unknown> | undefined;
    let writes = 0;
    const api = {
        namespace: { write() { writes++; } },
        capture(value: Record<string, unknown>) { captured = value; },
        wait: () => pending.promise,
        finished: () => finished.resolve(),
    };
    const result = await executeJavaScript(`
        eda.capture(eda);
        const finished = eda.finished;
        try { await eda.wait(); eda.namespace.write(); }
        finally { finished(); }
    `, api, async () => 'checkpoint', {}, { timeoutMs: 15 });
    assert.equal(result.checkpoint, 'checkpoint');
    assert.equal(result.error?.phase, 'execute');
    assert.match(result.error!.message, /timed out/);
    assert.notEqual(captured, api);
    assert.deepEqual(Reflect.ownKeys(captured!), []);
    assert.equal(typeof api.namespace.write, 'function');
    pending.resolve();
    await finished.promise;
    assert.equal(writes, 0);
    const next = await executeJavaScript('eda.namespace.write(); return 42;', api, async () => 'next');
    assert.equal(next.error, undefined);
    assert.equal(writes, 1);
    assert.deepEqual(next.result, { kind: 'json', json: '42' });
});

test('timeout covers checkpoint creation and prevents a late checkpoint from starting JS', async () => {
    const checkpoint = deferred<string>();
    let writes = 0;
    const result = await executeJavaScript('eda.write();', { write() { writes++; } },
        () => checkpoint.promise, {}, { timeoutMs: 10 });
    assert.equal(result.error?.phase, 'checkpoint');
    checkpoint.resolve('late');
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(writes, 0);
});

test('timeout also covers async serialization', async () => {
    class PendingBlob extends Blob {
        arrayBuffer(): Promise<ArrayBuffer> { return new Promise(() => {}); }
    }
    const result = await executeJavaScript('return eda.blob;', { blob: new PendingBlob() },
        async () => 'checkpoint', {}, { timeoutMs: 10 });
    assert.equal(result.error?.phase, 'serialize');
    assert.match(result.error!.message, /timed out/);
});

test('parent queue timeout immediately clears the API copy', async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    let captured: object | undefined;
    const result = executeJavaScript('eda.capture(eda); await new Promise(() => {});', {
        capture(scope: object) { captured = scope; started.resolve(); },
    }, async () => 'checkpoint', {}, { signal: controller.signal });
    await started.promise;
    controller.abort(new Error('queue expired'));
    assert.deepEqual(Reflect.ownKeys(captured!), []);
    assert.match((await result).error!.message, /queue expired/);
});

async function settledError(code: string, api: Record<string, unknown>, release: () => void) {
    const runs = new ExecuteJsRuns();
    const reply = await executeJavaScript(code, api, async () => 'checkpoint', {}, { timeoutMs: 15, runs, runId: 'late-run' });
    assert.equal(reply.pending?.runId, 'late-run');
    release();
    for (let i = 0; i < 50 && runs.status('late-run').status === 'running'; i++) await new Promise(r => setTimeout(r, 2));
    const status = runs.status('late-run');
    assert.equal(status.status, 'settled');
    return status.status === 'settled' ? status.result.error : undefined;
}

test('a late eda access after the timeout is reported as the revoked scope, not as an API fault', async () => {
    const gate = deferred<void>();
    const error = await settledError('await eda.wait(); return eda.lib.search("x");',
        { wait: () => gate.promise, lib: { search: () => [] } }, () => gate.resolve());
    assert.equal(error?.phase, 'execute');
    assert.equal(error?.revoked, true);
    assert.match(error!.message, /^Stopped after the timeout: execute_js revoked eda/);
    assert.match(error!.message, /reading 'search'/);
    assert.match(error!.message, /stay applied/);
});

test('a missing function after the timeout is also attributed to the revoked scope', async () => {
    const gate = deferred<void>();
    const error = await settledError('await eda.wait(); eda.write();', { wait: () => gate.promise, write() {} }, () => gate.resolve());
    assert.equal(error?.revoked, true);
    assert.match(error!.message, /is not a function/);
});

test('a late eda access after a cancellation names the cancellation, not a timeout', async () => {
    const runs = new ExecuteJsRuns();
    const controller = new AbortController();
    const gate = deferred<void>();
    const started = deferred<void>();
    const reply = executeJavaScript('eda.started(); await eda.wait(); return eda.lib.search("x");',
        { started: () => started.resolve(), wait: () => gate.promise, lib: { search: () => [] } }, async () => 'checkpoint', {},
        { signal: controller.signal, runs, runId: 'cancelled-run' });
    await started.promise;
    controller.abort(new Error('MCP request cancelled'));
    assert.equal((await reply).pending?.runId, 'cancelled-run');
    gate.resolve();
    for (let i = 0; i < 50 && runs.status('cancelled-run').status === 'running'; i++) await new Promise(r => setTimeout(r, 2));
    const status = runs.status('cancelled-run');
    assert.equal(status.status, 'settled');
    const error = status.status === 'settled' ? status.result.error : undefined;
    assert.equal(error?.revoked, true);
    assert.match(error!.message, /^Stopped after the request ended \(MCP request cancelled\): execute_js revoked eda/);
    assert.doesNotMatch(error!.message, /timeout/);
});

test('a script\'s own late error keeps its message', async () => {
    const gate = deferred<void>();
    const error = await settledError('await eda.wait(); throw new RangeError("own failure");', { wait: () => gate.promise }, () => gate.resolve());
    assert.equal(error?.message, 'RangeError: own failure');
    assert.equal(error?.revoked, undefined);
});

test('a background run replies at once, keeps its eda past the budget and settles in the registry', async () => {
    const runs = new ExecuteJsRuns();
    const gate = deferred<void>();
    let calls = 0;
    const api = { wait: () => gate.promise, x: () => ++calls };
    const reply = await executeJavaScript('console.log("start"); await eda.wait(); eda.x(); return { done: eda.x() };', api,
        async () => 'checkpoint', {}, { timeoutMs: 15, detach: true, runs, runId: 'bg-run' });
    assert.equal(reply.error, undefined);
    assert.equal(reply.checkpoint, 'checkpoint');
    assert.equal(reply.result, null);
    assert.deepEqual(reply.pending, { runId: 'bg-run' });
    assert.equal(reply.detached, true);
    assert.deepEqual(reply.logs, [{ level: 'log', text: 'start' }]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(runs.status('bg-run').status, 'running', 'the budget passed; the run goes on');
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 5));
    const status = runs.status('bg-run');
    assert.equal(status.status, 'settled');
    assert.equal(calls, 2, 'eda stayed callable after the budget');
    if (status.status !== 'settled') return;
    assert.deepEqual(status.result.result, { kind: 'json', json: '{"done":2}' });
    assert.equal(status.result.error, undefined);
    assert.deepEqual(status.result.logs, [{ level: 'log', text: 'start' }]);
});

test('cancelling a background run revokes its eda and reports cancel_operation', async () => {
    const runs = new ExecuteJsRuns();
    const gate = deferred<void>();
    await executeJavaScript('await eda.wait(); return eda.x();', { wait: () => gate.promise, x: () => 1 },
        async () => 'checkpoint', {}, { detach: true, runs, runId: 'bg-cancel' });
    assert.deepEqual(runs.cancel('bg-cancel'), { status: 'cancel_requested', runId: 'bg-cancel' });
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 5));
    const status = runs.status('bg-cancel');
    assert.equal(status.status, 'settled');
    if (status.status !== 'settled') return;
    assert.equal(status.result.error?.revoked, true);
    assert.match(status.result.error!.message, /^Stopped after cancel_operation: execute_js revoked eda/);
    assert.deepEqual(runs.cancel('bg-cancel'), { status: 'settled', runId: 'bg-cancel' });
    assert.deepEqual(runs.cancel('nobody'), { status: 'unknown', runId: 'nobody' });
});

test('a timed-out foreground run cannot be cancelled as a background run', async () => {
    const runs = new ExecuteJsRuns();
    const reply = await executeJavaScript('await new Promise(() => {});', {}, async () => 'checkpoint', {}, { timeoutMs: 5, runs, runId: 'fg' });
    assert.deepEqual(reply.pending, { runId: 'fg' });
    assert.equal(reply.detached, undefined);
    assert.deepEqual(runs.cancel('fg'), { status: 'not_background', runId: 'fg' });
});

test('syntax and checkpoint errors of a background request stay ordinary foreground errors', async () => {
    const runs = new ExecuteJsRuns();
    const syntax = await executeJavaScript('return (;', {}, async () => 'checkpoint', {}, { detach: true, runs, runId: 'bad' });
    assert.equal(syntax.error?.phase, 'execute');
    assert.equal(syntax.pending, undefined);
    assert.equal(runs.status('bad').status, 'replied');
    const checkpoint = await executeJavaScript('return 1;', {}, async () => null, {}, { detach: true, runs, runId: 'nocp' });
    assert.equal(checkpoint.error?.phase, 'checkpoint');
    assert.equal(checkpoint.pending, undefined);
});

test('without run tracking a background request runs in the foreground', async () => {
    const reply = await executeJavaScript('return 7;', {}, async () => 'checkpoint', {}, { detach: true, runs: null });
    assert.deepEqual(reply.result, { kind: 'json', json: '7' });
    assert.equal(reply.pending, undefined);
});
