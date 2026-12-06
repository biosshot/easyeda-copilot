import type { SimplifiedDrcCategory } from '@copilot/shared/types/pcb/explain';
import { formatRollbackReadBack, type RollbackOutcome } from '@copilot/shared/rollback';
import { withTimeout } from '../timeout';

/** Native DRC wait after a copper application; it stays well below the long command budget. */
export const ROUTING_DRC_TIMEOUT_MS = 120_000;
/** Time kept back from the command deadline so the reply still reaches the MCP. */
export const ROUTING_REPLY_MARGIN_MS = 10_000;

/** Rows kept in the DRC summary for nets in the routing scope. */
export const ROUTING_DRC_SCOPE_ROWS = 10;

export type RoutingDrcRow = {
    category: string;
    group: string;
    message: string;
    obj1?: string;
    obj2?: string;
    rule_name?: string;
    layer?: string;
};

/**
 * Compact view of the board DRC after routing. The verdict counts every row on
 * the board, including rows that were there before, so callers compare these
 * counts with their own check_pcb_drc baseline.
 */
export type RoutingDrcSummary = {
    violation_count: number;
    by_category: Record<string, number>;
    /** First rows that name a net in the routing scope (sampled per group). */
    scope_rows: RoutingDrcRow[];
    scope_rows_omitted?: number;
};

export type RoutingCopperOutcome = {
    zoneRebuild?: unknown;
    segmentsDropped?: number;
    footprintViasSkipped?: string[];
    /** Primitives the clearRouting cleanup deleted, per item (tracks, vias, zones). */
    clearedCounts?: Partial<Record<'tracks' | 'vias' | 'zones', number>>;
};

export type RoutingTransactionSteps = {
    saveCheckpoint(): Promise<string>;
    /** Present only when the request carries a DRC bundle. */
    applyRules?: () => Promise<unknown>;
    /** Present only when the request changes the board. */
    applyCopper?: () => Promise<RoutingCopperOutcome>;
    sync(): Promise<unknown>;
    /** Native DRC. Kept behind one function so a shared DRC runner can be plugged in. */
    drc(): Promise<SimplifiedDrcCategory[]>;
    rollback(checkpointId: string): Promise<RollbackOutcome>;
    /** Wrap one editor step (abort and document-context checks). */
    step<T>(action: () => Promise<T>): Promise<T>;
    isAborted(): boolean;
    /** Error for a refused rollback (keeps the structured refusal marker). */
    refusedError(error: unknown, outcome: RollbackOutcome): Error;
    /** Absolute command deadline (ms since epoch), when the bridge sent one. */
    deadlineAt?: number;
    drcTimeoutMs?: number;
    now?: () => number;
    /** Nets the routing touched or left open; DRC rows naming them are listed. */
    scopeNets?: readonly string[];
};

export type RoutingTransactionResult = {
    applied: true;
    checkpointId: string;
    rulesApplied: boolean;
    boardApplied: boolean;
    pours?: unknown;
    segmentsDropped?: number;
    footprintViasSkipped?: string[];
    /** Primitives the clearRouting cleanup deleted, per item; absent without a cleanup. */
    cleared?: Partial<Record<'tracks' | 'vias' | 'zones', number>>;
    nativeVerification: 'passed' | 'failed' | 'unavailable';
    /** Why native verification is unavailable; the applied copper is kept. */
    drcError?: string;
    drcSummary?: RoutingDrcSummary;
};

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function stage<T>(name: string, action: () => Promise<T>) {
    try {
        return await action();
    } catch (error) {
        throw new Error(`Routing transaction ${name} failed: ${message(error)}`);
    }
}

const count = (value: unknown, fallback: number) => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
);

/** Summarise native DRC: totals from violation_count (not the sampled lists), plus rows for scope nets. */
export function summarizeRoutingDrc(
    drc: readonly SimplifiedDrcCategory[],
    scopeNets: readonly string[] = [],
    rowLimit = ROUTING_DRC_SCOPE_ROWS,
): RoutingDrcSummary {
    const nets = new Set(scopeNets);
    // Native object suffixes name the net as "(NET)", optionally followed by ":" or " ".
    const netOf = (suffix?: string) => suffix?.match(/^\(([^()]+)\)(?:[: ]|$)/)?.[1];
    const inScope = (group: string, obj1?: string, obj2?: string) => (
        nets.has(group) || [obj1, obj2].some(suffix => {
            const net = netOf(suffix);
            return net !== undefined && nets.has(net);
        })
    );
    const by_category: Record<string, number> = {};
    const rows: RoutingDrcRow[] = [];
    let total = 0;
    for (const category of drc) {
        const groupTotal = category.list.reduce((sum, group) => sum + count(group.violation_count, group.list.length), 0);
        const categoryTotal = count(category.violation_count, groupTotal);
        if (!categoryTotal) continue;
        by_category[category.name] = (by_category[category.name] ?? 0) + categoryTotal;
        total += categoryTotal;
        if (!nets.size) continue;
        for (const group of category.list) {
            for (const item of group.list) {
                if (!inScope(group.name, item.obj1, item.obj2)) continue;
                rows.push({
                    category: category.name,
                    group: group.name,
                    message: item.message,
                    ...(item.obj1 === undefined ? {} : { obj1: item.obj1 }),
                    ...(item.obj2 === undefined ? {} : { obj2: item.obj2 }),
                    ...(item.rule_name === undefined ? {} : { rule_name: item.rule_name }),
                    ...(item.layer === undefined ? {} : { layer: item.layer }),
                });
            }
        }
    }
    return {
        violation_count: total,
        by_category,
        scope_rows: rows.slice(0, rowLimit),
        ...(rows.length > rowLimit ? { scope_rows_omitted: rows.length - rowLimit } : {}),
    };
}

/** DRC wait for this call: the default, cut to what is left of the command deadline. */
export function routingDrcTimeoutMs(steps: Pick<RoutingTransactionSteps, 'deadlineAt' | 'drcTimeoutMs' | 'now'>) {
    const limit = steps.drcTimeoutMs ?? ROUTING_DRC_TIMEOUT_MS;
    if (typeof steps.deadlineAt !== 'number' || !Number.isFinite(steps.deadlineAt)) return limit;
    const now = steps.now?.() ?? Date.now();
    return Math.max(0, Math.min(limit, steps.deadlineAt - now - ROUTING_REPLY_MARGIN_MS));
}

/**
 * One PCB routing transaction.
 *
 * Rule application, copper cleanup, new geometry and the document sync share
 * one recovery boundary: a failure there restores the checkpoint. Native DRC
 * runs after that boundary. EasyEDA's pcb_Drc.check can hang or fail after a
 * large batch of edits (it recovers after the tab is reopened), and that must
 * not discard copper that was applied correctly, so a DRC failure or timeout
 * only marks the verification as unavailable.
 */
export async function runRoutingTransaction(steps: RoutingTransactionSteps): Promise<RoutingTransactionResult> {
    const checkpointId = await steps.saveCheckpoint();
    let rules: unknown;
    let copper: RoutingCopperOutcome | undefined;
    try {
        rules = steps.applyRules
            ? await steps.step(() => stage('DRC rule application', steps.applyRules!))
            : undefined;
        copper = steps.applyCopper
            ? await steps.step(() => stage('board application', steps.applyCopper!))
            : undefined;
        await steps.step(() => stage('document synchronization', () => steps.sync()));
    } catch (error) {
        if (steps.isAborted()) throw error;
        const outcome = await steps.rollback(checkpointId);
        if (outcome.rollback === 'refused') throw steps.refusedError(error, outcome);
        if (outcome.rollback !== 'restored') throw new Error(`${message(error)}; routing rollback failed`);
        throw new Error(`${message(error)}; routing transaction rolled back${formatRollbackReadBack(outcome)}`);
    }

    const result: RoutingTransactionResult = {
        applied: true,
        checkpointId,
        rulesApplied: Boolean(rules),
        boardApplied: Boolean(copper),
        ...(copper?.zoneRebuild ? { pours: copper.zoneRebuild } : {}),
        ...(copper?.segmentsDropped ? { segmentsDropped: copper.segmentsDropped } : {}),
        ...(copper?.footprintViasSkipped?.length ? { footprintViasSkipped: copper.footprintViasSkipped } : {}),
        ...(copper?.clearedCounts ? { cleared: copper.clearedCounts } : {}),
        nativeVerification: 'unavailable',
    };

    const timeoutMs = routingDrcTimeoutMs(steps);
    if (timeoutMs <= 0) {
        result.drcError = 'no time left in the command budget for native DRC';
        return result;
    }
    let drc: SimplifiedDrcCategory[];
    try {
        drc = await steps.step(() => withTimeout(
            steps.drc(),
            timeoutMs,
            `native DRC did not finish within ${Math.round(timeoutMs / 1000)} s`,
        ));
    } catch (error) {
        // Cancellation keeps its old meaning: the caller sees the abort.
        if (steps.isAborted()) throw error;
        result.drcError = message(error);
        return result;
    }
    const hasViolations = drc.some(category => category.list.some(group => group.list.length || group.violation_count));
    result.nativeVerification = hasViolations ? 'failed' : 'passed';
    result.drcSummary = summarizeRoutingDrc(drc, steps.scopeNets);
    return result;
}
