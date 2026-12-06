/**
 * Short waits and event-loop yields for editor work.
 *
 * EasyEDA throttles timers while its window is in the background: setTimeout(0) and short sleeps take about
 * a second each. A loop that yields after every created primitive then slows to one primitive per second.
 * A MessageChannel message is a macrotask that is not throttled, so yields and short settle or poll delays
 * use it. Long deadline timers (watchdogs, heartbeats) stay on setTimeout.
 *
 * This module has no editor dependencies, so tests and every caller can load it directly.
 */

type Port = {
    onmessage: ((event: unknown) => void) | null;
    postMessage(message: unknown): void;
    close?(): void;
    ref?(): void;
    unref?(): void;
};
type Channel = { port1: Port; port2: Port };
type ChannelConstructor = new () => Channel;

/** Delays above this stay on setTimeout: a long wait should not keep the event loop busy. */
export const SHORT_DELAY_MAX_MS = 1_000;
/** How long the first tick may take before the channel is judged unusable. */
const PROBE_TIMEOUT_MS = 1_000;
/** A channel that failed its check (perhaps only because the editor was busy) is tried again after this. */
const PROBE_RETRY_MS = 60_000;

let channel: Channel | undefined;
let waiting: Array<() => void> = [];
let mode: 'unknown' | 'probing' | 'channel' | 'timer' = 'unknown';
let probe: Promise<void> | undefined;
let retryAt: number | undefined;

function channelConstructor(): ChannelConstructor | undefined {
    // JLCEDA's with(sandbox) can shadow host globals with undefined bindings; fall back to globalThis.
    if (typeof MessageChannel === 'function') return MessageChannel as unknown as ChannelConstructor;
    const host = typeof globalThis === 'object' ? globalThis as { MessageChannel?: unknown } : undefined;
    return typeof host?.MessageChannel === 'function' ? host.MessageChannel as ChannelConstructor : undefined;
}

function timerDelay(ms: number) {
    return new Promise<void>(resolve => { setTimeout(resolve, ms); });
}

function openChannel(): Channel | undefined {
    if (channel) return channel;
    const Constructor = channelConstructor();
    if (!Constructor) return undefined;
    try {
        const created = new Constructor();
        created.port1.onmessage = () => {
            const next = waiting.shift();
            // Node keeps the process alive for a referenced port; hold it only while a tick is pending.
            if (!waiting.length) created.port1.unref?.();
            next?.();
        };
        created.port1.unref?.();
        channel = created;
        return channel;
    } catch {
        return undefined;
    }
}

/** One macrotask hop through the channel. Rejects, without leaving a waiter behind, if the post throws. */
function tick(port: Channel): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        waiting.push(resolve);
        if (waiting.length === 1) port.port1.ref?.();
        try {
            port.port2.postMessage(0);
        } catch (error) {
            const index = waiting.lastIndexOf(resolve);
            if (index >= 0) waiting.splice(index, 1);
            if (!waiting.length) port.port1.unref?.();
            reject(error);
        }
    });
}

/** Stop using the channel for a while and release anything still waiting on it. */
function fallBackToTimers() {
    mode = 'timer';
    retryAt = Date.now() + PROBE_RETRY_MS;
    dropChannel();
}

function dropChannel() {
    const pending = waiting;
    waiting = [];
    try { channel?.port1.close?.(); } catch { /* Already closed. */ }
    channel = undefined;
    for (const resolve of pending) resolve();
}

/**
 * The first tick is checked against a timer, so a MessageChannel that exists but never delivers
 * makes callers fall back to setTimeout instead of hanging every write loop.
 */
function useChannel(): Channel | undefined {
    if (mode === 'timer' && retryAt !== undefined && Date.now() >= retryAt) mode = 'unknown';
    if (mode === 'timer') return undefined;
    const port = openChannel();
    if (!port) {
        mode = 'timer';
        retryAt = undefined;
        return undefined;
    }
    return port;
}

async function channelTick(): Promise<boolean> {
    if (mode === 'probing') await probe;
    const port = useChannel();
    if (!port) return false;
    if (mode === 'channel') {
        try {
            await tick(port);
            return true;
        } catch {
            fallBackToTimers();
            return false;
        }
    }
    mode = 'probing';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delivered = false;
    probe = Promise.race([
        tick(port).then(() => { delivered = true; }, () => undefined),
        new Promise<void>(resolve => { timer = setTimeout(resolve, PROBE_TIMEOUT_MS); }),
    ]).then(() => {
        clearTimeout(timer);
        if (delivered) mode = 'channel';
        else fallBackToTimers();
    });
    await probe;
    return true;
}

/** Let the editor process pending events and repaint between items of a long write loop. */
export async function yieldToEventLoop(): Promise<void> {
    if (!await channelTick()) await timerDelay(0);
}

/**
 * Wait about `ms` milliseconds (settle and poll delays). Up to SHORT_DELAY_MAX_MS this hops through the
 * channel until the time has passed, racing a normal timer, so it ends on time in a background window too.
 * Longer waits use setTimeout.
 */
export async function shortDelay(ms: number): Promise<void> {
    const wait = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    if (wait === 0) return yieldToEventLoop();
    if (wait > SHORT_DELAY_MAX_MS || !await channelTick()) return timerDelay(wait);
    const until = Date.now() + wait;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const timed = new Promise<void>(resolve => { timer = setTimeout(resolve, wait); });
    const spun = (async () => {
        while (!done && Date.now() < until) {
            if (!await channelTick()) {
                await timed;
                return;
            }
        }
    })();
    try {
        await Promise.race([timed, spun]);
    } finally {
        done = true;
        clearTimeout(timer);
    }
}
