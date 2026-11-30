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
const REGENERATED_HEADER_FIELDS = new Set(['client', 'version', 'updateTime']);

function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort()
            .map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'undefined';
}

function recordType(record: SourceRecord) {
    return typeof record.outer.type === 'string' ? record.outer.type : '?';
}

function recordKey(record: SourceRecord) {
    return `${recordType(record)}\u0000${canonical(record.outer.id ?? null)}`;
}

/**
 * Record content without fields the editor rewrites on its own: the change
 * counter `ticket` and the regenerated DOCHEAD metadata.
 */
function recordContent(record: SourceRecord) {
    const { ticket: _ticket, ...outer } = record.outer;
    let inner = record.inner;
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
 * Compare two File Source snapshots as sets of records. Record order, tickets
 * and the regenerated DOCHEAD fields are ignored; everything else must match.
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
