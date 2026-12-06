import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const runtime = buildSync({
    entryPoints: [join(__dirname, '../src/eda/editor-timers.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
}).outputFiles[0].text;

type Timers = { yieldToEventLoop(): Promise<void>; shortDelay(ms: number): Promise<void>; SHORT_DELAY_MAX_MS: number };
type TimerCall = { ms: number; fired: boolean };

/** Load a fresh copy with its own timer spy; `fire` decides whether a scheduled timer really runs. */
function load(options: { channel?: unknown; fire?: (ms: number) => boolean; now?: () => number; fastProbe?: boolean } = {}) {
    const calls: TimerCall[] = [];
    const fire = options.fire ?? (() => true);
    const module = { exports: {} as Timers };
    const context: Record<string, unknown> = {
        module, exports: module.exports,
        setTimeout(callback: () => void, ms = 0) {
            const call = { ms, fired: false };
            calls.push(call);
            if (!fire(ms)) return 0;
            // Short waits run fast; the 1 s channel check keeps its real length so a busy test run cannot fail it.
            const real = ms >= 1000 && !options.fastProbe ? ms : Math.min(ms, 5);
            return setTimeout(() => { call.fired = true; callback(); }, real);
        },
        clearTimeout(handle: ReturnType<typeof setTimeout>) { clearTimeout(handle); },
        MessageChannel: 'channel' in options ? options.channel : MessageChannel,
        ...(options.now ? { Date: { now: options.now } } : {}),
    };
    runInNewContext(runtime, context);
    return { timers: module.exports, calls };
}

test('yields hop through a MessageChannel instead of a throttled timer', async () => {
    const { timers, calls } = load();
    await timers.yieldToEventLoop();
    // The first yield checks the channel against one timer; that timer is cleared once the message arrives.
    assert.equal(calls.length, 1);
    assert.equal(calls[0].fired, false);
    for (let i = 0; i < 1000; i++) await timers.yieldToEventLoop();
    assert.equal(calls.length, 1, 'no timer per yield');
});

test('concurrent yields during the first check all resolve', async () => {
    const { timers, calls } = load();
    await Promise.all(Array.from({ length: 50 }, () => timers.yieldToEventLoop()));
    assert.equal(calls.length, 1);
});

test('without MessageChannel the yield falls back to setTimeout(0)', async () => {
    const { timers, calls } = load({ channel: undefined });
    await timers.yieldToEventLoop();
    await timers.yieldToEventLoop();
    assert.deepEqual(calls.map(call => call.ms), [0, 0]);
});

test('a MessageChannel that never delivers falls back to timers instead of hanging', async () => {
    class DeadChannel {
        port1 = { onmessage: null, postMessage() {} };
        port2 = { onmessage: null, postMessage() {} };
    }
    const { timers, calls } = load({ channel: DeadChannel, fastProbe: true });
    await timers.yieldToEventLoop();
    assert.equal(calls.length, 1, 'the probe timer ended the first yield');
    assert.equal(calls[0].fired, true);
    await timers.yieldToEventLoop();
    await timers.shortDelay(30);
    assert.deepEqual(calls.slice(1).map(call => call.ms), [0, 30]);
});

test('shortDelay ends when the clock passes, even if its timer is held back', async () => {
    let clock = 1_000;
    // Every timer is held back, as in a background window; only the channel moves time forward.
    const { timers, calls } = load({ fire: () => false, now: () => (clock += 5) });
    const started = clock;
    await timers.shortDelay(100);
    assert.ok(clock - started >= 100, `clock advanced ${clock - started} ms`);
    assert.ok(calls.every(call => !call.fired), 'no timer fired');
    assert.ok(calls.some(call => call.ms === 100), 'raced against an ordinary timer');
});

test('shortDelay also ends on its timer while the channel is slow', async () => {
    // The clock does not move, so only the racing timer can end the wait.
    const { timers, calls } = load({ now: () => 0 });
    await timers.shortDelay(50);
    assert.ok(calls.some(call => call.ms === 50 && call.fired));
});

test('long waits stay on setTimeout', async () => {
    const { timers, calls } = load({ fastProbe: true });
    await timers.shortDelay(timers.SHORT_DELAY_MAX_MS + 1);
    assert.deepEqual(calls.map(call => call.ms), [timers.SHORT_DELAY_MAX_MS + 1]);
    await timers.shortDelay(0);
    assert.equal(calls.length, 2, 'a zero wait is one yield (first channel check)');
});

test('a sandbox binding that hides MessageChannel falls back to the host global', async () => {
    const calls: number[] = [];
    const module = { exports: {} as Timers };
    runInNewContext(runtime, {
        module, exports: module.exports, MessageChannel: undefined, globalThis: { MessageChannel },
        setTimeout(callback: () => void, ms = 0) { calls.push(ms); return setTimeout(callback, ms); },
        clearTimeout,
    });
    for (let i = 0; i < 20; i++) await module.exports.yieldToEventLoop();
    assert.deepEqual(calls, [1000], 'only the first-use check used a timer');
});

test('a channel that failed its check is tried again later', async () => {
    let clock = 0;
    let alive = false;
    class FlakyChannel {
        port1: { onmessage: ((event: unknown) => void) | null; postMessage(): void } = { onmessage: null, postMessage() {} };
        port2 = { onmessage: null, postMessage: () => { if (alive) setImmediate(() => this.port1.onmessage?.({})); } };
    }
    const { timers, calls } = load({ channel: FlakyChannel, fastProbe: true, now: () => clock });
    await timers.yieldToEventLoop();
    await timers.yieldToEventLoop();
    assert.deepEqual(calls.map(call => call.ms), [1000, 0], 'fell back to timers');
    alive = true;
    clock += 61_000;
    await timers.yieldToEventLoop();
    const checked = calls.length;
    for (let i = 0; i < 10; i++) await timers.yieldToEventLoop();
    assert.equal(calls.length, checked, 'back on the channel after the retry');
});

test('a channel whose postMessage throws falls back to timers, at the first use or later', async () => {
    let broken = true;
    class ThrowingChannel {
        port1: { onmessage: ((event: unknown) => void) | null; postMessage(): void } = { onmessage: null, postMessage() {} };
        port2 = { onmessage: null, postMessage: () => {
            if (broken) throw new Error('post failed');
            setImmediate(() => this.port1.onmessage?.({}));
        } };
    }
    const first = load({ channel: ThrowingChannel, fastProbe: true });
    await first.timers.yieldToEventLoop();
    await first.timers.yieldToEventLoop();
    assert.deepEqual(first.calls.map(call => call.ms), [1000, 0], 'the first check failed and timers took over');

    broken = false;
    const later = load({ channel: ThrowingChannel, fastProbe: true });
    await later.timers.yieldToEventLoop();
    assert.equal(later.calls.length, 1, 'channel in use');
    broken = true;
    await later.timers.yieldToEventLoop();
    await later.timers.yieldToEventLoop();
    await later.timers.shortDelay(20);
    assert.deepEqual(later.calls.slice(1).map(call => call.ms), [0, 0, 20], 'no stale waiter, every call resolved');
});

test('the yield that write loops import from utils is the channel yield', async () => {
    // Write loops call utils.yieldToEventLoop; it must not fall back to a throttled setTimeout(0) per item.
    const utils = buildSync({
        entryPoints: [join(__dirname, '../src/eda/utils.ts')],
        bundle: true, write: false, platform: 'node', format: 'cjs',
        external: ['@copilot/shared/types/eda'],
    }).outputFiles[0].text;
    const calls: number[] = [];
    const module = { exports: {} as { yieldToEventLoop(): Promise<void> } };
    runInNewContext(utils, {
        module, exports: module.exports, require: () => ({}), MessageChannel,
        eda: { sys_Environment: { getEditorCurrentVersion: () => '2.0.0' } },
        setTimeout(callback: () => void, ms = 0) { calls.push(ms); return setTimeout(callback, Math.min(ms, 1000)); },
        clearTimeout,
    });
    for (let i = 0; i < 1000; i++) await module.exports.yieldToEventLoop();
    assert.deepEqual(calls, [1000], 'only the first-use channel check used a timer');
});
