import { withTimeout } from '../timeout';
import { onLinkedSchematicPage } from './linked-schematic-page';

/** sch_Drc.check is a whole-project native check; a hung call must not hold the command queue. */
const SCHEMATIC_DRC_TIMEOUT_MS = 90_000;
/** Native types that do not fail the check. */
const WARNING_TYPES = new Set(['warn', 'warning']);
const INFO_TYPES = new Set(['info']);

export const SCHEMATIC_DRC_NOTE = 'EasyEDA returns counts per type only, no messages or positions; the counts cover the whole project, not one page. '
    + 'Open the DRC panel in EasyEDA for the list. A zero count does not prove every flag or port is connected: '
    + 'check unconnected pins and the warnings of get_schematic({ include_geometry: true }) as well.';

export interface SchematicDrcSummary {
    /** `unknown`: some rows could not be read as findings of a type, so the result is not a pass; read `details`. */
    status: 'pass' | 'warnings' | 'errors' | 'unknown';
    /** Native type -> count, e.g. { fatalError: 2, warn: 5 }. Types with no finding are omitted by EasyEDA. */
    counts: Record<string, number>;
    /** Result rows that are not a { type, count } pair, as returned, up to `limit`. */
    details?: unknown[];
    /** Number of such rows; set when there are any. */
    other_rows?: number;
    /** Number of rows that are neither a count nor a finding with a type; set when there are any. */
    unread_rows?: number;
    truncated?: true;
    note: string;
}

/**
 * How a row counts: a { type, count } pair (count may be a numeric string), or a single finding that names its type
 * but has no count. Undefined for a row with no usable type or count; such a row never lets the check pass.
 */
function rowCount(row: unknown): { type: string; count: number; pair: boolean } | undefined {
    if (!row || typeof row !== 'object') return undefined;
    const { type, count } = row as { type?: unknown; count?: unknown };
    if (typeof type !== 'string' || !type.trim()) return undefined;
    if (count === undefined) return { type, count: 1, pair: false };
    const value = typeof count === 'number' ? count : typeof count === 'string' && count.trim() ? Number(count) : NaN;
    return Number.isFinite(value) && value >= 0 ? { type, count: value, pair: true } : undefined;
}

/** A row as plain JSON, so an editor object with methods or cycles cannot break the reply. */
function plain(row: unknown): unknown {
    try { return JSON.parse(JSON.stringify(row)) ?? String(row); }
    catch { return String(row); }
}

/** Shape the result of sch_Drc.check(..., includeVerboseError = true). */
export function summarizeSchematicDrc(result: unknown, limit = 24): SchematicDrcSummary {
    if (!Array.isArray(result)) {
        const got = result === null ? 'null' : typeof result === 'object' ? 'an object' : typeof result;
        throw new Error(`sch_Drc.check returned ${got}, not its list of results; the schematic DRC cannot be read on this EasyEDA build.`);
    }
    const counts: Record<string, number> = {};
    const others: unknown[] = [];
    let unread = 0;
    for (const row of result) {
        const counted = rowCount(row);
        if (counted) counts[counted.type] = (counts[counted.type] ?? 0) + counted.count;
        else unread++;
        if (!counted?.pair) others.push(row);
    }
    const found = Object.keys(counts).filter(type => counts[type] > 0);
    const failing = found.filter(type => !WARNING_TYPES.has(type) && !INFO_TYPES.has(type));
    const status = failing.length ? 'errors' : unread ? 'unknown' : found.some(type => WARNING_TYPES.has(type)) ? 'warnings' : 'pass';
    return {
        status,
        counts,
        ...(others.length ? { details: others.slice(0, limit).map(plain), other_rows: others.length } : {}),
        ...(unread ? { unread_rows: unread } : {}),
        ...(others.length > limit ? { truncated: true as const } : {}),
        note: SCHEMATIC_DRC_NOTE,
    };
}

/**
 * The check-schematic-drc command: run the native check without its panel and summarise it. The check covers the
 * whole project; with a linked PCB tab active it runs on the schematic's first page and the PCB tab is restored.
 */
export async function checkSchematicDrc(body: Record<string, unknown>, signal?: AbortSignal, options: { settleMs?: number } = {}): Promise<SchematicDrcSummary> {
    const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) && body.limit > 0 ? Math.floor(body.limit) : 24;
    const result = await onLinkedSchematicPage(() => withTimeout(eda.sch_Drc.check(true, false, true), SCHEMATIC_DRC_TIMEOUT_MS,
        `schematic DRC gave no result within ${SCHEMATIC_DRC_TIMEOUT_MS / 1000} s`, signal),
        { settleMs: options.settleMs, what: 'run the schematic DRC', logName: 'check-schematic-drc', signal });
    return summarizeSchematicDrc(result, limit);
}
