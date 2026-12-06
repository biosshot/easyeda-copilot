import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const { OperationManager } = await import(
    pathToFileURL(resolve('dist/operations/manager.js')).href
);
const { boundedList, clearedCopper, compactRoutingDiagnostics, routingResultBlocksApplication } = await import(
    pathToFileURL(resolve('dist/routing/routing-operation.js')).href
);

assert.equal(routingResultBlocksApplication({ status: 'complete' }), false);
assert.equal(routingResultBlocksApplication({ status: 'partial' }), false,
    'partial copper must reach the EasyEDA apply transaction');
assert.equal(routingResultBlocksApplication({ status: 'error' }), true);

const compactDiagnostics = compactRoutingDiagnostics([
    { code: 'INFO', severity: 'info', message: 'omit me', details: { large: true } },
    ...Array.from({ length: 25 }, (_, index) => ({
        code: `WARN_${index}`,
        severity: 'warning',
        message: `warning ${index}`,
        path: `nets.${index}`,
        details: { large: true },
    })),
]);
assert.equal(compactDiagnostics.diagnostics.length, 20);
assert.equal(compactDiagnostics.omitted, 5);
assert.deepEqual(Object.keys(compactDiagnostics.diagnostics[0]), ['code', 'message', 'path']);

// Long result lists (footprint vias kept, rule violations applied) stay compact.
assert.deepEqual(boundedList('footprint_vias_skipped', []), {});
assert.deepEqual(clearedCopper({ tracks: 12, vias: 3, zones: 0 }), { cleared: { tracks: 12, vias: 3, zones: 0 } },
    'copper.cleared reports what clearRouting deleted');
assert.deepEqual(clearedCopper(undefined), {}, 'no cleanup, no cleared counts');
assert.deepEqual(clearedCopper({ tracks: 'x', vias: -1 }), {});
assert.deepEqual(boundedList('footprint_vias_skipped', ['a1e1', 'a1e2']), { footprint_vias_skipped: ['a1e1', 'a1e2'] });
const longList = boundedList('footprint_vias_skipped', Array.from({ length: 23 }, (_, index) => `a1e${index}`));
assert.equal(longList.footprint_vias_skipped.length, 20);
assert.equal(longList.footprint_vias_skipped_omitted, 3);

const manager = new OperationManager();
const completedId = manager.start('pcb-dsl', async ({ id }) => ({ ok: true, operation_id: id }));
const completed = await manager.wait(completedId, 1000);
assert.deepEqual(completed, { ok: true, operation_id: completedId });

let release;
const pendingId = manager.start('pcb-layout', async () => {
    await new Promise(resolvePromise => { release = resolvePromise; });
    return { ok: true };
}, { resource: 'pcb' });
const pending = await manager.wait(pendingId, 1);
assert.equal(pending.status, 'running');
assert.equal(pending.operation_id, pendingId);
assert.throws(
    () => manager.start('pcb-dsl', async () => ({}), { resource: 'pcb' }),
    /already using pcb/,
);
release();
await manager.wait(pendingId, 1000);

let cancelled = false;
let markCancelledOperationStarted;
const cancelledOperationStarted = new Promise(resolvePromise => {
    markCancelledOperationStarted = resolvePromise;
});
const cancelledId = manager.start('pcb-dsl', async ({ signal, onCancel }) => {
    onCancel(() => { cancelled = true; });
    markCancelledOperationStarted();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
});
await cancelledOperationStarted;
const cancelResult = await manager.cancel(cancelledId);
assert.equal(cancelResult.status, 'cancel_requested');
assert.equal(cancelled, true);
await assert.rejects(() => manager.wait(cancelledId, 1000), /cancel/i);

let preStartRunnerCalled = false;
const preStartCancelledId = manager.start('pcb-dsl', async () => {
    preStartRunnerCalled = true;
});
await manager.cancel(preStartCancelledId);
await assert.rejects(() => manager.wait(preStartCancelledId, 1000), /cancel/i);
assert.equal(preStartRunnerCalled, false);

await assert.rejects(() => manager.wait('pcb-dsl:00000000', 1), /not found/i);

let applyAttempts = 0;
const retryableId = manager.start('pcb-dsl', async ({ setApplyHandler }) => {
    setApplyHandler(async () => {
        applyAttempts++;
        if (applyAttempts === 1) throw new Error('connection lost');
        return { applied: true };
    });
    return { prepared: true };
});
await manager.wait(retryableId, 1000);
await assert.rejects(() => manager.apply(retryableId), /connection lost/i);
const retriedApply = await manager.apply(retryableId);
assert.equal(retriedApply.status, 'applied');
assert.deepEqual(retriedApply.apply_result, { applied: true });
const duplicateApply = await manager.apply(retryableId);
assert.equal(duplicateApply.status, 'already_applied');
assert.equal(applyAttempts, 2);

await assert.rejects(() => manager.apply(completedId), /no saved result/i);

let rejectHungApply;
let markHungApplyStarted;
const hungApplyStarted = new Promise(resolvePromise => { markHungApplyStarted = resolvePromise; });
let hungApplyAttempts = 0;
const hungApplyId = manager.start('pcb-dsl', async ({ setApplyHandler, applyResult }) => {
    setApplyHandler(async () => {
        hungApplyAttempts++;
        if (hungApplyAttempts === 1) {
            markHungApplyStarted();
            return new Promise((_, reject) => { rejectHungApply = reject; });
        }
        return { applied: true };
    });
    return applyResult();
});
await hungApplyStarted;
const concurrentApply = manager.apply(hungApplyId);
const failedApply = assert.rejects(concurrentApply, /stale connection failed/);
await new Promise(resolve => setImmediate(resolve));
assert.equal(hungApplyAttempts, 1, 'concurrent application must share one execution');
rejectHungApply(new Error('stale connection failed'));
await failedApply;
await assert.rejects(manager.wait(hungApplyId, 1000), /stale connection failed/);
assert.equal((await manager.apply(hungApplyId)).status, 'applied');
assert.equal(hungApplyAttempts, 2, 'retry only after the first application settled');

let releaseApply;
const lockedId = manager.start('pcb-dsl', async ({ setApplyHandler }) => {
    setApplyHandler(() => new Promise(resolve => { releaseApply = resolve; }));
    return { prepared: true };
}, { resource: 'locked-board' });
await manager.wait(lockedId, 1000);
const lockedApply = manager.apply(lockedId);
await new Promise(resolve => setImmediate(resolve));
assert.throws(() => manager.start('pcb-dsl', async () => {}, { resource: 'locked-board' }), /already using/);
assert.equal(manager.list().find(op => op.operation_id === lockedId).stage, 'applying');
releaseApply({ applied: true });
await lockedApply;
// A finished, provisional result can be replaced once by a refresher consulted from wait().
let refreshAnswer;
let refreshCalls = 0;
const refreshId = manager.start('mutation', async ({ id, setResultRefresher }) => {
    setResultRefresher(async () => { refreshCalls++; return refreshAnswer; });
    return { operation_id: id, tool_result: { isError: true, content: [{ type: 'text', text: 'timed out' }] } };
});
const provisional = await manager.wait(refreshId, 1000);
assert.equal(provisional.tool_result.isError, true);
assert.equal(manager.list().find(op => op.operation_id === refreshId).awaiting_late_result, true);
refreshAnswer = { operation_id: refreshId, tool_result: { content: [{ type: 'text', text: 'late' }] } };
assert.deepEqual(await manager.wait(refreshId, 1000), refreshAnswer);
assert.equal(manager.list().find(op => op.operation_id === refreshId).status, 'completed');
await manager.wait(refreshId, 1000);
assert.equal(refreshCalls, 2, 'a settled refresher is not consulted again');
const throwingRefreshId = manager.start('mutation', async ({ id, setResultRefresher }) => {
    setResultRefresher(async () => { throw new Error('status unavailable'); });
    return { operation_id: id, tool_result: { isError: true, content: [{ type: 'text', text: 'kept' }] } };
});
assert.equal((await manager.wait(throwingRefreshId, 1000)).tool_result.content[0].text, 'kept');


// wait_operation keeps polling a provisional result until the late outcome arrives or wait_ms ends.
// tool-result.ts is not a package entry; bundle it on the fly.
const { build } = await import('esbuild');
const { mkdir, mkdtemp } = await import('node:fs/promises');
await mkdir(resolve('.test-data'), { recursive: true });
const toolResultDir = await mkdtemp(resolve('.test-data', 'operation-tool-result-'));
await build({ entryPoints: [resolve('src/operations/tool-result.ts')], outfile: resolve(toolResultDir, 'tool-result.mjs'),
    bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', packages: 'external' });
const { operationToolResult } = await import(pathToFileURL(resolve(toolResultDir, 'tool-result.mjs')).href);
const polling = new OperationManager({ latePollMs: 20 });
const provisionalResult = id => ({ operation_id: id, tool_result: { isError: true, content: [{ type: 'text', text: '{"still_running":true}' }] } });
let lateCalls = 0;
const lateId = polling.start('mutation', async ({ id, setResultRefresher }) => {
    setResultRefresher(async () => {
        lateCalls++;
        return lateCalls < 3 ? undefined : { operation_id: id, tool_result: { content: [{ type: 'text', text: '{"result":"late"}' }] } };
    });
    return provisionalResult(id);
});
let started = Date.now();
const polled = await polling.wait(lateId, 6000, { awaitLateResult: true });
assert.equal(polled.tool_result.content[0].text, '{"result":"late"}');
assert.equal(lateCalls, 3, 'the refresher is asked again until it answers');
assert.ok(Date.now() - started < 1000, 'returns as soon as the late result is known');
assert.equal(polling.list().find(op => op.operation_id === lateId).status, 'completed');

let neverCalls = 0;
const neverId = polling.start('mutation', async ({ id, setResultRefresher }) => {
    setResultRefresher(async () => { neverCalls++; return undefined; });
    return provisionalResult(id);
});
// Let the runner finish first, so the wait below measures only the polling.
await polling.wait(neverId, 1000);
neverCalls = 0;
started = Date.now();
const stillPending = await polling.wait(neverId, 1500, { awaitLateResult: true });
const elapsed = Date.now() - started;
assert.ok(elapsed >= 1400 && elapsed < 2500, `waited ${elapsed} ms for a 1500 ms wait`);
assert.ok(neverCalls > 3, 'polled more than once');
assert.equal(stillPending.awaiting_late_result, true);
assert.equal(stillPending.tool_result.isError, true);
const shown = JSON.parse((await operationToolResult(stillPending)).content[0].text);
assert.equal(shown.awaiting_late_result, true);
assert.equal(shown.operation_id, neverId);
assert.equal(shown.still_running, true);

// A slow refresher does not hold the wait past its deadline, and its answer is kept when it arrives.
let releaseSlow;
const slowId = polling.start('mutation', async ({ id, setResultRefresher }) => {
    setResultRefresher(() => new Promise(resolveSlow => { releaseSlow = () => resolveSlow({ operation_id: id, tool_result: { content: [{ type: 'text', text: '{"result":"slow"}' }] } }); }));
    return provisionalResult(id);
});
started = Date.now();
const slowWait = await polling.wait(slowId, 1200, { awaitLateResult: true });
assert.ok(Date.now() - started < 2000);
assert.equal(slowWait.awaiting_late_result, true);
releaseSlow();
await new Promise(resolveTick => setImmediate(resolveTick));
assert.equal(polling.list().find(op => op.operation_id === slowId).status, 'completed');
assert.equal((await polling.wait(slowId, 1000, { awaitLateResult: true })).tool_result.content[0].text, '{"result":"slow"}');

// Aborting the caller stops the polling loop.
let abortCalls = 0;
const abortId = polling.start('mutation', async ({ id, setResultRefresher }) => {
    setResultRefresher(async () => { abortCalls++; return undefined; });
    return provisionalResult(id);
});
await polling.wait(abortId, 1000);
// The waiting caller runs inside another operation, whose cancellation aborts the current signal.
started = Date.now();
const waiterId = polling.start('pcb-dsl', () => polling.wait(abortId, 5000, { awaitLateResult: true }));
setTimeout(() => { void polling.cancel(waiterId); }, 100);
await assert.rejects(polling.wait(waiterId, 3000), /cancel/i);
assert.ok(Date.now() - started < 1000, 'abort ends the wait early');
const callsAtAbort = abortCalls;
await new Promise(resolveTick => setTimeout(resolveTick, 100));
assert.equal(abortCalls, callsAtAbort, 'no polling after abort');

process.stdout.write('Operation manager: ok\n');
