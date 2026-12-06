import { formatRollbackReadBack, formatRollbackRefusal, ROLLBACK_REFUSED_REASON, type RestoreMismatch, type RollbackOutcome, type RollbackRefusal, type RollbackScope } from '@copilot/shared/rollback';

export type { RollbackOutcome, RollbackScope };
import { parseDocumentSource, type SourceRecord } from './source-document';
import { REGENERATED_HEADER_FIELDS, withoutLoadRewrites } from './source-compare';

/**
 * Safe automatic rollback.
 *
 * A checkpoint stores the whole page source. Restoring it after a failed
 * operation also discards every change made on the page since the checkpoint
 * by somebody else (another agent between commands, or the user while a long
 * command awaits the editor). Before an automatic rollback, the checkpoint
 * source and the current source are compared record by record. Changes the
 * failed operation owns (declared by a {@link RollbackScope}) are expected;
 * anything else makes the rollback refuse instead of overwrite.
 *
 * Residual risk (documented in mcp/docs/recovery.md): a foreign edit to a
 * record inside the operation's own scope (for example a wire drawn by hand
 * during an assembly, which also rebuilds wires) is indistinguishable from the
 * operation's own write and is still rolled back.
 */

/** Fast non-cryptographic fingerprint (53-bit cyrb53 plus length). Only for change detection. */
export function fingerprintSource(source: string): string {
    let h1 = 0xdeadbeef ^ source.length;
    let h2 = 0x41c6ce57 ^ source.length;
    for (let i = 0; i < source.length; i++) {
        const ch = source.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    return `c53:${source.length}:${hash.toString(16).padStart(14, '0')}`;
}

/**
 * Fingerprint of the design, for telling whether a page changed between two reads. The editor writes a new
 * `client`, `version` and `updateTime` into the DOCHEAD line on every getDocumentSource() call, so those three
 * fields are left out. Only a first line that parses as a DOCHEAD record is rewritten; any other byte counts.
 */
export function designFingerprint(source: string): string {
    const end = source.indexOf('\n');
    const first = end < 0 ? source : source.slice(0, end);
    let header: string;
    try {
        const [record] = parseDocumentSource(first);
        if (record?.outer.type !== 'DOCHEAD' || !record.inner) return fingerprintSource(source);
        const inner = Object.fromEntries(Object.entries(record.inner).filter(([key]) => !REGENERATED_HEADER_FIELDS.has(key)));
        header = JSON.stringify([record.outer, inner, first.endsWith('|')]);
    } catch {
        return fingerprintSource(source);
    }
    return `h${fingerprintSource(header + (end < 0 ? '' : source.slice(end)))}`;
}

export type RecordDiff = { added: string[]; removed: string[]; modified: string[] };

type Indexed = {
    records: Map<string, { record: SourceRecord; canonical: string }>;
    /** Component primitive ID -> base Designator. */
    designators: Map<string, string>;
    /** Record ID -> record type, to resolve child records (ATTR parentId, LINE lineGroup). */
    types: Map<string, string>;
};

const idOf = (record: SourceRecord) => record.outer.id === undefined ? undefined : String(record.outer.id);
const baseDesignator = (value: string) => value.trim().replace(/\.\d+$/, '');

function recordKey(record: SourceRecord, ordinal: Map<string, number>) {
    const type = String(record.outer.type ?? '');
    const id = record.outer.id;
    if (typeof id === 'string' && id || typeof id === 'number') return `${type}:${id}`;
    // Header records (DOCHEAD, META, ...) carry no ID; key them by position within their type.
    const index = ordinal.get(type) ?? 0;
    ordinal.set(type, index + 1);
    return `${type}#${index}`;
}

/** JSON with object keys sorted: EasyEDA may write the same object with its keys in another order. */
function sortedJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(item => sortedJson(item ?? null)).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort()
            .filter(key => (value as Record<string, unknown>)[key] !== undefined)
            .map(key => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/** `ticket` is the editor's edit sequence; renumbering alone is not a content change. */
function canonical(record: SourceRecord) {
    const { ticket: _ticket, ...outer } = record.outer;
    return sortedJson(outer) + '\u0000' + sortedJson(record.inner);
}

function index(source: string): Indexed {
    const records = new Map<string, { record: SourceRecord; canonical: string }>();
    const designators = new Map<string, string>();
    const types = new Map<string, string>();
    const ordinal = new Map<string, number>();
    for (const record of parseDocumentSource(source)) {
        records.set(recordKey(record, ordinal), { record, canonical: canonical(record) });
        const id = idOf(record);
        if (id !== undefined) types.set(id, String(record.outer.type ?? ''));
        if (record.outer.type === 'ATTR' && record.inner?.key === 'Designator' && typeof record.inner.parentId === 'string') {
            designators.set(record.inner.parentId, baseDesignator(String(record.inner.value ?? '')));
        }
    }
    return { records, designators, types };
}

export function diffSourceRecords(before: string, after: string): RecordDiff & { before: Indexed; after: Indexed } {
    const a = index(before);
    const b = index(after);
    const diff: RecordDiff = { added: [], removed: [], modified: [] };
    for (const [key, value] of a.records) {
        const next = b.records.get(key);
        if (!next) diff.removed.push(key);
        else if (next.canonical !== value.canonical) diff.modified.push(key);
    }
    for (const key of b.records.keys()) if (!a.records.has(key)) diff.added.push(key);
    return { ...diff, before: a, after: b };
}

/** ID-less page header records; the only records exempt from the check. */
const HEADER_TYPES = new Set(['DOCHEAD', 'META']);
const headerKey = (key: string) => !key.includes(':');

/** Keys of changed records that the scope does not own. Throws on unparseable sources (fail closed). */
export function foreignChanges(before: string, after: string, scope: RollbackScope): string[] {
    const diff = diffSourceRecords(before, after);
    const ids = new Set(Array.from(scope.ids ?? [], String));
    const types = new Set(scope.types ?? []);
    const designators = new Set(Array.from(scope.designators ?? [], baseDesignator));
    const typeOf = (id: string) => diff.before.types.get(id) ?? diff.after.types.get(id);
    const owned = (key: string, record: SourceRecord) => {
        if (types.has(String(record.outer.type))) return true;
        // Page headers change with metadata the operation also rewrites. Any other
        // ID-less record (an unknown format) is never assumed to be ours: fail closed.
        if (headerKey(key)) return HEADER_TYPES.has(String(record.outer.type));
        const related = [idOf(record), record.inner?.parentId, record.inner?.lineGroup]
            .filter((value): value is string => typeof value === 'string' && value.length > 0);
        return related.some(id => {
            if (ids.has(id)) return true;
            const parentType = typeOf(id);
            if (parentType !== undefined && types.has(parentType)) return true;
            const designator = diff.before.designators.get(id) ?? diff.after.designators.get(id);
            return designator !== undefined && designators.has(designator);
        });
    };
    const foreign: string[] = [];
    for (const key of diff.modified) if (!owned(key, diff.after.records.get(key)!.record)) foreign.push(key);
    for (const key of diff.removed) {
        if (scope.ownsRemovedRecords) continue;
        if (!owned(key, diff.before.records.get(key)!.record)) foreign.push(key);
    }
    if (scope.ownsNewRecords === false) {
        for (const key of diff.added) if (!owned(key, diff.after.records.get(key)!.record)) foreign.push(key);
    }
    return foreign;
}

const RULE_FIELD = /rule/i;

/**
 * A record that holds a PCB region's rule assignment. EasyEDA Pro 3.2 keeps it in a RULE_SELECTOR record
 * whose id is `["RULE_SELECTOR",["REGION","<regionId>"]]` (`ruleKeyValue {"SAFE": "<rule>"}`); the REGION
 * record itself has no rule field there. A rule field on a REGION record is still read, for other versions.
 */
function isRegionRuleRecord(record?: SourceRecord) {
    const type = String(record?.outer.type);
    if (type === 'REGION') return true;
    if (type !== 'RULE_SELECTOR') return false;
    try {
        const id: unknown = typeof record!.outer.id === 'string' ? JSON.parse(record!.outer.id) : record!.outer.id;
        return Array.isArray(id) && Array.isArray(id[1]) && id[1][0] === 'REGION';
    } catch {
        return false;
    }
}

const assigned = (value: unknown): boolean => Array.isArray(value) ? value.some(assigned)
    : value && typeof value === 'object' ? Object.values(value).some(assigned)
        : value !== undefined && value !== null && value !== '';

/** Region rule assignments in a PCB source (records whose `ruleKeyValue` names a rule); 0 for other text. */
export function regionRuleAssignments(source: string): number {
    try {
        return parseDocumentSource(source).filter(record => isRegionRuleRecord(record) && assigned(record.inner?.ruleKeyValue)).length;
    } catch {
        return 0;
    }
}

function regionRuleFields(key: string, before?: SourceRecord, after?: SourceRecord) {
    if (!isRegionRuleRecord(before ?? after)) return [];
    const fields = new Set<string>();
    for (const part of ['outer', 'inner'] as const) {
        const a = before?.[part] ?? {};
        const b = after?.[part] ?? {};
        for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
            if (!RULE_FIELD.test(field)) continue;
            if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) fields.add(field);
        }
    }
    return [...fields].map(field => ({ record: key, field }));
}

/** A record as the restore check compares it: without the load rewrites the restore verdict also ignores. */
function restoreCanonical(record: SourceRecord) {
    const inner = withoutLoadRewrites(String(record.outer.type), record.inner);
    return inner === record.inner ? canonical(record) : canonical({ ...record, inner });
}

/** Compare a checkpoint source with the page read back after restoring it. */
export function restoreMismatch(expected: string, actual: string, limit = 10): RestoreMismatch | undefined {
    return compareRestored(expected, actual, limit).mismatch;
}

export type RegionRuleField = { record: string; field: string };

/** {@link restoreMismatch}, plus every region rule field that differs (the mismatch lists at most `limit`). */
export function compareRestored(expected: string, actual: string, limit = 10): { mismatch?: RestoreMismatch; regionRuleFields: RegionRuleField[] } {
    const diff = diffSourceRecords(expected, actual);
    const keys = [...diff.modified, ...diff.removed, ...diff.added]
        .filter(key => !headerKey(key) || !HEADER_TYPES.has(key.split('#')[0]))
        .filter(key => {
            const before = diff.before.records.get(key)?.record;
            const after = diff.after.records.get(key)?.record;
            return !before || !after || restoreCanonical(before) !== restoreCanonical(after);
        });
    if (!keys.length) return { regionRuleFields: [] };
    const regions = keys.flatMap(key => regionRuleFields(
        key, diff.before.records.get(key)?.record, diff.after.records.get(key)?.record,
    ));
    return {
        mismatch: {
            differing: keys.length,
            sample: keys.slice(0, limit),
            ...(regions.length ? { region_rule_fields: regions.slice(0, limit) } : {}),
            ...(regions.length > limit ? { region_rule_fields_omitted: regions.length - limit } : {}),
        },
        regionRuleFields: regions,
    };
}

export class RollbackRefusedError extends Error {
    constructor(readonly operationMessage: string, readonly refusal: RollbackRefusal) {
        super(formatRollbackRefusal(operationMessage, refusal));
        this.name = 'RollbackRefusedError';
    }

    /** The same refusal, reported against an outer (usually persistent) checkpoint. */
    retarget(checkpointId: string) {
        const inner = this.refusal.checkpointId !== checkpointId ? this.refusal.checkpointId : this.refusal.innerCheckpointId;
        return new RollbackRefusedError(this.operationMessage, {
            ...this.refusal,
            checkpointId,
            ...(inner ? { innerCheckpointId: inner } : {}),
        });
    }
}

export function isRollbackRefused(error: unknown): error is RollbackRefusedError {
    // Duck-typed as well, so a refusal from another bundle or realm is still recognised.
    return error instanceof RollbackRefusedError || (
        typeof error === 'object' && error !== null && (error as Error).name === 'RollbackRefusedError'
        && typeof (error as RollbackRefusedError).retarget === 'function'
    );
}

export function refusal(checkpointId: string, foreign: string[], baselineChanged = false): RollbackRefusal {
    return {
        rollback: 'refused',
        reason: ROLLBACK_REFUSED_REASON,
        checkpointId,
        foreignChanges: foreign.length,
        ...(foreign.length ? { sample: foreign.slice(0, 8) } : {}),
        ...(baselineChanged ? { baselineChanged: true } : {}),
    };
}

/** Error to throw from a failed operation once its automatic rollback has been attempted. */
export function rollbackError(error: unknown, outcome: RollbackOutcome, failedSuffix = 'automatic checkpoint restore failed') {
    const message = error instanceof Error ? error.message : String(error);
    if (outcome.rollback === 'refused') return new RollbackRefusedError(message, outcome);
    if (outcome.rollback === 'failed') return new Error(`${message}; ${failedSuffix}`);
    // Restored: keep the original error unless the read-back still reports a difference.
    const readBack = formatRollbackReadBack(outcome);
    if (readBack) return new Error(`${message}; rolled back to checkpoint ${outcome.checkpointId}${readBack}`, { cause: error });
    return error instanceof Error ? error : new Error(message);
}
