import { withTimeout } from '../timeout';

/** The part of an EasyEDA pcb_Primitive* API that deletes by primitive ID. */
export type PrimitiveDeleteApi = {
    getAllPrimitiveId(): Promise<Array<string>>;
    delete(primitiveIds: Array<string>): Promise<boolean>;
};

export type DeleteVerification = {
    /** IDs that were requested and are gone after the delete. */
    deleted: string[];
    /** IDs that were requested and are still listed after the delete. */
    remaining: string[];
    /** What delete() returned; undefined when it threw. */
    returned?: boolean;
    /** Message of a delete() throw or timeout. */
    deleteError?: string;
    /** Message of a failed read-back; the deletion is then unverified and `deleted` is empty. */
    readBackError?: string;
};

const DEFAULT_TIMEOUT_MS = 5000;

function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Delete primitives and confirm the result by reading the IDs back.
 *
 * EasyEDA delete() can return true without removing anything (for example a
 * via ID passed to pcb_PrimitiveLine.delete, or a footprint via passed to
 * pcb_PrimitiveVia.delete), so the return value alone is not evidence. Only
 * IDs that are absent from getAllPrimitiveId() afterwards count as deleted.
 */
export async function deleteAndVerify(
    api: PrimitiveDeleteApi,
    ids: readonly string[],
    options: { label?: string; timeoutMs?: number } = {},
): Promise<DeleteVerification> {
    const requested = [...new Set(ids.filter(id => typeof id === 'string' && id))];
    if (!requested.length) return { deleted: [], remaining: [] };
    const label = options.label ?? 'primitive';
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const result: DeleteVerification = { deleted: [], remaining: [] };
    try {
        result.returned = await withTimeout(api.delete(requested), timeoutMs, `${label} delete timeout`);
    } catch (error) {
        result.deleteError = errorMessage(error);
    }

    let present: Set<string>;
    try {
        present = new Set(await withTimeout(api.getAllPrimitiveId(), timeoutMs, `${label} read-back timeout`));
    } catch (error) {
        result.readBackError = errorMessage(error);
        return result;
    }
    for (const id of requested) (present.has(id) ? result.remaining : result.deleted).push(id);
    return result;
}

/** One line for a warning or error: how many are left and which (bounded). */
export function describeRemaining(label: string, remaining: readonly string[], limit = 10) {
    const sample = remaining.slice(0, limit).join(', ');
    const more = remaining.length > limit ? ` and ${remaining.length - limit} more` : '';
    return `${label}: ${remaining.length} primitive(s) still present after delete (${sample}${more})`;
}

/**
 * A footprint (pad-stack) via has the ID `<componentId>e<n>`. It has no board
 * VIA record of its own; pcb_PrimitiveVia.delete() on it only blanks the
 * footprint's PAD_NET, which corrupts the part. Only a prefix that is a real
 * component ID counts: plain via IDs are hex and often end in "e<digit>" too.
 */
export function isFootprintViaId(id: string, componentIds: ReadonlySet<string>) {
    const match = /^(.+)e\d+$/.exec(id);
    return Boolean(match && componentIds.has(match[1]));
}

/** Split via IDs into board vias and footprint vias. */
export function splitFootprintVias(ids: readonly string[], componentIds: ReadonlySet<string>) {
    const board: string[] = [];
    const footprint: string[] = [];
    for (const id of ids) (isFootprintViaId(id, componentIds) ? footprint : board).push(id);
    return { board, footprint };
}
