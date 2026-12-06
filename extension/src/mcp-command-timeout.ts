import { commandTimeoutMs } from '@copilot/shared/timeout-policy';
import { EXECUTE_JS_REPLY_MARGIN_MS } from '@copilot/shared/types/execute-js';

export const MCP_TIMEOUT_MESSAGE = 'Execution timed out. Already-started actions may still complete; do not automatically retry changes.';

export function mcpCommandTimeoutMs(event: string, deadlineAt?: unknown, now = Date.now()) {
    const limit = commandTimeoutMs(event);
    return typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)
        ? Math.max(0, Math.min(limit, deadlineAt - now)) : limit;
}

/** Script budget that ends before the bridge deadline, so the structured reply (phase, checkpoint, logs) still arrives. */
export function executeJsBudgetMs(deadlineAt?: unknown, now = Date.now()) {
    const limit = commandTimeoutMs('execute-js');
    return typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)
        ? Math.max(0, Math.min(limit, deadlineAt - now - EXECUTE_JS_REPLY_MARGIN_MS)) : limit;
}
