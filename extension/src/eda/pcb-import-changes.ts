import { shortDelay } from './editor-timers';
import { compareDocumentSources, type SourceDifference } from './source-compare';

/**
 * Dry run of the schematic-to-PCB import.
 *
 * The API has no way to list or apply import changes: pcb_Document.importChanges() only opens EasyEDA's
 * "Import Changes" dialog and resolves to a boolean. This module opens that dialog, reads its change rows
 * and closes it with Cancel, so no change row is applied. EasyEDA itself may still write to the PCB while the
 * dialog is open (3.2 fills an empty "Unique ID" on PCB components); the source is compared before and after,
 * and a difference is reported as `source_changed`. The dialog's table is virtualised and renders no DOM
 * rows while the EasyEDA window is in the background, so the rows are read from the table's React props.
 */

/**
 * One row of the dialog's table, as its React props hold it. Group rows have no `_action`.
 * EasyEDA 3.2: `_classification` is the row's group, the designator for a part change; `checked` is the
 * tick box's class name, `tree-checkbox1` when ticked.
 */
export type ImportRow = {
    _classification?: unknown;
    _action?: unknown;
    _object?: unknown;
    _before?: unknown;
    _after?: unknown;
    _change?: unknown;
    checked?: unknown;
    id?: unknown;
    parentId?: unknown;
};

export type ImportDecision = {
    verdict: 'would_apply' | 'refused';
    /** Why the rows would be refused; empty when they would apply. */
    reasons: string[];
    /** Rows that match no allow pattern. */
    not_allowed: string[];
};

export type ImportDryRun = {
    /** `dry_run`: rows were read; `no_dialog`: no dialog appeared; `no_rows`: the dialog showed no readable table. */
    status: 'dry_run' | 'no_dialog' | 'no_rows';
    /** What importChanges() resolved to, when it did before the dialog was handled. */
    import_returned?: boolean;
    /**
     * "Contains Design Rules" is ticked: applying would also replace the PCB's rules with the schematic's.
     * null: the box was not found or its state is not a boolean, so it may be ticked; the verdict is refused.
     */
    rules_ticked?: boolean | null;
    count?: number;
    /** Change rows as `group|action|object|before|after|ticked`, at most MAX_ROWS (see formatRow). */
    changes?: string[];
    changes_omitted?: number;
    /** Names of the group rows. */
    groups?: string[];
    verdict?: ImportDecision['verdict'];
    reasons?: string[];
    not_allowed?: string[];
    not_allowed_omitted?: number;
    /** The dialog was found and is closed again. */
    dialog_closed?: boolean;
    /** The dialog is still open: cancel it in EasyEDA before any other import. */
    dialog_left_open?: true;
    /**
     * The PCB source read after the dry run differs from the one read before it (header fields, tickets and record
     * order ignored). Absent when no difference was seen, which does not prove the PCB was left untouched.
     */
    source_changed?: SourceDifference;
    notes: string[];
};

export const IMPORT_DIALOG_ID = 'dlgShowImportChanges';
const TABLE_SELECTOR = 'div[class*="lc-table-container"]';
const RULES_SELECTOR = 'input[data-test="Contains Design Rules"]';
/** Cancel button text in the English and Chinese editor. */
const CANCEL_TEXT = /^(cancel|取消)$/i;
const FIBER_DEPTH = 8;
const MAX_ROWS = 200;
const MAX_NOT_ALLOWED = 50;

/** EasyEDA, not this tool, writes this when its Import Changes dialog opens; no option avoids it. */
const SIDE_EFFECT_NOTE = 'Opening the Import Changes dialog can change the PCB even though it is cancelled: EasyEDA 3.2 fills an empty "Unique ID" on PCB components with UNIQUE<designator>. The change is not saved; a save keeps it, and restoring a checkpoint saved before the dry run undoes it.';

const NOTES = [
    'No change row was imported: the dialog was closed with Cancel. To apply, call import_pcb_changes without dry_run: a person confirms the dialog, or auto_apply: true clicks Apply Changes when the user authorized the sync.',
    'Rows read group|action|object|before|after|ticked; the group is the designator for a part change (C1|Add Component|C1|-|C1|true, R1|Update Property|R1:Value|10k|4.7k|true). ticked is true for a ticked row; any other tick state is shown as EasyEDA gives it, so do not rely on it in allow patterns. Modify Device rows recreate the part on apply, so its PCB primitive ids change; read ids again afterwards.',
    SIDE_EFFECT_NOTE,
];

/** Walk from a DOM element up its React fiber chain to the first props that hold a `rows` array. */
export function rowsFromFiber(element: unknown, depth = FIBER_DEPTH): ImportRow[] | undefined {
    if (!element || typeof element !== 'object') return undefined;
    const key = Object.keys(element).find(name => name.startsWith('__reactFiber'));
    let fiber = key ? (element as Record<string, any>)[key] : undefined;
    for (let level = 0; fiber && level < depth; level++, fiber = fiber.return) {
        const rows = fiber.memoizedProps?.rows;
        if (Array.isArray(rows)) return rows as ImportRow[];
    }
    return undefined;
}

const text = (value: unknown) => value === undefined || value === null ? '' : String(value);

/** The class name EasyEDA 3.2 gives a ticked row's box. No unticked row has been seen, so no other value is mapped. */
const TICKED_CLASS = 'tree-checkbox1';

/** `true` for a ticked row (a boolean true or the ticked class name), `false` for a boolean false, else the raw value. */
export function tickState(checked: unknown): string {
    if (checked === true || checked === TICKED_CLASS) return 'true';
    return text(checked);
}

/** `group|action|object|before|after|ticked`, the text the allow patterns match. */
export function formatRow(row: ImportRow): string {
    return [row._classification, row._action, row._object, row._before, row._after].map(text).concat(tickState(row.checked)).join('|');
}

/** Change rows only: group headings carry no action. */
export function changeRows(rows: ImportRow[]): string[] {
    return rows.filter(row => row && text(row._action) !== '').map(formatRow);
}

export function groupRows(rows: ImportRow[]): string[] {
    return rows.filter(row => row && text(row._action) === '').map(row => text(row._change ?? row._classification)).filter(Boolean);
}

/**
 * Whether these rows would be applied under the given limits. Without allow patterns every row is allowed;
 * the rules box is always a refusal, because it adds rows that delete or reset the PCB's own rules.
 */
export function decide(input: { changes: string[]; allow?: RegExp[]; expectCount?: number; rulesTicked: boolean | null }): ImportDecision {
    const reasons: string[] = [];
    if (input.rulesTicked === null) reasons.push('the "Contains Design Rules" box was not found, so it may be ticked');
    else if (input.rulesTicked) reasons.push('"Contains Design Rules" is ticked');
    const not_allowed = input.allow?.length ? input.changes.filter(row => !input.allow!.some(pattern => pattern.test(row))) : [];
    if (not_allowed.length) reasons.push(`${not_allowed.length} row(s) match no allow pattern`);
    if (input.expectCount !== undefined && input.changes.length !== input.expectCount) {
        reasons.push(`${input.changes.length} change row(s), expected ${input.expectCount}`);
    }
    return { verdict: reasons.length ? 'refused' : 'would_apply', reasons, not_allowed };
}

type Doc = Pick<Document, 'getElementById'>;
type Win = Pick<Window, 'getComputedStyle'>;

/** Compile allow patterns; a bad one names itself. */
export function allowPatterns(sources: unknown): RegExp[] | undefined {
    if (sources === undefined) return undefined;
    if (!Array.isArray(sources) || sources.some(source => typeof source !== 'string')) throw new Error('allow must be a list of strings.');
    return sources.map(source => {
        try {
            return new RegExp(source);
        } catch (error) {
            throw new Error(`allow pattern ${JSON.stringify(source)} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`);
        }
    });
}

export type DryRunOptions = {
    schematicUuid?: string;
    allow?: RegExp[];
    expectCount?: number;
    signal?: AbortSignal;
    /** Injected for tests; default the editor's own document and window. */
    document?: Doc;
    window?: Win;
    delay?: (ms: number) => Promise<void>;
    importChanges?: (uuid?: string) => Promise<boolean>;
    /** Reads the PCB source; default eda.sys_FileManager.getDocumentSource. */
    readSource?: () => Promise<unknown>;
    dialogTimeoutMs?: number;
    rowsTimeoutMs?: number;
    closeTimeoutMs?: number;
    /** How long to keep looking for the dialog after importChanges() returned true. */
    noDialogGraceMs?: number;
    pollMs?: number;
};

/** The editor page's DOM. The extension sandbox can shadow host globals with undefined bindings, so fall back to globalThis. */
function editorDom(): { document?: Doc; window?: Win } {
    const host = typeof globalThis === 'object' ? globalThis as { document?: Doc; window?: Win } : {};
    const doc = typeof document === 'object' && document ? document : host.document;
    const win = typeof window === 'object' && window ? window : host.window ?? (host as Win);
    return {
        document: typeof doc?.getElementById === 'function' ? doc : undefined,
        window: typeof win?.getComputedStyle === 'function' ? win : undefined,
    };
}

function visible(element: HTMLElement | null, win: Win): element is HTMLElement {
    if (!element) return false;
    try {
        if (win.getComputedStyle(element).display === 'none') return false;
        return element.getBoundingClientRect().height > 0;
    } catch {
        return false;
    }
}

function cancelButton(dialog: HTMLElement): HTMLElement | undefined {
    const buttons = Array.from(dialog.querySelectorAll<HTMLElement>('button'));
    return buttons.find(button => CANCEL_TEXT.test((button.innerText ?? button.textContent ?? '').trim()));
}

/** Open the import dialog, read its rows, and close it with Cancel. Never applies anything. */
export async function dryRunImportChanges(options: DryRunOptions = {}): Promise<ImportDryRun> {
    const dom = options.document && options.window ? {} : editorDom();
    const doc = options.document ?? dom.document;
    const win = options.window ?? dom.window;
    // Without the page DOM the dialog could be opened but neither read nor closed.
    if (!doc || !win) throw new Error('The import dry run cannot reach the editor page (no document or getComputedStyle here); nothing was opened.');
    const delay = options.delay ?? shortDelay;
    const pollMs = options.pollMs ?? 250;
    const signal = options.signal;
    const checkAborted = () => {
        if (signal?.aborted) throw new Error('The import dry run was cancelled.');
    };
    const importChanges = options.importChanges ?? ((uuid?: string) => eda.pcb_Document.importChanges(uuid));
    const findDialog = () => {
        const element = doc.getElementById(IMPORT_DIALOG_ID);
        return visible(element, win) ? element : undefined;
    };
    /** Poll until `probe` gives a value (null included) or the time is up. */
    const waitFor = async <T>(probe: () => T | undefined, timeoutMs: number, abortable = true) => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
            const value = probe();
            if (value !== undefined) return value;
            if (Date.now() >= deadline) return undefined;
            if (abortable) checkAborted();
            await delay(pollMs);
        }
    };

    if (findDialog()) {
        throw new Error('An Import Changes dialog is already open. Confirm or cancel it in EasyEDA first.');
    }
    checkAborted();
    const readSource = options.readSource ?? (() => eda.sys_FileManager.getDocumentSource());
    // An unreadable source only skips the comparison; it never fails the dry run.
    const sourceNow = async () => {
        try {
            const source = await readSource();
            return typeof source === 'string' && source ? source : undefined;
        } catch {
            return undefined;
        }
    };
    const sourceBefore = await sourceNow();
    checkAborted();
    let importReturned: boolean | undefined;
    let importError: string | undefined;
    let returnedAt = 0;
    // The call may resolve only when the dialog closes, so it is not awaited before the dialog is read.
    void Promise.resolve().then(() => importChanges(options.schematicUuid)).then(
        value => { importReturned = value === true; returnedAt = Date.now(); },
        error => { importError = error instanceof Error ? error.message : String(error); },
    );
    const graceMs = options.noDialogGraceMs ?? 8_000;
    // Stop waiting once the call failed, returned false, or returned true a while ago without a dialog.
    const settledWithout = () => importError !== undefined || importReturned === false
        || (importReturned === true && Date.now() - returnedAt >= graceMs);

    let dialog: HTMLElement | null | undefined;
    const result: ImportDryRun = { status: 'no_dialog', notes: [] };
    try {
        dialog = await waitFor(() => findDialog() ?? (settledWithout() ? null : undefined), options.dialogTimeoutMs ?? 20_000);
        if (!dialog) {
            if (importError !== undefined) throw new Error(`importChanges failed: ${importError}`);
            if (importReturned !== undefined) result.import_returned = importReturned;
            result.notes.push(importReturned === false
                ? 'importChanges returned false: the import failed, or this PCB is not linked to a schematic (pass schematic_uuid).'
                : 'No Import Changes dialog appeared in time. EasyEDA opens none when there is nothing to import; if one opens later, cancel it in EasyEDA.');
            return result;
        }

        // The table fills over several renders; wait until the row count holds for three polls.
        let rows: ImportRow[] | undefined;
        let last = -1;
        let stable = 0;
        const deadline = Date.now() + (options.rowsTimeoutMs ?? 15_000);
        while (stable < 3 && Date.now() < deadline) {
            checkAborted();
            await delay(pollMs);
            rows = rowsFromFiber(dialog.querySelector(TABLE_SELECTOR));
            const count = rows ? rows.length : -1;
            stable = count >= 0 && count === last ? stable + 1 : 0;
            last = count;
        }
        if (!rows) {
            result.status = 'no_rows';
            result.notes.push('The dialog has no table this build can read; no change row was imported.', SIDE_EFFECT_NOTE);
            return result;
        }
        // A missing box fails closed: a renamed selector must not read as "not ticked".
        const rulesBox = dialog.querySelector<HTMLInputElement>(RULES_SELECTOR);
        const rulesTicked = typeof rulesBox?.checked === 'boolean' ? rulesBox.checked : null;
        const changes = changeRows(rows);
        const decision = decide({ changes, allow: options.allow, expectCount: options.expectCount, rulesTicked });
        Object.assign(result, {
            status: 'dry_run',
            ...(importReturned !== undefined ? { import_returned: importReturned } : {}),
            rules_ticked: rulesTicked,
            count: changes.length,
            changes: changes.slice(0, MAX_ROWS),
            ...(changes.length > MAX_ROWS ? { changes_omitted: changes.length - MAX_ROWS } : {}),
            groups: groupRows(rows),
            verdict: decision.verdict,
            reasons: decision.reasons,
            not_allowed: decision.not_allowed.slice(0, MAX_NOT_ALLOWED),
            ...(decision.not_allowed.length > MAX_NOT_ALLOWED ? { not_allowed_omitted: decision.not_allowed.length - MAX_NOT_ALLOWED } : {}),
            notes: [...NOTES],
        });
        return result;
    } finally {
        // Whatever happened (an abort included), a dialog this call opened is closed: it would block the editor.
        const open = dialog ?? findDialog();
        if (open) {
            cancelButton(open)?.click();
            const closed = await waitFor(() => findDialog() ? undefined : true, options.closeTimeoutMs ?? 5_000, false).catch(() => undefined);
            result.dialog_closed = closed === true;
            if (!closed) result.dialog_left_open = true;
        }
        const sourceAfter = sourceBefore === undefined ? undefined : await sourceNow();
        // Only a record-level difference is reported: an unparseable source falls back to text equality, which the
        // header regenerated on every read always fails.
        const difference = sourceAfter === undefined ? undefined : compareDocumentSources(sourceBefore!, sourceAfter).difference;
        if (difference) {
            result.source_changed = difference;
            const types = [...new Set([difference.changed, difference.missing, difference.unexpected].flatMap(Object.keys))];
            result.notes.push(`The PCB source changed during this dry run although no change row was imported: ${difference.total} record(s) differ (${types.join(', ')}). EasyEDA writes this itself when the dialog opens (or another client edited the PCB meanwhile). It is not saved yet; restore a checkpoint saved before the dry run to undo it, or a save keeps it.`);
        }
        if (result.dialog_left_open) result.notes.push('The Import Changes dialog is still open: cancel it in EasyEDA before anything else imports.');
    }
}
