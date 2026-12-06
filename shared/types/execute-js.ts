import { TIMEOUT_POLICY } from '../timeout-policy';

export const EXECUTE_JS_TIMEOUT_MS = TIMEOUT_POLICY.executeJsMs;
export const EXECUTE_JS_MAX_CODE_BYTES = 64 * 1024 * 1024;
export const EXECUTE_JS_MAX_INPUT_BYTES = 512 * 1024 * 1024;
// Account for JSON escaping and the bridge's nested JSON body/envelopes.
export const EXECUTE_JS_MAX_WIRE_BYTES = 12 * (EXECUTE_JS_MAX_CODE_BYTES + EXECUTE_JS_MAX_INPUT_BYTES) + 1024 * 1024;
/** The extension stops waiting this long before the bridge deadline, so its structured reply still arrives. */
export const EXECUTE_JS_REPLY_MARGIN_MS = 2_000;
export const EXECUTE_JS_MAX_LOG_ENTRIES = 200;
/** Total captured log text, counted in UTF-16 code units. */
export const EXECUTE_JS_MAX_LOG_CHARS = 32 * 1024;

export type ExecuteJsLogLevel = 'log' | 'info' | 'warn' | 'error' | 'debug';
export type ExecuteJsLogEntry = { level: ExecuteJsLogLevel; text: string };

/** Internal bridge payload; binary data and serialized JSON never go straight to MCP. */
export type ExecuteJsWireResult = {
    checkpoint: string | null;
    checkpointScope?: { token: string; sessionId: string; documentUuid: string; checkpointId: string; expiresAt: number };
    result:
        | { kind: 'json'; json: string }
        | { kind: 'binary'; base64: string; mime_type: string }
        | null;
    error?: {
        phase: 'checkpoint' | 'execute' | 'serialize';
        message: string;
        /** Added by MCP: what probably caused the error, when it can tell. */
        hint?: string;
        /** A late error that most likely came from the eda object emptied at the timeout, not from EasyEDA. */
        revoked?: boolean;
    };
    /** console.* output of the script; omitted when there was none. */
    logs?: ExecuteJsLogEntry[];
    /** Entries dropped after the log cap was reached. */
    logsOmitted?: number;
    /** Set when the wait ended while the script itself was still running. Query it with execute-js-status. */
    pending?: { runId: string };
    /** The script was started in the background on request (detach) and is still running; `pending` names it. */
    detached?: true;
};

/** Reply to execute-js-cancel, which revokes a background script's eda scope. */
export type ExecuteJsCancelStatus =
    /** The scope was revoked: the script's next eda call throws, and its outcome is collected as usual. */
    | { status: 'cancel_requested'; runId: string }
    /** Nothing to stop: the script has already finished, or it was not started in the background. */
    | { status: 'settled' | 'replied' | 'not_background'; runId: string }
    | { status: 'unknown'; runId: string };

/** Reply to the read-only execute-js-status event. */
export type ExecuteJsRunStatus =
    | { status: 'running'; runId: string; elapsedMs: number }
    /** The script settled after its reply had already been sent as a timeout. */
    | { status: 'settled'; runId: string; settledAfterMs: number; result: ExecuteJsWireResult }
    /** The extension sent its reply in time; nothing more will happen. */
    | { status: 'replied'; runId: string }
    /** Unknown or expired run ID. */
    | { status: 'unknown'; runId: string };
