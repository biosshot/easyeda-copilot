import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import * as z from 'zod/v4';
import {
    EXECUTE_JS_MAX_CODE_BYTES, EXECUTE_JS_MAX_INPUT_BYTES, EXECUTE_JS_TIMEOUT_MS,
    type ExecuteJsCancelStatus, type ExecuteJsLogEntry, type ExecuteJsRunStatus, type ExecuteJsWireResult,
} from '@copilot/shared/types/execute-js';
import type { Bridge } from '../bridge';
import { abortable, currentSignal, currentTarget, withTarget } from '../operations/cancellation';
import { asPageLockedError, pageLockedToolResult } from '../bridge/page-leases';
import { DOCS_DIR, TEMP_DIR } from '../utils/dirs';
import { inlineTextResult as textResult, MAX_INLINE_RESPONSE_BYTES } from '../utils/tool-result';
import { managedMutationHandler, type ManagedToolExtra } from './handler';
import { documentUuidInput } from '../operations/document-target';

export const ExecuteJsInputSchema = z.object({
    code: z.string().min(1).max(EXECUTE_JS_MAX_CODE_BYTES).optional()
        .describe('JavaScript async-function body. Use return for the result; await all changes.'),
    file_path: z.string().min(1).max(4096).optional()
        .describe('Absolute path to a UTF-8 JavaScript file on the MCP host. Alternative to code.'),
    input_files: z.record(z.string().min(1).max(128), z.union([
        z.string().min(1).max(4096),
        z.object({
            path: z.string().min(1).max(4096),
            encoding: z.enum(['utf8', 'json']).optional(),
        }),
    ])).optional().describe('Named UTF-8 files on the MCP host: inputs[name] is the file text, trailing newline included (trim scalar values). Each value is an absolute path string or {path}; {path, encoding: "json"} parses the file on the MCP host and gives the script the parsed value. Combined maximum 512 MiB. Data is passed separately from code.'),
    document_uuid: documentUuidInput(),
    background: z.boolean().optional()
        .describe('Start the script and return at once with still_running {run_id, background: true}; collect the result and logs with wait_operation, stop it with cancel_operation. '
            + 'Not bound by the 58-second budget. Runs on the active tab only (open_document first). Later commands run while it goes, so use it for read-only or self-contained jobs. Default false.'),
}).refine(value => (value.code !== undefined) !== (value.file_path !== undefined), {
    message: 'Provide exactly one of code or file_path.',
});

const ARTIFACT_DIR = join(TEMP_DIR, 'responses');
const extensions: Record<string, string> = {
    'application/json': 'json', 'text/plain': 'txt', 'image/png': 'png',
    'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'application/pdf': 'pdf',
    'application/zip': 'zip',
};

const GENERIC_MIME = new Set(['application/octet-stream', 'binary/octet-stream', 'application/x-zip-compressed']);
/**
 * Known file signatures, for binary results whose MIME type is missing or generic (EasyEDA PDF exports, library zips).
 * Office and other zip-based formats share the zip signature, so it applies only when the declared type says nothing.
 */
const MAGIC: Array<[number[], string, { genericOnly?: boolean }?]> = [
    [[0x25, 0x50, 0x44, 0x46, 0x2d], 'application/pdf'],
    [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png'],
    [[0xff, 0xd8, 0xff], 'image/jpeg'],
    [[0x50, 0x4b, 0x03, 0x04], 'application/zip', { genericOnly: true }],
];
const sniff = (data: Uint8Array, declared: string) => MAGIC.find(([magic, , options]) =>
    (!options?.genericOnly || GENERIC_MIME.has(declared)) && magic.every((byte, i) => data[i] === byte))?.[1];

async function saveArtifact(data: string | Uint8Array, mimeType: string) {
    const mime = mimeType.split(';')[0].trim().toLowerCase();
    let mime_type = mime.length <= 100 && /^[\w.+-]+\/[\w.+-]+$/.test(mime)
        ? mime : 'application/octet-stream';
    if (typeof data !== 'string' && !extensions[mime_type]) mime_type = sniff(data, mime_type) ?? mime_type;
    const extension = extensions[mime_type] ?? 'bin';
    const path = join(ARTIFACT_DIR, `${randomUUID()}.${extension}`);
    await fs.mkdir(ARTIFACT_DIR, { recursive: true });
    await fs.writeFile(path, data, { flag: 'wx' });
    return { path, mime_type, bytes: typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength,
        ...(extension === 'bin' ? { note: 'Unsupported format; saved as binary.' } : {}) };
}

type ExecuteJsResult = {
    checkpoint: string | null;
    result: unknown;
    artifacts: Awaited<ReturnType<typeof saveArtifact>>[];
    logs?: ExecuteJsLogEntry[];
    logs_omitted?: number;
    [extra: string]: unknown;
};
const artifactError = 'Could not save the response artifact. Payload withheld; changes may already have been applied.';
// Room for the operation_id that the managed-operation wrapper adds after this response is built.
const LOG_TRIM_RESERVE_BYTES = 256;

const fits = (value: unknown, reserve = 0) => Buffer.byteLength(JSON.stringify(textResult(value))) <= MAX_INLINE_RESPONSE_BYTES - reserve;

/** Chatty logs must not push a small result into a file: keep the first entries inline and save all of them. */
async function trimLogs(payload: ExecuteJsResult): Promise<ExecuteJsResult | undefined> {
    if (!payload.logs?.length) return undefined;
    const { logs, logs_omitted: omitted = 0, ...rest } = payload;
    if (!fits({ ...rest, logs: [], logs_omitted: logs.length + omitted, logs_artifact: { path: '', mime_type: 'application/json', bytes: 0 } }, LOG_TRIM_RESERVE_BYTES)) {
        return undefined;
    }
    const logs_artifact = await saveArtifact(JSON.stringify({ logs, ...(omitted ? { logs_omitted: omitted } : {}) }), 'application/json');
    let kept = 0;
    const candidate = (count: number) => ({ ...rest, logs: logs.slice(0, count), logs_omitted: logs.length - count + omitted, logs_artifact });
    while (kept < logs.length && fits(candidate(kept + 1), LOG_TRIM_RESERVE_BYTES)) kept++;
    return candidate(kept);
}

const FLAG_KEYS = ['completed_after_timeout', 'background', 'settled_after_ms', 'still_running', 'late_completion'] as const;
/** Status fields that must stay visible when the payload itself moves to a file. */
function smallFlags(payload: ExecuteJsResult) {
    return Object.fromEntries(FLAG_KEYS.filter(key => payload[key] !== undefined).map(key => [key, payload[key]]));
}

async function response(payload: ExecuteJsResult, isError = false): Promise<CallToolResult> {
    try {
        let result: CallToolResult = { ...textResult(payload), ...(isError ? { isError: true } : {}) };
        if (Buffer.byteLength(JSON.stringify(result)) <= MAX_INLINE_RESPONSE_BYTES) return result;
        const trimmed = await trimLogs(payload);
        if (trimmed) return { ...textResult(trimmed), ...(isError ? { isError: true } : {}) };
        const artifact = await saveArtifact(JSON.stringify(payload), 'application/json');
        result = { ...textResult({ checkpoint: payload.checkpoint, result: null, artifacts: [artifact],
            ...(payload.logs ? { logs_omitted: payload.logs.length + (payload.logs_omitted ?? 0) } : {}),
            ...smallFlags(payload) }),
        ...(isError ? { isError: true } : {}) };
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_INLINE_RESPONSE_BYTES) throw new Error('Artifact path too long.');
        return result;
    } catch {
        return { ...textResult({ checkpoint: payload.checkpoint, result: { error: { phase: 'artifact', message: artifactError } },
            artifacts: [] }), isError: true };
    }
}

function publicLogs(reply: ExecuteJsWireResult) {
    return {
        ...(Array.isArray(reply.logs) && reply.logs.length ? { logs: reply.logs } : {}),
        ...(typeof reply.logsOmitted === 'number' && reply.logsOmitted > 0 ? { logs_omitted: reply.logsOmitted } : {}),
    };
}

/** Turn an extension reply into the public result. `extra` fields are added to the payload. */
async function replyResult(reply: ExecuteJsWireResult, extra: Record<string, unknown> = {}): Promise<CallToolResult> {
    const checkpoint = reply.checkpoint ?? null;
    const base = { checkpoint, ...publicLogs(reply), ...extra };
    if (reply.error) return response({ ...base, result: { error: reply.error }, artifacts: [] }, true);
    if (reply.result?.kind === 'binary') {
        let artifact: Awaited<ReturnType<typeof saveArtifact>>;
        try { artifact = await saveArtifact(Buffer.from(reply.result.base64, 'base64'), reply.result.mime_type); }
        catch { return response({ ...base, result: { error: { phase: 'artifact', message: artifactError } }, artifacts: [] }, true); }
        return response({ ...base, result: null, artifacts: [artifact] });
    }
    if (reply.result?.kind !== 'json') throw new Error('Invalid JavaScript execution response.');
    return response({ ...base, result: JSON.parse(reply.result.json), artifacts: [] });
}

const STATUS_TIMEOUT_MS = 5_000;
const STILL_RUNNING_NOTE = 'The script was still running when the wait ended. It may still change the document. '
    + 'Call wait_operation with this operation_id later to get its final result and logs.';
const BACKGROUND_NOTE = 'The script runs in the background. Call wait_operation with this operation_id to get its result and logs, '
    + 'or cancel_operation to revoke its eda (its next eda call then fails). Other commands run in the meantime.';

/** Ask the extension about a run outside the command queue; only the instance is pinned, so a changed tab does not block it. */
function runQuery<T>(bridge: Pick<Bridge, 'requestEasyEda'>, event: 'execute-js-status' | 'execute-js-cancel', runId: string): Promise<T> {
    const target = currentTarget();
    const signal = AbortSignal.any([AbortSignal.timeout(STATUS_TIMEOUT_MS), ...(currentSignal() ? [currentSignal()!] : [])]);
    return withTarget(target && { instanceId: target.instanceId }, () => abortable(Promise.resolve(
        bridge.requestEasyEda(event, { runId }, STATUS_TIMEOUT_MS, signal),
    ), signal)) as Promise<T>;
}

/** Revoke a background script's eda. Throws when the extension cannot or did not. */
async function cancelBackgroundRun(bridge: Pick<Bridge, 'requestEasyEda'>, runId: string) {
    let reply: ExecuteJsCancelStatus;
    try { reply = await runQuery<ExecuteJsCancelStatus>(bridge, 'execute-js-cancel', runId); }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(/Unknown MCP event/.test(message) ? 'This EasyEDA extension cannot cancel a background script; update it.' : message);
    }
    if (reply?.status === 'cancel_requested' || reply?.status === 'settled') return;
    throw new Error(reply?.status === 'unknown'
        ? 'EasyEDA does not know this run (the editor was reloaded, or the record expired).'
        : `The run could not be cancelled (${String(reply?.status)}).`);
}

/** Ask the extension once whether a timed-out script has finished. Undefined means "no news yet". */
async function lateResult(
    bridge: Pick<Bridge, 'requestEasyEda'>,
    runId: string,
    original: ExecuteJsResult,
    timedOut: unknown,
    background = false,
): Promise<CallToolResult | undefined> {
    let status: ExecuteJsRunStatus;
    try {
        status = await runQuery<ExecuteJsRunStatus>(bridge, 'execute-js-status', runId);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/Unknown MCP event/.test(message)) return undefined;
        return response({ ...original, late_completion: { status: 'unsupported',
            note: 'This EasyEDA extension cannot report late completion; update it. Check the document state before retrying.' } }, true);
    }
    if (!status || typeof status !== 'object' || status.status === 'running') return undefined;
    if (status.status === 'settled') {
        return replyResult(status.result, background
            ? { background: true, settled_after_ms: status.settledAfterMs }
            : { completed_after_timeout: true, settled_after_ms: status.settledAfterMs, timed_out: timedOut });
    }
    if (status.status === 'replied') {
        return response({ ...original, late_completion: { status: 'replied',
            note: 'The script finished and the extension replied, but the reply did not arrive. Its result is unavailable; read the document state.' } }, true);
    }
    return response({ ...original, late_completion: { status: 'unknown',
        note: 'EasyEDA does not know this run: it never started, or the editor was reloaded, or the record expired. Check the document state before retrying.' } }, true);
}

const MISSING_INPUT_ERROR = /"undefined" is not valid JSON|Cannot read properties of undefined/;
const INPUT_REFERENCE = /\binputs(?:\.([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/g;

/**
 * A missing input reads as undefined, and the script then fails with a generic error.
 * Only on such an error, name the inputs the code reads that were not supplied.
 */
function withInputHint(reply: ExecuteJsWireResult, code: string, supplied: string[]): ExecuteJsWireResult {
    if (!reply.error || reply.error.phase !== 'execute' || !MISSING_INPUT_ERROR.test(reply.error.message)) return reply;
    const given = new Set(supplied);
    const missing = [...new Set([...code.matchAll(INPUT_REFERENCE)].map(match => match[1] ?? match[2]))]
        .filter(name => !given.has(name) && !(name in Object.prototype));
    if (!missing.length) return reply;
    const hint = `Possible cause: the script reads ${missing.map(name => `inputs.${name}`).join(', ')}, but input_files has no ${missing.join(', ')} `
        + `(given: ${supplied.length ? supplied.join(', ') : 'none'}).`;
    return { ...reply, error: { ...reply.error, hint } };
}

/** One leading whitespace run, comment or semicolon-terminated string statement (a directive such as 'use strict'). */
const PROLOGUE_ITEM = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|(['"])(?:(?!\1)[^\\\n\r]|\\[\s\S])*\1[ \t]*;/y;
/** A 'use strict' that ends its line without a semicolon (automatic semicolon insertion ends the directive). */
const UNTERMINATED_STRICT = /(['"])use strict\1(?=[ \t]*(?:\/\/[^\n]*)?(?:\r?\n|$))/y;

/**
 * The extension accepts only string inputs, so a json input travels as text and the script parses it first.
 * The parse statement goes after any leading directives, so 'use strict' still applies, and on the line where
 * they end, so line numbers in the script's errors do not move.
 * Computed keys keep names such as __proto__ as ordinary properties.
 */
function withJsonInputs(code: string, names: string[]) {
    const entries = names.map(name => `[${JSON.stringify(name)}]: JSON.parse(inputs[${JSON.stringify(name)}])`).join(', ');
    const parse = `inputs = Object.assign(Object.create(null), inputs, {${entries}}); `;
    let at = 0;
    let end = 0;
    let separator = '';
    for (;;) {
        PROLOGUE_ITEM.lastIndex = at;
        const item = PROLOGUE_ITEM.exec(code);
        if (item) {
            at = PROLOGUE_ITEM.lastIndex;
            if (item[1]) end = at;
            continue;
        }
        UNTERMINATED_STRICT.lastIndex = at;
        if (UNTERMINATED_STRICT.exec(code)) {
            end = UNTERMINATED_STRICT.lastIndex;
            separator = ';';
        }
        break;
    }
    return end ? `${code.slice(0, end)}${separator} ${parse}${code.slice(end)}` : parse + code;
}

export type ExecuteJsOptions = {
    /** Called when the outcome is not final yet; the refresher is consulted later by wait_operation. */
    onPending?: (refresh: () => Promise<CallToolResult | undefined>) => void;
    /** Called for a background run with what cancel_operation should do to stop it. */
    onCancel?: (cancel: () => Promise<void>) => void;
};

export async function executeJs(
    bridge: Pick<Bridge, 'requestEasyEda'>,
    input: z.infer<typeof ExecuteJsInputSchema>,
    options: ExecuteJsOptions = {},
): Promise<CallToolResult> {
    let checkpoint: string | null = null;
    let phase = 'input';
    const runId = randomUUID();
    try {
        ExecuteJsInputSchema.parse(input);
        if (input.file_path !== undefined && !isAbsolute(input.file_path)) throw new Error('file_path must be absolute on the MCP host.');
        if (input.file_path) {
            const stat = await fs.stat(input.file_path);
            if (!stat.isFile() || stat.size > EXECUTE_JS_MAX_CODE_BYTES) throw new Error('Script must be a file of at most 64 MiB.');
        }
        const code = input.code ?? await fs.readFile(input.file_path!, 'utf8');
        if (!code.trim()) throw new Error('JavaScript code is empty.');
        if (Buffer.byteLength(code) > EXECUTE_JS_MAX_CODE_BYTES) throw new Error('JavaScript exceeds 64 MiB.');
        // A bare path string is shorthand for {path}.
        const entries = Object.entries(input.input_files ?? {})
            .map(([name, file]) => [name, typeof file === 'string' ? { path: file } : file] as const);
        let total = 0;
        for (const [, file] of entries) {
            if (!isAbsolute(file.path)) throw new Error('input_files paths must be absolute on the MCP host.');
            const stat = await fs.stat(file.path);
            if (!stat.isFile()) throw new Error('input_files must reference regular files.');
            total += stat.size;
            if (total > EXECUTE_JS_MAX_INPUT_BYTES) throw new Error('Input files exceed 512 MiB combined.');
        }
        const inputs: Record<string, string> = Object.create(null);
        const jsonNames: string[] = [];
        total = 0;
        for (const [name, file] of entries) {
            const bytes = await fs.readFile(file.path);
            total += bytes.byteLength;
            if (total > EXECUTE_JS_MAX_INPUT_BYTES) throw new Error('Input files exceed 512 MiB combined.');
            let text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
            if (file.encoding === 'json') {
                // JSON.parse rejects a byte order mark, so drop it before checking and sending.
                if (text.startsWith('\uFEFF')) text = text.slice(1);
                try { JSON.parse(text); }
                catch (error) {
                    throw new Error(`input_files.${name} (${file.path}) is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
                }
                jsonNames.push(name);
            }
            inputs[name] = text;
        }
        const sentCode = jsonNames.length ? withJsonInputs(code, jsonNames) : code;
        if (Buffer.byteLength(sentCode) > EXECUTE_JS_MAX_CODE_BYTES) throw new Error('JavaScript exceeds 64 MiB.');
        phase = 'transport';
        // An older extension ignores detach and runs the script in the foreground; its reply is then the final result.
        const reply = await bridge.requestEasyEda('execute-js', { code: sentCode, inputs, runId, ...(input.background ? { detach: true } : {}) },
            EXECUTE_JS_TIMEOUT_MS) as ExecuteJsWireResult;
        checkpoint = reply.checkpoint;
        phase = 'response';
        if (!reply.error && reply.detached && reply.pending && typeof reply.pending.runId === 'string') {
            const pendingRun = reply.pending.runId;
            const started: ExecuteJsResult = { checkpoint, ...publicLogs(reply), result: null, artifacts: [],
                still_running: { run_id: pendingRun, background: true, note: BACKGROUND_NOTE } };
            options.onPending?.(() => lateResult(bridge, pendingRun, started, undefined, true));
            options.onCancel?.(() => cancelBackgroundRun(bridge, pendingRun));
            return await response(started);
        }
        if (reply.error && reply.pending && typeof reply.pending.runId === 'string') {
            const original: ExecuteJsResult = { checkpoint, ...publicLogs(reply), result: { error: reply.error }, artifacts: [],
                still_running: { run_id: reply.pending.runId, note: STILL_RUNNING_NOTE } };
            const pendingRun = reply.pending.runId;
            options.onPending?.(() => lateResult(bridge, pendingRun, original, reply.error));
            return await response(original, true);
        }
        return await replyResult(withInputHint(reply, code, entries.map(([name]) => name)));
    } catch (error) {
        // Refused by a page lease before anything ran: report it as such, not as an unconfirmed outcome.
        const locked = asPageLockedError(error);
        if (locked) return pageLockedToolResult(locked);
        let message = 'An error occurred that could not be converted to text.';
        try { message = error instanceof Error ? String(error.message) : String(error); } catch { /* Keep the fixed message. */ }
        const suffix = phase === 'transport'
            ? ' Execution/checkpoint completion is unconfirmed. A timeout or disconnect does not stop JavaScript. Do not automatically retry.'
            : '';
        const payload: ExecuteJsResult = { checkpoint, result: { error: { phase,
            message: phase === 'artifact' ? artifactError : message + suffix } }, artifacts: [] };
        if (phase === 'transport') {
            // The extension may still know the run by the ID sent with the request.
            options.onPending?.(() => lateResult(bridge, runId, payload, payload.result));
        }
        return response(payload, true);
    }
}

export function registerExecuteJsTools(server: McpServer, bridge: Bridge) {
    server.registerTool('execute_js', {
        title: 'Execute JavaScript in EasyEDA',
        description: 'Execute JavaScript in the selected EasyEDA window using code OR an absolute file_path. '
            + 'Code limit: 64 MiB. Optional input_files {name: "/abs/path" or {path}} supplies inputs[name] = that file\'s UTF-8 text, up to 512 MiB combined. '
            + 'Automatically checkpoints the current document before execution. Set document_uuid (or pin_document) to run on that document; EasyEDA returns to the previous tab afterwards. Execution budget is about 58 seconds (60-second bridge deadline minus a reply margin); native actions may outlive cancellation or timeout. '
            + 'Runs as a managed operation, waits up to 50 seconds, and always returns operation_id. '
            + 'Returns {checkpoint,result,artifacts}, plus logs:[{level,text}] when the script called console.log/info/warn/error/debug; binary and oversized results are saved as local files. '
            + 'If a timeout leaves the script running, the result has still_running; a later wait_operation reports how it finished. '
            + 'background: true starts the script and returns at once (still_running.background); wait_operation collects it and cancel_operation revokes its eda, so long read-only jobs such as a DRC need no hand-written globalThis polling. '
            + 'Runtime: setTimeout is throttled to about 1 s while EasyEDA is in the background (sleep with a MessageChannel tick); globalThis persists between calls and is shared by every agent on that window (prefix and delete your keys); return binary at top level, or base64 several inside JSON. '
            + `Read ${DOCS_DIR}/execution/instructions.md for the contract and API reference. `
            + `For local Python/Node.js computation with await eda.* proxies and native binary values, read ${DOCS_DIR}/execution/local-sdk.md.`,
        inputSchema: ExecuteJsInputSchema,
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, managedMutationHandler(bridge, 'execute_js', (input, extra?: ManagedToolExtra) =>
        executeJs(bridge, input, { onPending: extra?.operation?.setResultRefresher, onCancel: extra?.operation?.setCancelHandler }), { addressable: true }));
}
