import { checkpointStore, type Checkpoint, type CheckpointListOptions } from './checkpoint-store';
import { compareRestored, designFingerprint, foreignChanges, refusal, regionRuleAssignments, RollbackRefusedError, type RegionRuleField, type RollbackOutcome, type RollbackScope } from './rollback-guard';
import { compareDocumentSources, type SourceDifference } from './source-compare';
import { regionRulesWarning, type RegionRulesReapply, type RestoreMismatch } from '@copilot/shared/rollback';
import { withTimeout } from '../timeout';
import "@copilot/shared/types/eda";

export interface RestoreReport {
    restored: boolean;
    /** Number of setDocumentSource calls made; absent when nothing was written. */
    attempts?: number;
    /** Why an accepted write still did not restore the checkpoint. */
    verification?: {
        reason: 'source-mismatch' | 'readback-unavailable' | 'document-changed';
        difference?: SourceDifference;
    };
    /** The records that still differ from the checkpoint, by key, with the region rule fields that were lost. */
    restore_mismatch?: RestoreMismatch;
    /** A read-back failed with this error (a missing source is reported as verification.reason only). */
    restore_check_error?: string;
    /** PCB only: the restore lost region rule fields, and the region rules saved with the checkpoint were written back. */
    region_rules_reapplied?: RegionRulesReapply;
    /**
     * PCB only, after any accepted write of a checkpoint with region rule assignments: EasyEDA can drop them at
     * the next save even when the read-back shows them, which no check at restore time can see.
     */
    region_rules_warning?: string;
}

// One retry covers a write the editor accepted but did not fully apply.
const RESTORE_WRITE_ATTEMPTS = 2;

// Persistent sources stay in IndexedDB. Only temporary checkpoints retain content.
let lastCheckpoint: { id: string; temporary?: Checkpoint } | undefined;
// Temporary (minor) checkpoints stay addressable by ID so rollback never depends on lastCheckpoint.
const temporaries = new Map<string, Checkpoint>();
const RETAINED_TEMPORARIES = 4;
const pinned = new Map<string, number>();
// The newest persistent checkpoint, by ID and fingerprint only, so an unchanged document can reuse it.
let lastPersisted: { id: string; pageId: string; fingerprint: string } | undefined;
let saveTail = Promise.resolve();
let pendingSaves = 0;
let restoring = false;

const getCurrentPage = async () => {
    const page = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (typeof page?.uuid !== 'string' || !page.uuid) throw new Error('Current document UUID is unavailable');
    return { uuid: page.uuid, documentType: page.documentType };
}
const getCurrentPageId = async () => (await getCurrentPage()).uuid;

/** EDMT_EditorDocumentType.PCB; the editor document type of a PCB tab. */
const PCB_DOCUMENT_TYPE = 3;
const REGION_RULES_TIMEOUT_MS = 5_000;

/**
 * The PCB's region rules as plain JSON, or undefined when there are none or they cannot be read.
 * A failure here never fails the checkpoint: the snapshot only helps a later restore.
 */
async function readRegionRules(): Promise<Array<Record<string, unknown>> | undefined> {
    try {
        const rules = await withTimeout(() => eda.pcb_Drc.getRegionRules(), REGION_RULES_TIMEOUT_MS, 'region rules read timed out');
        if (!Array.isArray(rules) || !rules.length) return undefined;
        const copy: unknown = JSON.parse(JSON.stringify(rules));
        return Array.isArray(copy) && copy.length && copy.every(rule => rule && typeof rule === 'object' && !Array.isArray(rule))
            ? copy as Array<Record<string, unknown>> : undefined;
    } catch {
        return undefined;
    }
}

export type SaveCheckpointOptions = {
    /**
     * For automatic baselines (before each execute_js): when the document is unchanged since the newest persistent
     * checkpoint, return that checkpoint instead of storing an identical copy. Explicitly named saves never pass it.
     */
    reuseUnchanged?: boolean;
};

function saveCheckpoint(minor: boolean, name?: string, options: SaveCheckpointOptions = {}): Promise<string | null> {
    // Capture sources only once a save reaches the front. Bound waiting requests too.
    if (pendingSaves >= 8) {
        eda.sys_Message.showToastMessage('Too many pending checkpoint saves; wait and retry.', ESYS_ToastMessageType.ERROR);
        return Promise.resolve(null);
    }
    pendingSaves++;
    const operation = saveTail.then(() => createCheckpoint(minor, name, options));
    saveTail = operation.then(() => undefined, () => undefined);
    return operation.finally(() => { pendingSaves--; });
}

async function createCheckpoint(minor: boolean, name?: string, options: SaveCheckpointOptions = {}) {
    try {
        if (name !== undefined && (typeof name !== 'string' || name.trim().length > 200)) {
            throw new Error('Checkpoint name must be a string of at most 200 characters');
        }
        const page = await getCurrentPage();
        const pageId = page.uuid;
        const content = await eda.sys_FileManager.getDocumentSource();
        if (typeof content !== 'string' || !content) {
            eda.sys_Message.showToastMessage('Failed insert checkpoint to db: not found content', ESYS_ToastMessageType.WARNING);
            return null;
        }

        const checkpoint: Checkpoint = {
            _id: crypto.randomUUID(),
            timestamp: Date.now(),
            content,
            ...(name?.trim() ? { name: name.trim() } : {}),
            pageId,
            fingerprint: designFingerprint(content),
        };

        if (await getCurrentPageId() !== pageId) {
            throw new Error('Current document changed while creating checkpoint');
        }

        if (!minor && options.reuseUnchanged && lastPersisted && lastPersisted.pageId === pageId
            && lastPersisted.fingerprint === checkpoint.fingerprint) {
            const reused = lastPersisted.id;
            // History pruning or a delete may have removed it; then store a fresh copy instead.
            if (await checkpointStore.has(reused).catch(() => false)) {
                lastCheckpoint = { id: reused };
                return reused;
            }
        }

        if (page.documentType === PCB_DOCUMENT_TYPE) {
            const regionRules = await readRegionRules();
            // Rules read after a tab switch belong to another document; keep the checkpoint without them.
            if (regionRules && await getCurrentPageId().catch(() => undefined) === pageId) checkpoint.regionRules = regionRules;
        }

        if (!minor) {
            for (const [id, expiresAt] of pinned) if (expiresAt <= Date.now()) pinned.delete(id);
            lastPersisted = undefined;
            await checkpointStore.add(checkpoint, id => (pinned.get(id) ?? 0) > Date.now());
            lastPersisted = { id: checkpoint._id, pageId, fingerprint: checkpoint.fingerprint! };
            eda.sys_Message.showToastMessage('Create checkpoint', ESYS_ToastMessageType.SUCCESS);
        }

        lastCheckpoint = { id: checkpoint._id, ...(minor ? { temporary: checkpoint } : {}) };
        if (minor) {
            temporaries.set(checkpoint._id, checkpoint);
            while (temporaries.size > RETAINED_TEMPORARIES) temporaries.delete(temporaries.keys().next().value!);
        }
        return checkpoint._id;
    } catch (error) {
        eda.sys_Message.showToastMessage('Failed to save checkpoint: ' + (error as Error).message, ESYS_ToastMessageType.ERROR);
        return null;
    }
}

const confirmationMessage = (...args: Parameters<typeof eda.sys_Dialog.showConfirmationMessage>) => {
    return new Promise<boolean>((resolve) => {
        eda.sys_Dialog.showConfirmationMessage(args[0], args[1], args[2], args[3], resolve);
    })
}

const getCheckpoint = async (id: string) => temporaries.get(id) ?? await checkpointStore.get(id);

async function restoreCheckpoint(id?: string, allAgree = false, signal?: AbortSignal) {
    return (await restoreCheckpointWithReport(id, allAgree, signal)).restored;
}

/** Explicit (user or agent) restore. Not guarded: the caller asked to discard later changes. */
async function restoreCheckpointWithReport(id?: string, allAgree = false, signal?: AbortSignal): Promise<RestoreReport> {
    signal?.throwIfAborted();
    if (restoring) {
        eda.sys_Message.showToastMessage('A checkpoint restore is already in progress.', ESYS_ToastMessageType.ERROR);
        return { restored: false };
    }
    restoring = true;
    try { return await applyCheckpoint(id, allAgree, signal); }
    finally { restoring = false; }
}

type RollbackOptions = { signal?: AbortSignal; baselineChanged?: boolean };

/**
 * Automatic rollback after a failed operation, by explicit checkpoint ID only.
 * Restores only if every change since the checkpoint is owned by `scope`;
 * otherwise nothing is written and a refusal is returned.
 */
async function rollbackCheckpoint(id: string, scope: RollbackScope, options: RollbackOptions = {}): Promise<RollbackOutcome> {
    const { signal, baselineChanged } = options;
    signal?.throwIfAborted();
    if (typeof id !== 'string' || !id) return { rollback: 'failed', checkpointId: String(id ?? ''), reason: 'Automatic rollback requires an explicit checkpoint ID' };
    if (baselineChanged) return refused(refusal(id, [], true));
    if (restoring) {
        eda.sys_Message.showToastMessage('A checkpoint restore is already in progress.', ESYS_ToastMessageType.ERROR);
        return { rollback: 'failed', checkpointId: id, reason: 'A checkpoint restore is already in progress' };
    }
    restoring = true;
    try {
        const restored = await applyCheckpoint(id, true, signal, async checkpoint => {
            // Last read before the write: compare the checkpoint with the page as it is now.
            const current = await eda.sys_FileManager.getDocumentSource();
            signal?.throwIfAborted();
            if (typeof current !== 'string' || !current) throw new RollbackRefusedError('rollback check', { ...refusal(id, []), reason: 'current page source is unavailable' });
            if (current === checkpoint.content) return;
            let foreign: string[];
            try { foreign = foreignChanges(checkpoint.content, current, scope); }
            catch (error) {
                throw new RollbackRefusedError('rollback check', { ...refusal(id, []), reason: `page source could not be compared with the checkpoint: ${(error as Error).message}` });
            }
            if (foreign.length) throw new RollbackRefusedError('rollback check', refusal(id, foreign));
        });
        return rollbackOutcome(id, restored);
    } catch (error) {
        if (error instanceof RollbackRefusedError) return refused(error.refusal);
        throw error;
    } finally { restoring = false; }

    function refused(value: ReturnType<typeof refusal>) {
        eda.sys_Message.showToastMessage(`Automatic rollback refused: ${value.reason}. Checkpoint ${value.checkpointId} was kept.`, ESYS_ToastMessageType.WARNING);
        return value;
    }
}

/** Whether the current page still equals the checkpoint (cheap fingerprint comparison). */
async function matchesCurrentPage(id: string) {
    const checkpoint = await getCheckpoint(id);
    if (!checkpoint || typeof checkpoint.content !== 'string' || !checkpoint.content) return false;
    const current = await eda.sys_FileManager.getDocumentSource();
    if (typeof current !== 'string' || !current) return false;
    // An older record's raw-source fingerprint never matches; its content is hashed instead.
    const fingerprint = designFingerprint(current);
    if (fingerprint === checkpoint.fingerprint || fingerprint === designFingerprint(checkpoint.content)) return true;
    // Byte differences the guard ignores (ticket renumbering, page header) are not a content change.
    try { return foreignChanges(checkpoint.content, current, { ownsNewRecords: false }).length === 0; }
    catch { return false; }
}

/**
 * A rollback counts as restored once the editor accepted the checkpoint source, even when the read-back
 * still differs: the page was overwritten either way, and the outcome says what differs.
 */
function rollbackOutcome(id: string, report: RestoreReport): RollbackOutcome {
    const reason = report.verification?.reason;
    if (!report.restored && !reason) return { rollback: 'failed', checkpointId: id, reason: 'checkpoint restore failed' };
    const checkError = report.restore_check_error
        ?? (reason === 'document-changed' ? PAGE_CHANGED
            : reason === 'readback-unavailable' ? 'page source is unavailable after the restore'
                : reason === 'source-mismatch' && !report.restore_mismatch
                    ? `the read-back still differs from the checkpoint in ${report.verification?.difference?.total ?? 'some'} record(s)`
                    : undefined);
    return {
        rollback: 'restored', checkpointId: id,
        ...(report.restore_mismatch ? { restore_mismatch: report.restore_mismatch } : {}),
        ...(checkError ? { restore_check_error: checkError } : {}),
        ...(report.region_rules_reapplied ? { region_rules_reapplied: report.region_rules_reapplied } : {}),
        ...(report.region_rules_warning ? { region_rules_warning: report.region_rules_warning } : {}),
    };
}

async function applyCheckpoint(id?: string, allAgree = false, signal?: AbortSignal, verify?: (checkpoint: Checkpoint) => Promise<void>): Promise<RestoreReport> {
    signal?.throwIfAborted();
    const previous = lastCheckpoint;
    let checkpoint: Checkpoint | undefined;

    if (!id) {
        checkpoint = previous?.temporary ?? (previous ? await checkpointStore.get(previous.id) : undefined);
    }
    else {
        checkpoint = await getCheckpoint(id);
    }
    signal?.throwIfAborted();

    if (!checkpoint) {
        eda.sys_Message.showToastMessage('Not found checkpoint to restore', ESYS_ToastMessageType.INFO);
        return { restored: false };
    }

    if (!checkpoint.pageId) {
        eda.sys_Message.showToastMessage('This legacy checkpoint has no document UUID and cannot be restored safely.', ESYS_ToastMessageType.ERROR);
        return { restored: false };
    }

    if (typeof checkpoint.content !== 'string' || !checkpoint.content) {
        eda.sys_Message.showToastMessage('This checkpoint has no valid document source.', ESYS_ToastMessageType.ERROR);
        return { restored: false };
    }

    if (checkpoint.pageId !== await getCurrentPageId()) {
        eda.sys_Message.showToastMessage('This checkpoint was not created for this page.', ESYS_ToastMessageType.ERROR);
        return { restored: false };
    }

    if (!allAgree)
        if (!await confirmationMessage('Are you sure you want to restore this checkpoint? Current changes may be lost.', 'Restore'))
            return { restored: false };

    signal?.throwIfAborted();

    // The confirmation dialog and UUID lookup both yield to the editor.
    if (checkpoint.pageId !== await getCurrentPageId()) {
        eda.sys_Message.showToastMessage('This checkpoint was not created for this page.', ESYS_ToastMessageType.ERROR);
        return { restored: false };
    }
    signal?.throwIfAborted();
    await verify?.(checkpoint);

    try {
        // Whatever the outcome, the document may no longer match the newest stored baseline.
        lastPersisted = undefined;
        const report = await writeAndVerify(checkpoint);
        if (report.restored && lastCheckpoint === previous && previous?.id === checkpoint._id) lastCheckpoint = undefined;
        if (report.restored) temporaries.delete(checkpoint._id);
        if (report.restored) eda.sys_Message.showToastMessage('Loaded checkpoint', ESYS_ToastMessageType.SUCCESS);
        else if (report.verification?.difference) {
            eda.sys_Message.showToastMessage(
                `Checkpoint restore not verified: ${report.verification.difference.total} record(s) still differ`,
                ESYS_ToastMessageType.ERROR,
            );
        }
        else eda.sys_Message.showToastMessage('Fail load checkpoint', ESYS_ToastMessageType.ERROR);
        return report;
    } catch (error) {
        eda.sys_Message.showToastMessage('Failed to restore checkpoint: ' + (error as Error).message, ESYS_ToastMessageType.ERROR);
        return { restored: false };
    }
}

/**
 * setDocumentSource() returning true only means the editor accepted the text; data can still be
 * dropped (a PCB region's rule assignment has been seen to go: EasyEDA Pro 3.2 empties the
 * region's RULE_SELECTOR ruleKeyValue on the first write after a change). Read the document back
 * and compare it with the checkpoint before reporting a restore, writing once more if the first
 * read-back differs. When a PCB read-back has lost region rule fields, the region rules saved with
 * the checkpoint are written back first and the page is read again; if that does not bring the
 * page back (or there are no saved rules), the source is written once more, which has brought the
 * assignment back on 3.2. Every read and write first checks that the checkpoint's page is still the
 * active one: a tab switch would otherwise compare, or overwrite the region rules of, another document.
 */
async function writeAndVerify(checkpoint: Checkpoint): Promise<RestoreReport> {
    const writes = { accepted: 0 };
    const report = await writeUntilVerified(checkpoint, writes);
    const assignments = writes.accepted ? regionRuleAssignments(checkpoint.content) : 0;
    return assignments ? { ...report, region_rules_warning: regionRulesWarning(assignments) } : report;
}

async function writeUntilVerified(checkpoint: Checkpoint, writes: { accepted: number }): Promise<RestoreReport> {
    const { content } = checkpoint;
    let last: Omit<RestoreReport, 'restored' | 'attempts'> = {};
    for (let attempt = 1; attempt <= RESTORE_WRITE_ATTEMPTS; attempt++) {
        // A retry writes again only to the checkpoint's own page.
        if (attempt > 1 && !await stillOnPage(checkpoint)) {
            return { ...last, restored: false, attempts: attempt - 1, verification: { reason: 'document-changed' } };
        }
        if (!await eda.sys_FileManager.setDocumentSource(content)) return { restored: false, attempts: attempt };
        writes.accepted++;
        const read = await readBack(checkpoint);
        if (read.changed) return { restored: false, attempts: attempt, verification: { reason: 'document-changed' } };
        if (read.source === undefined) {
            last = { verification: { reason: 'readback-unavailable' }, ...(read.error ? { restore_check_error: read.error } : {}) };
            continue;
        }
        const comparison = compareDocumentSources(content, read.source);
        if (comparison.equal) return { restored: true, attempts: attempt };
        const first = describeMismatch(content, read.source);
        if (first.regionRuleFields.length) {
            const reapplied = await reapplyRegionRules(checkpoint, first, comparison.difference);
            if (reapplied.restored || attempt === RESTORE_WRITE_ATTEMPTS || reapplied.verification?.reason === 'document-changed') {
                return { ...reapplied, attempts: attempt };
            }
            const { restored: _restored, ...rest } = reapplied;
            last = rest;
            continue;
        }
        last = { verification: sourceMismatch(comparison.difference), ...(first.mismatch ? { restore_mismatch: first.mismatch } : {}) };
    }
    return { restored: false, attempts: RESTORE_WRITE_ATTEMPTS, ...last };
}

const FIXED_LIMIT = 10;
const PAGE_CHANGED = 'the active page is no longer the restored one, so it was not read back';
/** Whether the checkpoint's page is still active; an unreadable page counts as not. */
const stillOnPage = async (checkpoint: Checkpoint) => await getCurrentPageId().catch(() => undefined) === checkpoint.pageId;
const fieldKey = (item: RegionRuleField) => `${item.record}\u0000${item.field}`;
const sourceMismatch = (difference?: SourceDifference): NonNullable<RestoreReport['verification']> =>
    ({ reason: 'source-mismatch', ...(difference ? { difference } : {}) });

/** The page source after a restore, unless the page changed (before or during the read) or the read failed. */
async function readBack(checkpoint: Checkpoint): Promise<{ changed?: true; source?: string; error?: string }> {
    if (!await stillOnPage(checkpoint)) return { changed: true };
    let source: unknown;
    try {
        source = await eda.sys_FileManager.getDocumentSource();
    } catch (error) {
        return { error: (error as Error).message };
    }
    // A tab switch during the read returns another document's source.
    if (!await stillOnPage(checkpoint)) return { changed: true };
    return typeof source === 'string' && source ? { source } : {};
}

/** Record keys and region rule fields that differ; text that is not File Source has none. */
function describeMismatch(expected: string, actual: string): ReturnType<typeof compareRestored> {
    try {
        return compareRestored(expected, actual);
    } catch {
        return { regionRuleFields: [] };
    }
}

async function reapplyRegionRules(
    checkpoint: Checkpoint,
    first: ReturnType<typeof compareRestored>,
    difference: SourceDifference | undefined,
): Promise<Omit<RestoreReport, 'attempts'>> {
    const lost = first.regionRuleFields;
    const notApplied = (reason: string): Omit<RestoreReport, 'attempts'> => ({
        restored: false,
        verification: sourceMismatch(difference),
        restore_mismatch: first.mismatch,
        region_rules_reapplied: { reapplied: false, fixed: [], still_differing: lost.length, reason },
    });
    const saved = checkpoint.regionRules;
    // overwriteRegionRules replaces every region rule of the PCB, so it is only ever given a saved, non-empty list.
    if (!Array.isArray(saved) || !saved.length) {
        return notApplied('the checkpoint has no saved region rules (saved before this check existed, or the PCB had none)');
    }
    // overwriteRegionRules acts on the active PCB, so the page is checked right before the write.
    if (!await stillOnPage(checkpoint)) return notApplied('the active page changed after the restore, so another PCB\'s region rules were not overwritten');
    try {
        if (await eda.pcb_Drc.overwriteRegionRules(saved) !== true) return notApplied('overwriteRegionRules returned false');
    } catch (error) {
        return notApplied(`overwriteRegionRules failed: ${(error as Error).message}`);
    }
    const read = await readBack(checkpoint);
    if (read.source === undefined) {
        return {
            restored: false,
            verification: { reason: read.changed ? 'document-changed' : 'readback-unavailable' },
            restore_mismatch: first.mismatch,
            restore_check_error: `read-back after re-applying region rules failed: ${read.changed ? PAGE_CHANGED : read.error ?? 'page source is unavailable'}`,
            region_rules_reapplied: { reapplied: true, fixed: [], still_differing: lost.length },
        };
    }
    const comparison = compareDocumentSources(checkpoint.content, read.source);
    const second = describeMismatch(checkpoint.content, read.source);
    const still = new Set(second.regionRuleFields.map(fieldKey));
    const fixed = lost.filter(item => !still.has(fieldKey(item)));
    return {
        restored: comparison.equal,
        ...(comparison.equal ? {} : { verification: sourceMismatch(comparison.difference) }),
        ...(second.mismatch ? { restore_mismatch: second.mismatch } : {}),
        region_rules_reapplied: {
            reapplied: true,
            fixed: fixed.slice(0, FIXED_LIMIT),
            ...(fixed.length > FIXED_LIMIT ? { fixed_omitted: fixed.length - FIXED_LIMIT } : {}),
            still_differing: lost.length - fixed.length,
        },
    };
}

async function listCheckpoints(options?: CheckpointListOptions) {
    const currentPageId = await getCurrentPageId();
    const checkpoints = await checkpointStore.listMetadata(options);

    return checkpoints
        .map(checkpoint => ({
            _id: checkpoint._id,
            timestamp: checkpoint.timestamp,
            name: checkpoint.name == null ? `Unnamed — ${new Date(checkpoint.timestamp).toISOString()}` : String(checkpoint.name),
            pageId: checkpoint.pageId,
            isCurrentPage: Boolean(checkpoint.pageId) && checkpoint.pageId === currentPageId,
        }));
}

async function readCheckpoint(id: string) {
    const checkpoint = await getCheckpoint(id);
    if (!checkpoint) return null;

    return {
        _id: checkpoint._id,
        timestamp: checkpoint.timestamp,
        name: checkpoint.name == null ? undefined : String(checkpoint.name),
        pageId: checkpoint.pageId,
        content: checkpoint.content,
    };
}

export const checkpointer = {
    pin: (id: string, expiresAt: number) => { pinned.set(id, expiresAt); },
    unpin: (id: string) => { pinned.delete(id); },
    restore: restoreCheckpoint,
    restoreWithReport: restoreCheckpointWithReport,
    rollback: rollbackCheckpoint,
    matchesCurrentPage,
    save: saveCheckpoint,
    list: listCheckpoints,
    read: readCheckpoint,
    hasCheckpoint: () => !!lastCheckpoint
}
