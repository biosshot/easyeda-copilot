import { TIMEOUT_POLICY } from '@copilot/shared/timeout-policy';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Bridge } from '../bridge';
import { asPageLockedError, INSTANCE_WIDE_TOOLS, pageLockedToolResult } from '../bridge/page-leases';
import { abortable, withExecutionSignal, withTarget } from '../operations/cancellation';
import { operationManager } from '../operations/manager';
import { operationToolResult } from '../operations/tool-result';
import { captureTarget } from '../operations/target';
import { resolveDocumentUuid, takeDocumentInput, withAddressedDocument } from '../operations/document-target';
import { MCP_VERSION } from '../utils/dirs';

type ToolHandler = (...args: any[]) => CallToolResult | Promise<CallToolResult>;

export const VERSION_WARNING_TIMEOUT_MS = 10_000;

/** Version metadata is advisory; it must not delay or fail a completed tool call. */
export async function optionalVersionWarning(
    bridge: Bridge,
    signal: AbortSignal,
    timeoutMs = VERSION_WARNING_TIMEOUT_MS,
): Promise<string | undefined> {
    const diagnosticSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    try {
        return await abortable(Promise.resolve().then(() => bridge.getVersionWarning(MCP_VERSION)), diagnosticSignal);
    } catch {
        return undefined;
    }
}

/** Add the MCP request signal and the extension-version warning to one explicit tool handler. */
export function toolHandler(bridge: Bridge, handler: ToolHandler): ToolHandler {
    return async (...args: any[]) => {
        const extra = args[args.length - 1] as { signal: AbortSignal };
        let result: CallToolResult;
        try {
            result = await withExecutionSignal(
                extra.signal,
                () => abortable(Promise.resolve(handler(...args)), extra.signal),
            );
        } catch (error) {
            // A page lease refusal is an expected, structured answer rather than a failure.
            const locked = asPageLockedError(error);
            if (!locked) throw error;
            result = pageLockedToolResult(locked);
        }
        extra.signal.throwIfAborted();
        const warning = await optionalVersionWarning(bridge, extra.signal);
        if (warning && Array.isArray(result.content)) result.content.push({ type: 'text', text: warning });
        return result;
    };
}

/** Pin an existing self-managed operation to the EasyEDA instance/document selected at invocation. */
export function targetedToolHandler(bridge: Bridge, handler: ToolHandler): ToolHandler {
    return toolHandler(bridge, async (...args: any[]) => {
        const target = await captureTarget(bridge);
        return withTarget(target, () => handler(...args));
    });
}

/** Like toolHandler, for tools with a `document_uuid` input: their EasyEDA requests address that document (or the pin). */
export function documentToolHandler(bridge: Bridge, handler: ToolHandler): ToolHandler {
    return toolHandler(bridge, async (...input: any[]) => {
        const { documentUuid, args } = takeDocumentInput(input);
        return withAddressedDocument(resolveDocumentUuid(bridge, documentUuid), () => handler(...args));
    });
}

/** Like documentToolHandler for PCB read tools: only an explicit `document_uuid` addresses a document.
 * The pin is ignored, because a pinned schematic page would make every PCB read fail. */
export function pcbDocumentToolHandler(bridge: Bridge, handler: ToolHandler): ToolHandler {
    return toolHandler(bridge, async (...input: any[]) => {
        const { documentUuid, args } = takeDocumentInput(input);
        const explicit = typeof documentUuid === 'string' && documentUuid.trim() ? documentUuid.trim() : undefined;
        return withAddressedDocument(explicit, () => handler(...args));
    });
}

/** Extra argument a managed mutation handler receives in place of the MCP request extra. */
export type ManagedToolExtra = {
    signal: AbortSignal;
    operation?: {
        id: string;
        /** Let wait_operation replace a finished, provisional result (for example a timeout) once the real outcome is known. */
        setResultRefresher(refresh: () => Promise<CallToolResult | undefined>): void;
        /** What cancel_operation does, also after the tool returned while its work goes on (a background execute_js). */
        setCancelHandler(cancel: () => Promise<void>): void;
    };
};

/** Run one explicitly declared document mutation through Operation Manager.
 * With `addressable`, the tool's `document_uuid` input (or the pin) replaces the active tab as the target.
 * `usePin: false` takes only an explicit `document_uuid`, as PCB tools do: the pin is usually a schematic page. */
export function managedMutationHandler(
    bridge: Bridge,
    tool: string,
    handler: ToolHandler,
    options: { addressable?: boolean; usePin?: boolean } = {},
): ToolHandler {
    return toolHandler(bridge, async (...input: any[]) => {
        const taken: { documentUuid?: string; args: unknown[] } = options.addressable ? takeDocumentInput(input) : { args: input };
        const args = taken.args as any[];
        const requestExtra = args[args.length - 1] as { signal: AbortSignal };
        const target = await captureTarget(
            bridge,
            !options.addressable ? undefined
                : options.usePin === false ? (taken.documentUuid?.trim() || undefined)
                    : resolveDocumentUuid(bridge, taken.documentUuid),
        );
        // Refuse before any calculation when another client leases the page; the broker enforces again at the edit.
        await bridge.assertDocumentWritable?.(target, { instanceWide: INSTANCE_WIDE_TOOLS.has(tool) });
        const id = operationManager.start('mutation', async context => {
            const operationArgs = [...args];
            const operation: ManagedToolExtra['operation'] = {
                id: context.id,
                setResultRefresher: refresh => context.setResultRefresher(async () => {
                    const toolResult = await refresh();
                    return toolResult && { operation_id: context.id, tool_result: toolResult };
                }),
                setCancelHandler: cancel => context.onCancel(cancel),
            };
            operationArgs[operationArgs.length - 1] = { ...requestExtra, signal: context.signal, operation };
            let result: CallToolResult;
            try {
                result = await handler(...operationArgs);
            } catch (error) {
                const locked = asPageLockedError(error);
                if (!locked) throw error;
                result = pageLockedToolResult(locked);
            }
            return { operation_id: context.id, tool_result: result };
        }, { target, tool, initialStage: 'executing' });
        return operationToolResult(await operationManager.wait(id, TIMEOUT_POLICY.mutationWaitMs));
    });
}
