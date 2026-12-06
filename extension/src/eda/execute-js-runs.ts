import type { ExecuteJsCancelStatus, ExecuteJsRunStatus, ExecuteJsWireResult } from '@copilot/shared/types/execute-js';

type Run =
    /** Executing now, before its reply: a status query that bypasses the command queue can arrive in this window. */
    | { state: 'active'; startedAt: number }
    /** `cancel` is set for a background run: it revokes the script's eda scope. */
    | { state: 'running'; startedAt: number; timedOutAt: number; cancel?: () => void }
    | { state: 'settled'; startedAt: number; timedOutAt: number; settledAt: number; result: ExecuteJsWireResult }
    | { state: 'replied'; startedAt: number };

const MAX_RUNS = 32;
const MAX_SETTLED_RESULT_CHARS = 4 * 1024 * 1024;
const RUN_ID = /^[\w-]{1,128}$/;

/** Remembers what happened to scripts whose reply was already sent as a timeout. Bounded, in memory only. */
export class ExecuteJsRuns {
    private runs = new Map<string, Run>();
    constructor(private now = Date.now, private newId = () => crypto.randomUUID()) {}

    /** A caller-supplied ID lets MCP ask about a run even when the timeout reply never reached it. */
    id(requested?: unknown): string {
        return typeof requested === 'string' && RUN_ID.test(requested) && !this.runs.has(requested) ? requested : this.newId();
    }

    /** The run has started and not replied yet; until then a status query reports it as running. */
    started(runId: string, startedAt = this.now()) {
        this.set(runId, { state: 'active', startedAt });
    }

    replied(runId: string, startedAt = this.now()) {
        this.set(runId, { state: 'replied', startedAt });
    }

    /**
     * Record a run whose reply has been sent while it continues; `settled` resolves once it finishes.
     * A background run passes `cancel`, which execute-js-cancel calls.
     */
    late(runId: string, startedAt: number, settled: Promise<ExecuteJsWireResult>, cancel?: () => void) {
        const timedOutAt = this.now();
        this.set(runId, { state: 'running', startedAt, timedOutAt, ...(cancel ? { cancel } : {}) });
        void settled.then(result => {
            const current = this.runs.get(runId);
            if (current?.state !== 'running' || current.timedOutAt !== timedOutAt) return;
            this.set(runId, { state: 'settled', startedAt, timedOutAt, settledAt: this.now(), result: bounded(result) });
        });
    }

    status(runId: unknown): ExecuteJsRunStatus {
        const id = typeof runId === 'string' ? runId : '';
        const run = this.runs.get(id);
        if (!run) return { status: 'unknown', runId: id };
        if (run.state === 'replied') return { status: 'replied', runId: id };
        if (run.state === 'running' || run.state === 'active') return { status: 'running', runId: id, elapsedMs: this.now() - run.startedAt };
        return { status: 'settled', runId: id, settledAfterMs: run.settledAt - run.startedAt, result: run.result };
    }

    /** Revoke a background run's eda scope. Its outcome (usually the revoked error) is then collected with status(). */
    cancel(runId: unknown): ExecuteJsCancelStatus {
        const id = typeof runId === 'string' ? runId : '';
        const run = this.runs.get(id);
        if (!run) return { status: 'unknown', runId: id };
        if (run.state === 'settled' || run.state === 'replied') return { status: run.state, runId: id };
        if (run.state !== 'running' || !run.cancel) return { status: 'not_background', runId: id };
        run.cancel();
        return { status: 'cancel_requested', runId: id };
    }

    private set(runId: string, run: Run) {
        this.runs.delete(runId);
        this.runs.set(runId, run);
        while (this.runs.size > MAX_RUNS) {
            // Evict finished entries first; a still-running script is the most useful thing to remember.
            const victim = [...this.runs].find(([, item]) => item.state !== 'running' && item.state !== 'active')?.[0]
                ?? this.runs.keys().next().value!;
            this.runs.delete(victim);
        }
    }
}

function bounded(result: ExecuteJsWireResult): ExecuteJsWireResult {
    const size = result.result?.kind === 'json' ? result.result.json.length
        : result.result?.kind === 'binary' ? result.result.base64.length : 0;
    if (size <= MAX_SETTLED_RESULT_CHARS) return result;
    return { ...result, result: null, error: { phase: 'serialize',
        message: 'The script finished after the timeout, but its result is too large to keep (over 4 MiB). Changes may already have been applied.' } };
}

export const executeJsRuns = new ExecuteJsRuns();
