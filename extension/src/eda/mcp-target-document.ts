import { requiredMcpDocumentContext, type McpDocumentContext } from './mcp-document-context';
import { shortDelay } from './editor-timers';

/** Request-body field set by the MCP server when a tool addresses a document instead of the active tab. */
export const MCP_TARGET_DOCUMENT_FIELD = '__easyedaCopilotTargetDocumentUuid';

export type McpTargetDocumentOptions = {
    /** Upper bound for the editor to report the opened document as current. */
    switchTimeoutMs?: number;
    pollMs?: number;
    /** Extra wait after the target is current, matching readAllSchematicPages. */
    settleMs?: number;
    /** Extra wait after the original document is current again. */
    restoreSettleMs?: number;
    delay?: (ms: number) => Promise<void>;
    log?: (message: string) => void;
};

type DocumentInfo = { uuid?: string; tabId?: string; documentType?: number } | undefined;

const DEFAULTS = { switchTimeoutMs: 5_000, pollMs: 50, settleMs: 400, restoreSettleMs: 400 };

// Polls and settles are short; shortDelay keeps them on time while EasyEDA is in the background.
const defaultDelay = shortDelay;

function defaultLog(message: string) {
    try { eda.sys_Log.add(message, ESYS_LogType.WARNING); } catch { /* Logging must not fail a command. */ }
}

function currentDocument(): Promise<DocumentInfo> {
    return eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined);
}

function documentTypeName(type: number | undefined) {
    if (type === EDMT_EditorDocumentType.SCHEMATIC_PAGE) return 'a schematic page';
    if (type === EDMT_EditorDocumentType.PCB) return 'a PCB';
    return type === undefined ? 'an unknown document' : `document type ${type}`;
}

const REQUIRED_NAME: Record<McpDocumentContext, string> = {
    pcb: 'a PCB',
    schematic: 'a schematic page',
    'schematic-or-linked-pcb': 'a schematic page or a PCB linked to a schematic',
};

function assertTargetType(event: string, body: Record<string, unknown>, uuid: string, document: DocumentInfo) {
    const required = requiredMcpDocumentContext(event, body);
    if (!required) return;
    const type = document?.documentType;
    const ok = required === 'pcb' ? type === EDMT_EditorDocumentType.PCB
        : required === 'schematic' ? type === EDMT_EditorDocumentType.SCHEMATIC_PAGE
            : type === EDMT_EditorDocumentType.SCHEMATIC_PAGE || type === EDMT_EditorDocumentType.PCB;
    if (!ok) {
        throw new Error(`Target document ${uuid} is ${documentTypeName(type)}; ${event} needs ${REQUIRED_NAME[required]}.`);
    }
}

async function waitForDocument(uuid: string, timeoutMs: number, pollMs: number, delay: (ms: number) => Promise<void>, signal?: AbortSignal) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        signal?.throwIfAborted();
        const document = await currentDocument();
        if (document?.uuid === uuid) return document;
        if (Date.now() >= deadline) return undefined;
        await delay(pollMs);
    }
}

async function restoreDocument(original: DocumentInfo, options: Required<McpTargetDocumentOptions>, signal?: AbortSignal) {
    if (!original?.uuid) return;
    if (signal?.aborted) {
        // The queue may already run the next command; never move the editor under it.
        options.log(`MCP target document: command stopped; editor left on the target instead of returning to ${original.uuid}.`);
        return;
    }
    try {
        if ((await currentDocument())?.uuid === original.uuid) return;
        const activated = original.tabId
            ? await eda.dmt_EditorControl.activateDocument(original.tabId).catch(() => false)
            : false;
        if (!activated) await eda.dmt_EditorControl.openDocument(original.uuid);
        const restored = await waitForDocument(original.uuid, options.switchTimeoutMs, options.pollMs, options.delay);
        if (!restored) {
            options.log(`MCP target document: could not return to ${original.uuid}.`);
            return;
        }
        if (options.restoreSettleMs > 0) await options.delay(options.restoreSettleMs);
    } catch (error) {
        options.log(`MCP target document: failed to return to ${original.uuid}: ${(error as Error)?.message ?? String(error)}`);
    }
}

/**
 * Run one queued MCP command against the document named in the request body.
 * Without the field the command runs unchanged on the active tab. Otherwise the editor
 * opens the target, runs the command, and returns to the original tab. Because the
 * whole sequence runs inside one serial queue slot, other MCP clients never observe
 * the temporary switch. Tabs opened here stay open: closing them can discard edits.
 */
export async function withMcpTargetDocument<T>(
    event: string,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    action: () => Promise<T>,
    options: McpTargetDocumentOptions = {},
): Promise<T> {
    const raw = body[MCP_TARGET_DOCUMENT_FIELD];
    if (raw === undefined) return action();
    if (typeof raw !== 'string' || !raw.trim()) throw new Error('Target document UUID must be a non-empty string.');
    const uuid = raw.trim();
    const settings: Required<McpTargetDocumentOptions> = {
        ...DEFAULTS, delay: defaultDelay, log: defaultLog,
        ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)),
    };

    signal?.throwIfAborted();
    const original = await currentDocument();
    if (original?.uuid === uuid) {
        assertTargetType(event, body, uuid, original);
        return action();
    }
    if (event === 'execute-js' && body.detach === true) {
        // The tab is restored when the command replies, which for a background script is while it still runs
        // and acts on the active document.
        throw new Error(`Background execute_js runs on the active tab only: open ${uuid} with open_document first, then run it with that document_uuid or none.`);
    }

    try {
        const tabId = await eda.dmt_EditorControl.openDocument(uuid);
        if (!tabId) {
            throw new Error(`Cannot open target document ${uuid}. Use a schematic page, PCB or panel UUID from get_current_project_info for the open project.`);
        }
        const opened = await waitForDocument(uuid, settings.switchTimeoutMs, settings.pollMs, settings.delay, signal);
        if (!opened) {
            const active = await currentDocument();
            throw new Error(`Target document ${uuid} did not become active within ${settings.switchTimeoutMs} ms`
                + ` (active: ${active?.uuid ?? 'none'}). For a schematic, pass a schematic page UUID.`);
        }
        assertTargetType(event, body, uuid, opened);
        if (settings.settleMs > 0) await settings.delay(settings.settleMs);
        signal?.throwIfAborted();
        return await action();
    } finally {
        await restoreDocument(original, settings, signal);
    }
}
