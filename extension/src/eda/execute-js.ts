import { EXECUTE_JS_TIMEOUT_MS, type ExecuteJsWireResult } from '@copilot/shared/types/execute-js';
import { MCP_TIMEOUT_MESSAGE } from '../mcp-command-timeout';
import { withTimeout } from '../timeout';
import { createLogCapture, type LogCapture } from './execute-js-console';
import { executeJsRuns, type ExecuteJsRuns } from './execute-js-runs';

function isBlob(value: unknown): value is Blob {
    if (!value || typeof value !== 'object') return false;
    // API values may originate in a different editor frame, where instanceof is insufficient.
    return (typeof Blob !== 'undefined' && value instanceof Blob)
        || (['[object Blob]', '[object File]'].includes(Object.prototype.toString.call(value))
            && typeof (value as Blob).arrayBuffer === 'function');
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
    return value instanceof ArrayBuffer || Object.prototype.toString.call(value) === '[object ArrayBuffer]';
}

// Encode in bounded chunks without spread/apply argument limits or browser-only helpers.
export function base64(bytes: Uint8Array): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const chunks: string[] = [];
    let chunk = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = bytes[i + 1];
        const c = bytes[i + 2];
        chunk += alphabet[a >> 2] + alphabet[((a & 3) << 4) | ((b ?? 0) >> 4)]
            + (i + 1 < bytes.length ? alphabet[((b & 15) << 2) | ((c ?? 0) >> 6)] : '=')
            + (i + 2 < bytes.length ? alphabet[c & 63] : '=');
        if (chunk.length >= 32_768) {
            chunks.push(chunk);
            chunk = '';
        }
    }
    chunks.push(chunk);
    return chunks.join('');
}

function errorMessage(error: unknown): string {
    try {
        return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    } catch {
        return 'An error was thrown that could not be converted to text.';
    }
}

type Phase = NonNullable<ExecuteJsWireResult['error']>['phase'];
type Serialized = ExecuteJsWireResult['result'];

const LATE_SERIALIZE_TIMEOUT_MS = 10_000;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as
    new (...args: string[]) => (...values: unknown[]) => Promise<unknown>;

function binaryKind(value: unknown) {
    const tag = Object.prototype.toString.call(value).slice(8, -1);
    return /^[AEIO]/.test(tag) ? `an ${tag}` : `a ${tag}`;
}

async function serializeResult(result: unknown, signal?: AbortSignal): Promise<Serialized> {
    if (isBlob(result)) {
        const buffer = await result.arrayBuffer();
        signal?.throwIfAborted();
        return {
            kind: 'binary',
            base64: base64(new Uint8Array(buffer)),
            mime_type: result.type || 'application/octet-stream',
        };
    }
    if (isArrayBuffer(result) || ArrayBuffer.isView(result)) {
        const bytes = isArrayBuffer(result)
            ? new Uint8Array(result)
            : new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
        return { kind: 'binary', base64: base64(bytes), mime_type: 'application/octet-stream' };
    }
    if (typeof result === 'function' || typeof result === 'symbol') {
        throw new Error('Return JSON-compatible data, a Blob, an ArrayBuffer or a typed array.');
    }
    // Remember where each object sits, so an error can name the key path of a nested binary value.
    const paths = new WeakMap<object, string>();
    const json = JSON.stringify(result, function (this: unknown, key: string, value: unknown) {
        const holder = this;
        const parent = holder && typeof holder === 'object' ? paths.get(holder) : undefined;
        const path = parent === undefined ? 'result'
            : Array.isArray(holder) ? `${parent}[${key}]`
            : /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}.${key}` : `${parent}[${JSON.stringify(key)}]`;
        if (isBlob(value) || isArrayBuffer(value) || ArrayBuffer.isView(value)) {
            throw new Error(`Return binary data directly, not nested inside a JSON object (found ${binaryKind(value)} at ${path}). `
                + 'Return it alone, or base64 it in the script to return several.');
        }
        if (typeof value === 'function' || typeof value === 'symbol') {
            throw new Error('Return plain JSON data; functions and symbols cannot be serialized.');
        }
        if (value && typeof value === 'object') paths.set(value, path);
        return value;
    });
    return { kind: 'json', json: json ?? 'null' };
}

/** Bind the per-run console as a parameter; fall back when the script declares its own `console`. */
function compile(code: string, capture: LogCapture) {
    try {
        return new AsyncFunction('eda', 'inputs', 'console', code);
    } catch (error) {
        if (!(error instanceof SyntaxError) || !/\bconsole\b/.test(error.message)) throw error;
        const fn = new AsyncFunction('eda', 'inputs', code);
        capture.entries.push({ level: 'warn', text: '[execute_js] Log capture is off: the script declares its own console binding.' });
        return fn;
    }
}

const REVOKED_ACCESS = /Cannot read propert(?:y|ies) of undefined|is not a function/;

function duration(ms: number) {
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

/**
 * At the timeout the script's eda copy is emptied, so its next eda.* access throws a TypeError that looks like
 * an EasyEDA API fault. Say what most likely happened, and keep the original text.
 */
function lateError(error: unknown, revoked: Revoked | undefined): NonNullable<ExecuteJsWireResult['error']> {
    const message = errorMessage(error);
    let name: unknown;
    try { name = (error as { name?: unknown } | null)?.name; } catch { /* Keep the plain message. */ }
    if (revoked === undefined || name !== 'TypeError' || !REVOKED_ACCESS.test(message)) return { phase: 'execute', message };
    // The same cleanup runs when the request is cancelled or its connection closes; say which one it was.
    const cause = revoked.reason === MCP_TIMEOUT_MESSAGE ? 'the timeout'
        : revoked.reason === BACKGROUND_CANCEL_REASON ? 'cancel_operation' : `the request ended (${revoked.reason})`;
    return { phase: 'execute', revoked: true, message: `Stopped after ${cause}: execute_js revoked eda at ${duration(revoked.afterMs)}, `
        + `so the script most likely failed at its next eda call (${message}). Changes made before that stay applied.` };
}

type Revoked = { afterMs: number; reason: string };

/** Revoke reason of a background run stopped with execute-js-cancel (cancel_operation). */
const BACKGROUND_CANCEL_REASON = 'background run cancelled';

function abortReason(reason: unknown) {
    try { return reason instanceof Error ? reason.message : String(reason); }
    catch { return 'unknown reason'; }
}

/** Outcome of a script that kept running after its timeout reply. Never rejects. */
async function settleLate(run: Promise<unknown>, checkpoint: string | null, capture: LogCapture,
    revoked: () => Revoked | undefined): Promise<ExecuteJsWireResult> {
    let value: unknown;
    try {
        value = await run;
    } catch (error) {
        return { checkpoint, result: null, error: lateError(error, revoked()), ...capture.snapshot() };
    }
    try {
        const result = await withTimeout(signal => serializeResult(value, signal), LATE_SERIALIZE_TIMEOUT_MS, 'Serialization timed out.');
        return { checkpoint, result, ...capture.snapshot() };
    } catch (error) {
        return { checkpoint, result: null, error: { phase: 'serialize', message: errorMessage(error) }, ...capture.snapshot() };
    }
}

export type ExecuteJavaScriptOptions = {
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Run ID chosen by MCP, so it can ask about a late finish even if the timeout reply is lost. */
    runId?: unknown;
    /** Where late outcomes are kept; null disables tracking. */
    runs?: ExecuteJsRuns | null;
    /** Real console to forward script output to. */
    console?: Console;
    /**
     * Reply as soon as the script has started, instead of when it returns. The script keeps running with its
     * eda scope (the timeout does not revoke it) and its outcome is kept in `runs` like a late result.
     * Needs run tracking; without it the script runs in the foreground.
     */
    detach?: boolean;
};

/** Timeout releases the caller, but cannot cancel already-started native actions. */
export async function executeJavaScript(
    code: string,
    api: unknown,
    createCheckpoint: () => Promise<string | null>,
    inputs: Record<string, string> = {},
    options: ExecuteJavaScriptOptions = {},
): Promise<ExecuteJsWireResult> {
    const runs = options.runs === undefined ? executeJsRuns : options.runs;
    const runId = runs?.id(options.runId) ?? '';
    const startedAt = Date.now();
    // Status queries are answered outside the command queue, so they can arrive while this run is still going.
    runs?.started(runId, startedAt);
    const capture = createLogCapture(options.console ?? globalThis.console);
    let checkpoint: string | null = null;
    let phase = 'checkpoint' as Phase;
    let userRun = undefined as Promise<unknown> | undefined;
    let executionSignal: AbortSignal | undefined;
    let scopeApi: object | undefined;
    let revoked: Revoked | undefined;
    const clearScope = (reason?: string) => {
        // Shallow cleanup only: nested namespaces belong to the real editor API.
        // Saved references and native calls already in flight are not revoked.
        if (!scopeApi) return;
        for (const key of Reflect.ownKeys(scopeApi)) Reflect.deleteProperty(scopeApi, key);
        revoked ??= { afterMs: Date.now() - startedAt, reason: reason ?? abortReason(executionSignal?.reason) };
    };
    const onAbort = () => clearScope();
    const detach = options.detach === true && runs !== null;
    let reply: ExecuteJsWireResult;
    try {
        reply = await withTimeout(async signal => {
            executionSignal = signal;
            signal.addEventListener('abort', onAbort, { once: true });
            checkpoint = await createCheckpoint();
            signal.throwIfAborted();
            if (!checkpoint) throw new Error('Could not create a checkpoint; JavaScript was not executed.');

            phase = 'execute';
            scopeApi = { ...(api as object) };
            // Compilation itself reports syntax errors; no separate parser or preflight execution.
            userRun = compile(code, capture)(scopeApi, inputs, capture.console);
            if (detach) {
                // From here the script is on its own: no timeout revokes its scope, only execute-js-cancel.
                signal.removeEventListener('abort', onAbort);
                runs!.late(runId, startedAt, settleLate(userRun, checkpoint, capture, () => revoked),
                    () => clearScope(BACKGROUND_CANCEL_REASON));
                return { checkpoint, result: null, pending: { runId }, detached: true as const };
            }
            const result: unknown = await userRun;
            signal.throwIfAborted();

            phase = 'serialize';
            return { checkpoint, result: await serializeResult(result, signal) };
        }, Math.min(options.timeoutMs ?? EXECUTE_JS_TIMEOUT_MS, EXECUTE_JS_TIMEOUT_MS), MCP_TIMEOUT_MESSAGE, options.signal);
    } catch (error) {
        reply = { checkpoint, result: null, error: { phase, message: errorMessage(error) } };
        // Only a wait that ended while the script was still executing has a later outcome to report.
        // A checkpoint-phase timeout never runs the script; a serialize-phase timeout comes after it returned.
        if (executionSignal?.aborted && phase === 'execute' && userRun && runs) {
            runs.late(runId, startedAt, settleLate(userRun, checkpoint, capture, () => revoked));
            reply.pending = { runId };
        }
    } finally {
        executionSignal?.removeEventListener('abort', onAbort);
    }
    if (!reply.pending) runs?.replied(runId, startedAt);
    return { ...reply, ...capture.snapshot() };
}
