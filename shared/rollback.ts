/**
 * Wire contract for an automatic rollback that was refused because the page
 * changed outside the failed operation. Errors cross the EasyEDA bridge as
 * strings, so the structured part is embedded after a fixed marker and can be
 * recovered with {@link parseRollbackRefusal}.
 */
export const ROLLBACK_REFUSED_MARKER = 'ROLLBACK_REFUSED ';
export const ROLLBACK_REFUSED_REASON = 'page changed by someone else since checkpoint';

export type RollbackRefusal = {
    rollback: 'refused';
    reason: string;
    checkpointId: string;
    /** Temporary checkpoint of a nested step when it differs from `checkpointId`. */
    innerCheckpointId?: string;
    /** Number of changed source records that the operation did not own. */
    foreignChanges?: number;
    /** A few foreign record keys (`TYPE:id`) for diagnosis. */
    sample?: string[];
    /** True when the page already differed from the checkpoint before the operation started. */
    baselineChanged?: boolean;
};

export function formatRollbackRefusal(message: string, refusal: RollbackRefusal): string {
    return `${message}; automatic rollback refused (${refusal.reason}). Restore explicitly by checkpoint ID if the other changes may be discarded. ${ROLLBACK_REFUSED_MARKER}${JSON.stringify(refusal)}`;
}

export function parseRollbackRefusal(message: unknown): RollbackRefusal | undefined {
    if (typeof message !== 'string') return undefined;
    const index = message.lastIndexOf(ROLLBACK_REFUSED_MARKER);
    if (index < 0) return undefined;
    const start = index + ROLLBACK_REFUSED_MARKER.length;
    if (message[start] !== '{') return undefined;
    // Later layers may append text (e.g. an operation ID), so take one balanced JSON object.
    let depth = 0;
    let end = -1;
    let inString = false;
    for (let i = start; i < message.length && end < 0; i++) {
        const char = message[i];
        if (inString) {
            if (char === '\\') i++;
            else if (char === '"') inString = false;
        } else if (char === '"') inString = true;
        else if (char === '{') depth++;
        else if (char === '}' && --depth === 0) end = i + 1;
    }
    if (end < 0) return undefined;
    try {
        const value = JSON.parse(message.slice(start, end));
        if (value?.rollback !== 'refused' || typeof value.checkpointId !== 'string' || typeof value.reason !== 'string') return undefined;
        return value as RollbackRefusal;
    } catch {
        return undefined;
    }
}

export type RollbackScope = {
    /** Records absent from the checkpoint are this operation's (default true). */
    ownsNewRecords?: boolean;
    /** Records present in the checkpoint but now missing are this operation's (default false). */
    ownsRemovedRecords?: boolean;
    /** Record IDs (and their child records) the operation may change or delete. */
    ids?: Iterable<string>;
    /** Record types (and their child records) the operation may change or delete, e.g. WIRE. */
    types?: Iterable<string>;
    /** Schematic components (and children) whose base Designator is listed, in either source. */
    designators?: Iterable<string>;
};

/**
 * Records that differ between a checkpoint and the page read back right after
 * restoring it. EasyEDA's setDocumentSource can report success yet drop data
 * (for example a PCB region's rule assignment), so a PCB restore is read back.
 */
export type RestoreMismatch = {
    /** Number of changed, missing or extra records (ticket renumbering excluded). */
    differing: number;
    /** A few record keys (`TYPE:id`). */
    sample: string[];
    /** Region rule fields (of a region's RULE_SELECTOR or REGION record) that changed or were lost, named explicitly. */
    region_rule_fields?: Array<{ record: string; field: string }>;
    /** Region rule fields beyond the listed ones. */
    region_rule_fields_omitted?: number;
};

export function formatRestoreMismatch(mismatch: RestoreMismatch): string {
    const regions = mismatch.region_rule_fields?.length
        ? `; region rule fields lost or changed: ${mismatch.region_rule_fields.map(item => `${item.record} ${item.field}`).join(', ')}`
            + (mismatch.region_rule_fields_omitted ? ` and ${mismatch.region_rule_fields_omitted} more` : '')
        : '';
    return `restore_mismatch: ${mismatch.differing} record(s) differ from the checkpoint after the restore (${mismatch.sample.join(', ')})${regions}`;
}

/**
 * What happened when a PCB restore lost region rule fields and the region rules saved with the checkpoint
 * were written back with overwriteRegionRules. The restore_mismatch next to it is the second read-back.
 */
export type RegionRulesReapply = {
    /** overwriteRegionRules ran with the checkpoint's saved region rules and returned true. */
    reapplied: boolean;
    /** Lost region rule fields that the second read-back shows as saved again (at most ten). */
    fixed: Array<{ record: string; field: string }>;
    fixed_omitted?: number;
    /** Lost region rule fields that still differ (listed in restore_mismatch). */
    still_differing: number;
    /** Why nothing was written, or what failed. */
    reason?: string;
};

export function formatRegionRulesReapply(value: RegionRulesReapply): string {
    const fixed = value.fixed.length + (value.fixed_omitted ?? 0);
    return `region_rules_reapplied: ${value.reapplied ? 'yes' : 'no'}, ${fixed} region rule field(s) back, ${value.still_differing} still differ`
        + (value.reason ? ` (${value.reason})` : '');
}

/**
 * EasyEDA can drop region rule assignments at the next save, close or reopen after setDocumentSource restored a
 * PCB, even when the read-back right after the restore shows them; re-writing them before the save has not
 * prevented it. No read-back at restore time can see that loss, so a restore of a PCB with region rules says so.
 */
export function regionRulesWarning(assignments: number): string {
    return `the restored PCB has ${assignments} region rule assignment(s); EasyEDA can drop them at the next save, close or reopen `
        + 'after a restore even though they read back now. After the next save, read eda.pcb_Drc.getRegionRules() with execute_js '
        + 'and set any rule that is gone again with eda.pcb_Drc.overwriteRegionRules(...)';
}

export type RollbackOutcome =
    | { rollback: 'restored'; checkpointId: string; restore_mismatch?: RestoreMismatch; restore_check_error?: string;
        region_rules_reapplied?: RegionRulesReapply; region_rules_warning?: string }
    | { rollback: 'failed'; checkpointId: string; reason: string }
    | RollbackRefusal;

/**
 * What the read-back after an automatic rollback still reports, as a "; ..." suffix for the failure
 * message. Empty when the restored page matched its checkpoint (or the rollback did not restore).
 */
export function formatRollbackReadBack(outcome: RollbackOutcome): string {
    if (outcome.rollback !== 'restored') return '';
    return (outcome.restore_mismatch ? `; ${formatRestoreMismatch(outcome.restore_mismatch)}` : '')
        + (outcome.restore_check_error ? `; restore_check_error: ${outcome.restore_check_error}` : '')
        + (outcome.region_rules_reapplied ? `; ${formatRegionRulesReapply(outcome.region_rules_reapplied)}` : '')
        + (outcome.region_rules_warning ? `; region_rules_warning: ${outcome.region_rules_warning}` : '');
}

