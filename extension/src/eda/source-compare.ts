import { parseDocumentSource, type SourceRecord } from './source-document';

/** Per record type counts of records that differ between two document sources. */
export interface SourceDifference {
    /** Records present in the expected source but absent from the actual one. */
    missing: Record<string, number>;
    /** Records present in the actual source but absent from the expected one. */
    unexpected: Record<string, number>;
    /** Records with the same type and ID but different content. */
    changed: Record<string, number>;
    /** Total number of differing records. */
    total: number;
}

export interface SourceComparison {
    equal: boolean;
    /** Present when the sources differ. Absent from a plain-text comparison. */
    difference?: SourceDifference;
}

// The editor regenerates these header fields on every export
// (see mcp/docs/execution/file-source.md); they do not describe the design.
export const REGENERATED_HEADER_FIELDS: ReadonlySet<string> = new Set(['client', 'version', 'updateTime']);

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort()
            .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'undefined';
}

const LAYER_DISPLAY_FIELDS = ['activeColor', 'inactiveColor', 'activateTransparency', 'inactiveTransparency'];

/**
 * A record's inner fields without what loading a source rewrites without changing the design.
 * PCB: layer display colours (a malformed colour is repaired, inactive colours are recomputed) and
 * rule selectors, which gain `["default", null]` entries for rules left at their default.
 * Schematic: an ATTR's zIndex (stacking order of its text). Loading a source rewrites a null zIndex to -2, -1, 0 or 2
 * depending on the attribute ("Unique ID", a flag's "Relevance", a wire's "NET"), so it is not compared at all.
 */
export function withoutLoadRewrites(type: string, inner: SourceRecord['inner']): SourceRecord['inner'] {
    if (inner && type === 'ATTR' && 'zIndex' in inner) {
        const { zIndex: _zIndex, ...rest } = inner as Record<string, unknown>;
        return rest as SourceRecord['inner'];
    }
    if (!inner || (type !== 'LAYER' && type !== 'RULE_SELECTOR')) return inner;
    const copy: Record<string, unknown> = { ...inner };
    if (type === 'LAYER') for (const field of LAYER_DISPLAY_FIELDS) delete copy[field];
    const rules = copy.ruleKeyValue;
    if (type === 'RULE_SELECTOR' && rules && typeof rules === 'object' && !Array.isArray(rules)) {
        copy.ruleKeyValue = Object.fromEntries(Object.entries(rules)
            .filter(([, value]) => !(Array.isArray(value) && value.length === 2 && value[0] === 'default' && value[1] === null)));
    }
    return copy;
}

function recordType(record: SourceRecord) {
    return typeof record.outer.type === 'string' ? record.outer.type : '?';
}

function recordKey(record: SourceRecord) {
    return `${recordType(record)}\u0000${canonical(record.outer.id ?? null)}`;
}

/**
 * Record content without fields the editor rewrites on its own: the change
 * counter `ticket`, the regenerated DOCHEAD metadata and the load rewrites
 * of {@link withoutLoadRewrites}.
 */
function recordContent(record: SourceRecord) {
    const { ticket: _ticket, ...outer } = record.outer;
    let inner = withoutLoadRewrites(recordType(record), record.inner);
    if (inner && recordType(record) === 'DOCHEAD') {
        inner = Object.fromEntries(Object.entries(inner).filter(([key]) => !REGENERATED_HEADER_FIELDS.has(key)));
    }
    return canonical({ outer, inner });
}

function group(records: SourceRecord[]) {
    const groups = new Map<string, { type: string; contents: string[] }>();
    for (const record of records) {
        const key = recordKey(record);
        const entry = groups.get(key) ?? { type: recordType(record), contents: [] };
        entry.contents.push(recordContent(record));
        groups.set(key, entry);
    }
    return groups;
}

function increment(counts: Record<string, number>, type: string, amount = 1) {
    if (amount > 0) counts[type] = (counts[type] ?? 0) + amount;
}

/**
 * Compare two File Source snapshots as sets of records. Record order, key
 * order, tickets, the regenerated DOCHEAD fields and the load rewrites of
 * {@link withoutLoadRewrites} are ignored; everything else must match.
 * Text that is not File Source is compared verbatim.
 */
export function compareDocumentSources(expected: string, actual: string): SourceComparison {
    let expectedRecords: SourceRecord[];
    let actualRecords: SourceRecord[];
    try {
        expectedRecords = parseDocumentSource(expected);
        actualRecords = parseDocumentSource(actual);
    } catch {
        return { equal: expected === actual };
    }

    const before = group(expectedRecords);
    const after = group(actualRecords);
    const difference: SourceDifference = { missing: {}, unexpected: {}, changed: {}, total: 0 };

    for (const [key, { type, contents }] of before) {
        const other = after.get(key);
        if (!other) {
            increment(difference.missing, type, contents.length);
            continue;
        }
        const remaining = [...other.contents];
        let unmatched = 0;
        for (const content of contents) {
            const index = remaining.indexOf(content);
            if (index >= 0) remaining.splice(index, 1);
            else unmatched++;
        }
        const changed = Math.min(unmatched, remaining.length);
        increment(difference.changed, type, changed);
        increment(difference.missing, type, unmatched - changed);
        increment(difference.unexpected, type, remaining.length - changed);
    }
    for (const [key, { type, contents }] of after) {
        if (!before.has(key)) increment(difference.unexpected, type, contents.length);
    }

    difference.total = [difference.missing, difference.unexpected, difference.changed]
        .reduce((sum, counts) => sum + Object.values(counts).reduce((a, b) => a + b, 0), 0);
    return difference.total ? { equal: false, difference } : { equal: true };
}
