import assert from 'node:assert/strict';
import test from 'node:test';
import { DRC_HUNG_HINT, DrcRuns, drcWaitMs, routingDrc } from '../src/eda/drc-runs.ts';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

/** Fake native DRC with a manual clock. A wait "expires" at once and advances the clock by its length. */
function harness(options: { hangMs?: number; expireMs?: number; resultTtlMs?: number; active?: string; waitForever?: boolean } = {}) {
    const clock = { now: 1_000_000 };
    const calls: Array<ReturnType<typeof deferred<unknown>>> = [];
    const waits: number[] = [];
    const runs = new DrcRuns({
        check: () => {
            const call = deferred<unknown>();
            calls.push(call);
            return call.promise;
        },
        currentDocument: async () => options.active ?? 'pcb-A',
        now: () => clock.now,
        delay: ms => {
            waits.push(ms);
            if (options.waitForever) return { promise: new Promise<void>(() => {}), cancel() {} };
            clock.now += ms;
            return { promise: Promise.resolve(), cancel() {} };
        },
        hangMs: options.hangMs,
        expireMs: options.expireMs,
        resultTtlMs: options.resultTtlMs,
    });
    return { runs, calls, clock, waits };
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const RESULT = [{ name: 'Clearance Error', list: [] }];

test('a check that does not finish within the wait reports running and is joined, not restarted', async () => {
    const { runs, calls, waits } = harness();
    const first = await runs.collect('pcb-A', 45_000);
    assert.equal(first.status, 'running');
    assert.equal(first.elapsed_ms, 45_000);
    assert.match((first as { hint: string }).hint, /Do not edit copper/);
    const second = await runs.collect('pcb-A', 100_000);
    assert.equal(second.status, 'aborted');
    assert.equal(calls.length, 1);
    // The second wait is cut at the hang threshold (120 s after the start).
    assert.deepEqual(waits, [45_000, 75_000]);
});

test('a result that arrives after a running reply is collected once; the next call starts a new run', async () => {
    const { runs, calls, clock } = harness();
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    clock.now += 1000;
    calls[0].resolve(RESULT);
    await flush();
    const collected = await runs.collect('pcb-A', 10);
    assert.equal(collected.status, 'done');
    assert.equal(collected.status === 'done' && collected.raw, RESULT);
    assert.equal(collected.status === 'done' && collected.started_by_earlier_call, true);
    assert.equal(collected.status === 'done' && collected.duration_ms, 1010);
    assert.equal(calls.length, 1);
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    assert.equal(calls.length, 2);
});

test('a finished run nobody collected is not served after its time to live; a fresh run starts', async () => {
    const { runs, calls, clock } = harness({ resultTtlMs: 180_000 });
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    calls[0].resolve(RESULT);
    await flush();
    clock.now += 10 * 60_000;
    // The board may have changed since that run finished: never answer "done" with it.
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    assert.equal(calls.length, 2);
    // Inside the time to live the same result is still collected.
    calls[1].resolve(RESULT);
    await flush();
    clock.now += 60_000;
    assert.equal((await runs.collect('pcb-A', 10)).status, 'done');
    assert.equal(calls.length, 2);
});

test('a string rejection is an abort that keeps the editor text in its reason', async () => {
    const { runs, calls } = harness();
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    calls[0].reject('Execution timed out');
    await flush();
    const result = await runs.collect('pcb-A', 10);
    assert.equal(result.status, 'aborted');
    assert.match((result as { reason: string }).reason, /stopped without a result: Execution timed out/);
    assert.match(DRC_HUNG_HINT, /active tab \(open_document\)/);
});

test('a result that settles within the wait is returned by the same call', async () => {
    const { runs, calls } = harness({ waitForever: true });
    const pending = runs.collect('pcb-A', 45_000);
    await flush();
    calls[0].resolve(RESULT);
    const result = await pending;
    assert.equal(result.status, 'done');
    assert.equal(result.status === 'done' && result.started_by_earlier_call, undefined);
});

test('a rejection without an Error, or a run past the hang threshold, reports aborted with the sync hint', async () => {
    for (const rejection of [undefined, 'oops', new Error('undefined')]) {
        const { runs, calls } = harness();
        const pending = runs.collect('pcb-A', 10);
        await flush();
        calls[0].reject(rejection);
        await flush();
        const result = await pending.then(first => first.status === 'running' ? runs.collect('pcb-A', 10) : first);
        assert.equal(result.status, 'aborted');
        assert.equal((result as { hint: string }).hint, DRC_HUNG_HINT);
        assert.match(DRC_HUNG_HINT, /sync_current_document/);
    }

    const { runs, calls, clock } = harness({ hangMs: 120_000 });
    assert.equal((await runs.collect('pcb-A', 45_000)).status, 'running');
    clock.now += 80_000;
    const hung = await runs.collect('pcb-A', 45_000);
    assert.equal(hung.status, 'aborted');
    assert.match((hung as { reason: string }).reason, /125 s/);
    // Still hung: no second native check is stacked on top.
    assert.equal((await runs.collect('pcb-A', 45_000)).status, 'aborted');
    assert.equal(calls.length, 1);
    // A slow run that finally finishes is still collected.
    calls[0].resolve(RESULT);
    await flush();
    assert.equal((await runs.collect('pcb-A', 10)).status, 'done');
});

test('a real Error and a malformed result still throw, and the next call starts over', async () => {
    const { runs, calls } = harness();
    const first = runs.collect('pcb-A', 10);
    await flush();
    calls[0].reject(new Error('native DRC failed'));
    await flush();
    await assert.rejects(first.then(r => r.status === 'running' ? runs.collect('pcb-A', 10) : r), /native DRC failed/);
    const second = runs.collect('pcb-A', 10);
    await flush();
    calls[1].resolve({ success: true });
    await flush();
    await assert.rejects(second.then(r => r.status === 'running' ? runs.collect('pcb-A', 10) : r), /did not return detailed results/);
    assert.equal(calls.length, 2);
});

test('two PCB documents run independently', async () => {
    const { runs, calls } = harness();
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    assert.equal((await runs.collect('pcb-B', 10)).status, 'running');
    assert.equal(calls.length, 2);
    calls[1].resolve(RESULT);
    await flush();
    assert.equal((await runs.collect('pcb-B', 10)).status, 'done');
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
});

test('forget (after sync_current_document) and expiry let a hung document start again', async () => {
    const { runs, calls, clock } = harness({ hangMs: 100, expireMs: 1000 });
    await runs.collect('pcb-A', 200);
    assert.equal((await runs.collect('pcb-A', 10)).status, 'aborted');
    runs.forget('pcb-A');
    await runs.collect('pcb-A', 10);
    assert.equal(calls.length, 2);
    clock.now += 2000;
    await runs.collect('pcb-A', 10);
    assert.equal(calls.length, 3);
});

test('a run that finishes while another document is active carries a warning', async () => {
    const { runs, calls } = harness({ active: 'page-other' });
    await runs.collect('pcb-A', 10);
    calls[0].resolve(RESULT);
    await flush();
    const result = await runs.collect('pcb-A', 10);
    assert.equal(result.status, 'done');
    assert.match((result as { warning?: string }).warning ?? '', /Another document \(page-other\)/);
});

test('runFresh waits for a run in flight, then starts its own; a hung one is refused', async () => {
    const { runs, calls, clock } = harness({ hangMs: 1000 });
    await runs.collect('pcb-A', 10);
    const fresh = runs.runFresh('pcb-A');
    await flush();
    assert.equal(calls.length, 1);
    calls[0].resolve(RESULT);
    await flush(); await flush();
    assert.equal(calls.length, 2);
    calls[1].resolve([{ name: 'after edits', list: [] }]);
    assert.deepEqual(await fresh, [{ name: 'after edits', list: [] }]);

    await runs.collect('pcb-B', 10);
    clock.now += 5000;
    await assert.rejects(runs.runFresh('pcb-B'), /sync_current_document/);
});

test('routing verification goes through the runner: it waits for a check in flight and returns compact categories', async () => {
    const { runs, calls } = harness();
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    const routed = routingDrc(200, runs, async () => 'pcb-A');
    await flush();
    // No second native check on top of the one check_pcb_drc started.
    assert.equal(calls.length, 1);
    calls[0].resolve(RESULT);
    await flush(); await flush();
    assert.equal(calls.length, 2);
    const finding = { errorType: 'Clearance Error', obj1: { suffix: '(NET_A): R1_1' }, obj2: { suffix: '(NET_B): R2_1' } };
    calls[1].resolve([{ name: 'Clearance Error', list: [{ name: 'Track to Pad', list: [finding, finding] }] }]);
    const categories = await routed;
    assert.equal(categories.length, 1);
    assert.equal(categories[0].violation_count, 2);
    assert.equal(categories[0].list[0].name, 'Track to Pad');
    assert.equal(categories[0].list[0].list[0].obj1, '(NET_A): R1_1');
});

test('routing verification refuses a hung run and needs an active PCB', async () => {
    const { runs, clock } = harness({ hangMs: 1000 });
    await runs.collect('pcb-A', 10);
    clock.now += 5000;
    await assert.rejects(routingDrc(200, runs, async () => 'pcb-A'), /DRC hung/);
    await assert.rejects(routingDrc(200, runs, async () => undefined), /Open the target PCB/);
});

test('a routing run that its caller stopped waiting for is joined by check_pcb_drc and marked as started earlier', async () => {
    const { runs, calls } = harness();
    void routingDrc(200, runs, async () => 'pcb-A').catch(() => undefined);
    await flush();
    assert.equal(calls.length, 1);
    assert.equal((await runs.collect('pcb-A', 10)).status, 'running');
    assert.equal(calls.length, 1);
    calls[0].resolve(RESULT);
    await flush();
    const collected = await runs.collect('pcb-A', 10);
    assert.equal(collected.status, 'done');
    assert.equal(collected.status === 'done' && collected.started_by_earlier_call, true);
});

test('the wait budget defaults, caps at the hang threshold and ends before the command deadline', () => {
    assert.equal(drcWaitMs(undefined), 45_000);
    assert.equal(drcWaitMs(500_000), 120_000);
    assert.equal(drcWaitMs(60_000, 1_000 + 30_000, 1_000), 25_000);
    assert.equal(drcWaitMs(60_000, 1_000, 2_000), 0);
});
