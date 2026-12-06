import test from 'node:test';
import assert from 'node:assert/strict';
import { EXECUTE_JS_MAX_LOG_CHARS, EXECUTE_JS_MAX_LOG_ENTRIES, EXECUTE_JS_REPLY_MARGIN_MS } from '@copilot/shared/types/execute-js';
import { executeJavaScript } from '../src/eda/execute-js';
import { formatLogValue } from '../src/eda/execute-js-console';
import { ExecuteJsRuns } from '../src/eda/execute-js-runs';
import { executeJsBudgetMs } from '../src/mcp-command-timeout';

const save = async () => 'checkpoint';
const silent = { log() {}, info() {}, warn() {}, error() {}, debug() {} } as unknown as Console;
const run = (code: string, api: unknown = {}, options: Parameters<typeof executeJavaScript>[4] = {}) =>
    executeJavaScript(code, api, save, {}, { console: silent, runs: new ExecuteJsRuns(), ...options });

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
}

test('console levels are returned in order, and a script without output has no logs field', async () => {
    const result = await run(`
        console.log('a', 1, true); console.info({x: [1, 'two']}); console.warn(null, undefined);
        console.error(new TypeError('bad')); console.debug(5n, Symbol('s'), function named() {});
        return 7;`);
    assert.deepEqual(result.result, { kind: 'json', json: '7' });
    assert.deepEqual(result.logs, [
        { level: 'log', text: 'a 1 true' },
        { level: 'info', text: '{"x":[1,"two"]}' },
        { level: 'warn', text: 'null undefined' },
        { level: 'error', text: 'TypeError: bad' },
        { level: 'debug', text: '5n Symbol(s) [Function named]' },
    ]);
    const quiet = await run('return 1;');
    assert.equal('logs' in quiet, false);
    assert.equal('logsOmitted' in quiet, false);
});

test('the global console is never replaced and still receives forwarded output', async () => {
    const original = globalThis.console;
    const forwarded: unknown[][] = [];
    const real = { ...silent, log: (...args: unknown[]) => { forwarded.push(args); } } as unknown as Console;
    const result = await run('console.log("x", 2); return globalThis.console === eda.globalConsole;',
        { globalConsole: original }, { console: real });
    assert.equal(globalThis.console, original);
    assert.deepEqual(result.result, { kind: 'json', json: 'true' });
    assert.deepEqual(forwarded, [['x', 2]]);
    // Other console methods fall through to the real console.
    const table = await run('return typeof console.table;', {}, { console: globalThis.console });
    assert.deepEqual(table.result, { kind: 'json', json: '"function"' });
});

test('a throwing real console does not break the script', async () => {
    const broken = { log() { throw new Error('console broken'); } } as unknown as Console;
    const result = await run('console.log("still captured"); return 1;', {}, { console: broken });
    assert.equal(result.error, undefined);
    assert.deepEqual(result.logs, [{ level: 'log', text: 'still captured' }]);
});

test('formatting is bounded and never throws', () => {
    const cyclic: Record<string, unknown> = { name: 'loop' };
    cyclic.self = cyclic;
    assert.equal(formatLogValue(cyclic), '{"name":"loop","self":[Circular]}');
    assert.equal(formatLogValue({ get bad() { throw new Error('getter'); } }), '{"bad":[Thrown: Error: getter]}');
    const proxy = new Proxy({}, { ownKeys() { throw new Error('trap'); } });
    assert.equal(formatLogValue(proxy), '[Unreadable object]');
    assert.equal(formatLogValue({ a: { b: { c: { d: 1 } } } }), '{"a":{"b":{"c":[Object]}}}');
    assert.equal(formatLogValue(new Date(0)), '1970-01-01T00:00:00.000Z');
    assert.ok(formatLogValue(Array.from({ length: 100_000 }, (_, i) => i)).length <= 4 * 1024 + 1);
    assert.ok(formatLogValue('x'.repeat(100_000), 100).length <= 101);
});

test('entry and size caps are reported as omitted entries', async () => {
    const many = await run(`for (let i = 0; i < ${EXECUTE_JS_MAX_LOG_ENTRIES + 50}; i++) console.log(i); return 1;`);
    assert.equal(many.logs!.length, EXECUTE_JS_MAX_LOG_ENTRIES);
    assert.equal(many.logsOmitted, 50);
    const big = await run('for (let i = 0; i < 40; i++) console.log("y".repeat(5000)); return 1;');
    const chars = big.logs!.reduce((total, entry) => total + entry.text.length, 0);
    assert.ok(chars <= EXECUTE_JS_MAX_LOG_CHARS + big.logs!.length, `captured ${chars} chars`);
    assert.ok(big.logsOmitted! > 0);
});

test('logs survive script errors, syntax checks and serialization failures', async () => {
    const thrown = await run('console.warn("before"); throw new Error("boom");');
    assert.equal(thrown.error?.phase, 'execute');
    assert.deepEqual(thrown.logs, [{ level: 'warn', text: 'before' }]);
    const serialize = await run('console.log("made it"); return () => 1;');
    assert.equal(serialize.error?.phase, 'serialize');
    assert.deepEqual(serialize.logs, [{ level: 'log', text: 'made it' }]);
});

test('a script that declares its own console still runs, with capture off and a note', async () => {
    const result = await run('const console = { log() {} }; console.log("hidden"); return 3;');
    assert.deepEqual(result.result, { kind: 'json', json: '3' });
    assert.equal(result.logs?.length, 1);
    assert.match(result.logs![0].text, /Log capture is off/);
    const syntax = await run('return (');
    assert.match(syntax.error!.message, /SyntaxError/);
});

test('timeout reply carries phase, checkpoint, logs so far and a pending run; late outcome is recorded', async () => {
    const runs = new ExecuteJsRuns();
    const gate = deferred();
    const result = await run(`
        console.log("started");
        const value = await eda.wait();
        console.log("after wait");
        return value;`, { wait: async () => { await gate.promise; return { late: true }; } }, { runs, timeoutMs: 15, runId: 'run-1' });
    assert.equal(result.error?.phase, 'execute');
    assert.match(result.error!.message, /timed out/);
    assert.equal(result.checkpoint, 'checkpoint');
    assert.deepEqual(result.logs, [{ level: 'log', text: 'started' }]);
    assert.deepEqual(result.pending, { runId: 'run-1' });
    assert.equal(runs.status('run-1').status, 'running');

    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 5));
    const late = runs.status('run-1');
    assert.equal(late.status, 'settled');
    if (late.status !== 'settled') return;
    assert.deepEqual(late.result.result, { kind: 'json', json: '{"late":true}' });
    assert.equal(late.result.checkpoint, 'checkpoint');
    assert.deepEqual(late.result.logs, [{ level: 'log', text: 'started' }, { level: 'log', text: 'after wait' }]);
    assert.ok(late.settledAfterMs >= 0);
});

test('a late script that touches the revoked API settles as an execute error', async () => {
    const runs = new ExecuteJsRuns();
    const gate = deferred();
    const result = await run('await eda.wait(); eda.write(); return 1;',
        { wait: () => gate.promise, write() {} }, { runs, timeoutMs: 10, runId: 'revoked' });
    assert.deepEqual(result.pending, { runId: 'revoked' });
    gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 5));
    const late = runs.status('revoked');
    assert.equal(late.status, 'settled');
    if (late.status === 'settled') {
        assert.equal(late.result.error?.phase, 'execute');
        assert.match(late.result.error!.message, /TypeError/);
    }
});

test('checkpoint and serialize timeouts are final: no pending run', async () => {
    const runs = new ExecuteJsRuns();
    const checkpoint = await executeJavaScript('return 1;', {}, () => new Promise(() => {}), {},
        { console: silent, runs, timeoutMs: 10, runId: 'cp' });
    assert.equal(checkpoint.error?.phase, 'checkpoint');
    assert.equal(checkpoint.pending, undefined);
    assert.equal(runs.status('cp').status, 'replied');
    class PendingBlob extends Blob { arrayBuffer(): Promise<ArrayBuffer> { return new Promise(() => {}); } }
    const serialize = await run('return eda.blob;', { blob: new PendingBlob() }, { runs, timeoutMs: 10, runId: 'ser' });
    assert.equal(serialize.error?.phase, 'serialize');
    assert.equal(serialize.pending, undefined);
});

test('parent abort while executing also leaves a pending run', async () => {
    const runs = new ExecuteJsRuns();
    const controller = new AbortController();
    const started = deferred();
    const result = executeJavaScript('eda.started(); await new Promise(() => {});', { started: () => started.resolve() },
        save, {}, { console: silent, runs, signal: controller.signal, runId: 'aborted' });
    await started.promise;
    controller.abort(new Error('queue expired'));
    assert.deepEqual((await result).pending, { runId: 'aborted' });
    assert.equal(runs.status('aborted').status, 'running');
});

test('run registry: normal replies, invalid or duplicate IDs, unknown IDs and bounded size', async () => {
    const runs = new ExecuteJsRuns(Date.now, (() => { let n = 0; return () => `gen-${n++}`; })());
    await executeJavaScript('return 1;', {}, save, {}, { console: silent, runs, runId: 'ok' });
    assert.deepEqual(runs.status('ok'), { status: 'replied', runId: 'ok' });
    assert.equal(runs.id('ok'), 'gen-0');
    assert.equal(runs.id('bad id!'), 'gen-1');
    assert.equal(runs.id(42), 'gen-2');
    assert.deepEqual(runs.status('missing'), { status: 'unknown', runId: 'missing' });
    assert.deepEqual(runs.status(undefined), { status: 'unknown', runId: '' });
    runs.late('kept', Date.now(), new Promise(() => {}));
    for (let i = 0; i < 100; i++) runs.replied(`r${i}`);
    assert.equal(runs.status('kept').status, 'running', 'running entries are evicted last');
    assert.equal(runs.status('r0').status, 'unknown');
    assert.equal(runs.status('r99').status, 'replied');
});

test('a run that is still executing reports running, not unknown, until it replies', async () => {
    const runs = new ExecuteJsRuns();
    const checkpointGate = deferred();
    const scriptGate = deferred();
    const result = executeJavaScript('await eda.wait(); return 1;', { wait: () => scriptGate.promise },
        () => checkpointGate.promise.then(() => 'checkpoint'), {}, { console: silent, runs, runId: 'active' });
    assert.equal(runs.status('active').status, 'running', 'while the checkpoint is saved');
    checkpointGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(runs.status('active').status, 'running', 'while the script runs');
    scriptGate.resolve();
    assert.equal((await result).error, undefined);
    assert.deepEqual(runs.status('active'), { status: 'replied', runId: 'active' });
});

test('script budget ends before the bridge deadline so the structured reply arrives first', () => {
    const now = 1_000_000;
    assert.equal(executeJsBudgetMs(undefined, now), 60_000);
    assert.equal(executeJsBudgetMs(now + 60_000, now), 60_000 - EXECUTE_JS_REPLY_MARGIN_MS);
    assert.equal(executeJsBudgetMs(now + 600_000, now), 60_000);
    assert.equal(executeJsBudgetMs(now + 1_000, now), 0);
    assert.equal(executeJsBudgetMs(Number.NaN, now), 60_000);
});

test('a nested binary value names its key path in the serialize error', async () => {
    const result = await run('return {a: {pdf: new Blob(["x"])}};');
    assert.equal(result.error?.phase, 'serialize');
    assert.match(result.error!.message, /found a Blob at result\.a\.pdf/);
    assert.match(result.error!.message, /base64/);
});
