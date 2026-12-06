import test from 'node:test';
import assert from 'node:assert/strict';
import {
    allowPatterns, changeRows, decide, dryRunImportChanges, formatRow, groupRows, IMPORT_DIALOG_ID, rowsFromFiber, tickState,
    type ImportRow,
} from '../src/eda/pcb-import-changes';

/**
 * Rows in the shape EasyEDA 3.2 gives them: one group per designator, `checked` is the tick box's class name.
 * The Add Component and Update Property rows are as observed; the Remove Component row's last columns are assumed.
 */
const TICKED = 'tree-checkbox1';
const ROWS: ImportRow[] = [
    { id: '0', _change: 'C1', checked: TICKED },
    { id: '0_0', parentId: '0', _classification: 'C1', _action: 'Add Component', _object: 'C1', _before: '-', _after: 'C1', checked: TICKED },
    { id: '1', _change: 'R1', checked: TICKED },
    { id: '1_0', parentId: '1', _classification: 'R1', _action: 'Update Property', _object: 'R1:Value', _before: '10k', _after: '4.7k', checked: TICKED },
    { id: '2', _change: 'H1', checked: TICKED },
    { id: '2_0', parentId: '2', _classification: 'H1', _action: 'Remove Component', _object: 'H1', _before: 'H1', _after: '-', checked: TICKED },
];
const ADD_C1 = 'C1|Add Component|C1|-|C1|true';
const VALUE_R1 = 'R1|Update Property|R1:Value|10k|4.7k|true';
const REMOVE_H1 = 'H1|Remove Component|H1|H1|-|true';

const PCB_SOURCE = [
    '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-1","client":"a","updateTime":1}|',
    '{"type":"COMPONENT","id":"e1","ticket":1}||{"x":0,"y":0,"attrs":{"Designator":"H1","Unique ID":""}}',
].join('\n');

/** A table element whose React fiber holds the rows a few levels up, as the dialog's does. */
function tableWith(rows: () => ImportRow[] | undefined) {
    const top = { memoizedProps: { get rows() { return rows(); } }, return: null };
    const mid = { memoizedProps: { className: 'x' }, return: top };
    return { __reactFiber$abc: { memoizedProps: {}, return: mid } };
}

type FakeOptions = {
    rows?: () => ImportRow[] | undefined;
    /** null: the dialog has no rules box. */
    rulesTicked?: boolean | null;
    cancelText?: string;
    cancelCloses?: boolean;
    opens?: boolean;
    returns?: boolean | Error;
    noTable?: boolean;
    /** The PCB source; the dialog opening calls `onOpen` to change it, as EasyEDA does. */
    source?: { text?: string; onOpen?: (text: string) => string; fails?: boolean };
};

function fakeEditor(options: FakeOptions = {}) {
    const state = { open: false, cancelClicks: 0, imports: [] as Array<string | undefined> };
    const cancel = {
        innerText: options.cancelText ?? 'Cancel',
        click() {
            state.cancelClicks++;
            if (options.cancelCloses !== false) state.open = false;
        },
    };
    const apply = { innerText: 'Apply Changes', click() { throw new Error('apply must never be clicked'); } };
    const dialog = {
        getBoundingClientRect: () => ({ height: state.open ? 400 : 0 }),
        querySelector(selector: string) {
            if (selector.includes('lc-table-container')) return options.noTable ? null : tableWith(options.rows ?? (() => ROWS));
            if (selector.includes('Contains Design Rules')) return options.rulesTicked === null ? null : { checked: options.rulesTicked === true };
            return null;
        },
        querySelectorAll: () => [apply, cancel],
    };
    const document = { getElementById: (id: string) => (id === IMPORT_DIALOG_ID && state.open ? dialog : null) as any };
    const window = { getComputedStyle: () => ({ display: state.open ? 'block' : 'none' }) as any };
    const importChanges = async (uuid?: string) => {
        state.imports.push(uuid);
        if (options.returns instanceof Error) throw options.returns;
        if (options.opens !== false) {
            state.open = true;
            if (options.source?.onOpen) options.source.text = options.source.onOpen(options.source.text ?? '');
        }
        return options.returns ?? true;
    };
    return {
        state,
        run: (extra: Parameters<typeof dryRunImportChanges>[0] = {}) => dryRunImportChanges({
            document, window, importChanges, delay: async () => {}, pollMs: 1,
            readSource: async () => {
                if (options.source?.fails) throw new Error('source unavailable');
                return options.source?.text ?? PCB_SOURCE;
            },
            dialogTimeoutMs: 200, rowsTimeoutMs: 200, closeTimeoutMs: 50, noDialogGraceMs: 5, ...extra,
        }),
    };
}

test('rowsFromFiber walks up the fiber chain to the props holding rows', () => {
    assert.deepEqual(rowsFromFiber(tableWith(() => ROWS)), ROWS);
    assert.equal(rowsFromFiber({}), undefined);
    assert.equal(rowsFromFiber(null), undefined);
    assert.equal(rowsFromFiber(tableWith(() => ROWS), 2), undefined);
});

test('change rows exclude group rows and keep the matching text', () => {
    assert.equal(formatRow(ROWS[1]), ADD_C1);
    assert.deepEqual(changeRows(ROWS), [ADD_C1, VALUE_R1, REMOVE_H1]);
    assert.deepEqual(groupRows(ROWS), ['C1', 'R1', 'H1']);
});

test('a ticked row reads true whether EasyEDA gives a boolean or the tick box class; other states stay raw', () => {
    assert.equal(tickState(TICKED), 'true');
    assert.equal(tickState(true), 'true');
    assert.equal(tickState(false), 'false');
    // No unticked row has been seen live: an unknown state is never reported as ticked.
    assert.equal(tickState('tree-checkbox0'), 'tree-checkbox0');
    assert.equal(tickState(undefined), '');
    assert.equal(decide({ changes: changeRows([{ ...ROWS[1], checked: 'tree-checkbox0' }]), allow: [/\|true$/], rulesTicked: false }).verdict, 'refused');
});

test('decide: allow patterns, expected count and the rules box', () => {
    const changes = changeRows(ROWS);
    assert.deepEqual(decide({ changes, rulesTicked: false }), { verdict: 'would_apply', reasons: [], not_allowed: [] });
    const narrow = decide({ changes, allow: [/\|Add Component\|/, /\|Update Property\|R\d+:Value\|/], rulesTicked: false });
    assert.equal(narrow.verdict, 'refused');
    assert.deepEqual(narrow.not_allowed, [REMOVE_H1]);
    assert.match(decide({ changes, expectCount: 2, rulesTicked: false }).reasons[0], /3 change row\(s\), expected 2/);
    assert.match(decide({ changes, rulesTicked: true }).reasons[0], /Contains Design Rules/);
});

test('allowPatterns compiles strings and names a bad pattern', () => {
    assert.equal(allowPatterns(undefined), undefined);
    assert.ok(allowPatterns(['\\|Add Component\\|'])![0].test(ADD_C1));
    assert.throws(() => allowPatterns(['(']), /allow pattern "\(" is not a valid regular expression/);
    assert.throws(() => allowPatterns('x'), /list of strings/);
});

test('dry run reads the rows, never clicks Apply, and closes the dialog with Cancel', async () => {
    const editor = fakeEditor();
    const result = await editor.run({ schematicUuid: 'sch-1', allow: [/\|Add Component\|/, /\|Update Property\|/, /^H1\|Remove Component\|/], expectCount: 3 });
    assert.equal(result.status, 'dry_run');
    assert.equal(result.count, 3);
    assert.equal(result.verdict, 'would_apply');
    assert.equal(result.rules_ticked, false);
    assert.deepEqual(result.groups, ['C1', 'R1', 'H1']);
    assert.equal(result.dialog_closed, true);
    assert.equal(result.dialog_left_open, undefined);
    assert.deepEqual(editor.state.imports, ['sch-1']);
    assert.equal(editor.state.cancelClicks, 1);
    assert.match(result.notes.join(' '), /No change row was imported/);
    assert.match(result.notes.join(' '), /can change the PCB even though it is cancelled/);
    assert.equal(result.source_changed, undefined);
});

test('a PCB source that EasyEDA changes while the dialog is open is reported, never hidden', async () => {
    // EasyEDA 3.2 fills an empty Unique ID on PCB components when the dialog opens, even if it is cancelled.
    const editor = fakeEditor({ source: { text: PCB_SOURCE, onOpen: text => text.replace('"Unique ID":""', '"Unique ID":"UNIQUEH1"') } });
    const result = await editor.run();
    assert.equal(result.status, 'dry_run');
    assert.equal(result.dialog_closed, true);
    assert.deepEqual(result.source_changed, { missing: {}, unexpected: {}, changed: { COMPONENT: 1 }, total: 1 });
    assert.match(result.notes.join(' '), /PCB source changed during this dry run although no change row was imported: 1 record\(s\) differ \(COMPONENT\)/);

    // A new page header on the second read is not a change.
    const header = await fakeEditor({ source: { text: PCB_SOURCE, onOpen: text => text.replace('"client":"a"', '"client":"b"') } }).run();
    assert.equal(header.source_changed, undefined);
    // A source that is not File Source text is never reported as changed: its header cannot be told apart.
    const unparsed = await fakeEditor({ source: { text: 'not a source', onOpen: () => 'not a source either' } }).run();
    assert.equal(unparsed.source_changed, undefined);
    assert.doesNotMatch(unparsed.notes.join(' '), /source changed/);
    // An unreadable source skips the check; the dry run still works.
    const unreadable = await fakeEditor({ source: { fails: true } }).run();
    assert.equal(unreadable.status, 'dry_run');
    assert.equal(unreadable.source_changed, undefined);
});

test('dry run reports a refusal for rows outside the allow list and a ticked rules box', async () => {
    const result = await fakeEditor({ rulesTicked: true }).run({ allow: [/\|Add Component\|/, /\|Update Property\|/] });
    assert.equal(result.verdict, 'refused');
    assert.equal(result.rules_ticked, true);
    assert.equal(result.reasons!.length, 2);
    assert.deepEqual(result.not_allowed, [REMOVE_H1]);
    assert.equal(result.dialog_closed, true);
});

test('a dialog without a readable rules box is refused, not taken for an unticked one', async () => {
    const editor = fakeEditor({ rulesTicked: null });
    const result = await editor.run({ allow: [/./], expectCount: 3 });
    assert.equal(result.status, 'dry_run');
    assert.equal(result.rules_ticked, null);
    assert.equal(result.verdict, 'refused');
    assert.match(result.reasons!.join(' '), /box was not found/);
    assert.equal(result.dialog_closed, true);
    assert.equal(editor.state.cancelClicks, 1);
    assert.match(decide({ changes: [], rulesTicked: null }).reasons[0], /may be ticked/);
});

test('the Chinese Cancel text closes the dialog too', async () => {
    const editor = fakeEditor({ cancelText: '取消' });
    const result = await editor.run();
    assert.equal(result.dialog_closed, true);
});

test('no dialog is its own status, never zero rows', async () => {
    const quiet = await fakeEditor({ opens: false }).run();
    assert.equal(quiet.status, 'no_dialog');
    assert.equal(quiet.count, undefined);
    assert.equal(quiet.import_returned, true);
    const refused = await fakeEditor({ opens: false, returns: false }).run();
    assert.equal(refused.status, 'no_dialog');
    assert.match(refused.notes[0], /returned false/);
    await assert.rejects(fakeEditor({ returns: new Error('not linked') }).run(), /importChanges failed: not linked/);
});

test('a dialog without a readable table is reported and still closed', async () => {
    const result = await fakeEditor({ noTable: true }).run();
    assert.equal(result.status, 'no_rows');
    assert.equal(result.dialog_closed, true);
});

test('the row count must hold before it is reported', async () => {
    let reads = 0;
    const rows = () => ROWS.slice(0, Math.min(ROWS.length, 1 + reads++));
    const result = await fakeEditor({ rows }).run();
    assert.equal(result.count, 3);
});

test('a dialog that will not close is reported as left open', async () => {
    const result = await fakeEditor({ cancelCloses: false }).run();
    assert.equal(result.status, 'dry_run');
    assert.equal(result.dialog_closed, false);
    assert.equal(result.dialog_left_open, true);
    assert.match(result.notes.at(-1)!, /still open/);
});

test('an already open dialog is refused without importing', async () => {
    const editor = fakeEditor();
    editor.state.open = true;
    await assert.rejects(editor.run(), /already open/);
    assert.deepEqual(editor.state.imports, []);
    assert.equal(editor.state.cancelClicks, 0);
});

test('cancelling the request still closes the dialog it opened', async () => {
    const controller = new AbortController();
    const editor = fakeEditor({ rows: () => { controller.abort(); return ROWS; } });
    await assert.rejects(editor.run({ signal: controller.signal }), /cancelled/);
    assert.equal(editor.state.cancelClicks, 1);
    assert.equal(editor.state.open, false);
});

test('without a reachable editor DOM nothing is opened', async () => {
    let imports = 0;
    await assert.rejects(dryRunImportChanges({ importChanges: async () => { imports++; return true; } }), /cannot reach the editor page/);
    assert.equal(imports, 0);
});

test('the editor DOM is found on globalThis when not injected', async () => {
    const host = globalThis as Record<string, unknown>;
    let opened = false;
    const fakeDialog = { getBoundingClientRect: () => ({ height: opened ? 1 : 0 }) };
    host.document = { getElementById: () => (opened ? fakeDialog : null) };
    host.getComputedStyle = () => ({ display: 'block' });
    try {
        // A dialog without a table: enough to show the default DOM was used to find it.
        Object.assign(fakeDialog, { querySelector: () => null, querySelectorAll: () => [{ innerText: 'Cancel', click() { opened = false; } }] });
        const result = await dryRunImportChanges({
            importChanges: async () => { opened = true; return true; },
            delay: async () => {}, pollMs: 1, dialogTimeoutMs: 200, rowsTimeoutMs: 20, closeTimeoutMs: 50,
        });
        assert.equal(result.status, 'no_rows');
        assert.equal(result.dialog_closed, true);
    } finally {
        delete host.document;
        delete host.getComputedStyle;
    }
});
