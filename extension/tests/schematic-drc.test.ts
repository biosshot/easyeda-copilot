import assert from 'node:assert/strict';
import test from 'node:test';
import { checkSchematicDrc, summarizeSchematicDrc } from '../src/eda/schematic-drc';

const globals = globalThis as Record<string, unknown>;
globals.EDMT_EditorDocumentType = { SCHEMATIC_PAGE: 1, PCB: 3 };
const onPage = { uuid: 'page-1', documentType: 1 };

test('native { type, count } rows become exact counts and a status', () => {
    assert.deepEqual(summarizeSchematicDrc([{ type: 'fatalError', count: 3 }, { type: 'warn', count: 7 }]).status, 'errors');
    const warned = summarizeSchematicDrc([{ type: 'warn', count: 2 }]);
    assert.equal(warned.status, 'warnings');
    assert.deepEqual(warned.counts, { warn: 2 });
    assert.equal('details' in warned, false);
    assert.match(warned.note, /no messages or positions/);
    assert.match(warned.note, /does not prove every flag or port is connected/);
    // EasyEDA omits types with no finding: an empty list is a pass. Info alone does not fail it.
    assert.equal(summarizeSchematicDrc([]).status, 'pass');
    assert.equal(summarizeSchematicDrc([{ type: 'info', count: 4 }, { type: 'warn', count: 0 }]).status, 'pass');
    assert.equal(summarizeSchematicDrc([{ type: 'error', count: 1 }]).status, 'errors');
});

test('a result with rows that are not counts is never a pass', () => {
    // Per-finding rows that name their type count one each and stay in details.
    const findings = summarizeSchematicDrc([{ type: 'fatalError', message: 'pins overlap' }, { type: 'fatalError', message: 'pins overlap' }]);
    assert.equal(findings.status, 'errors');
    assert.deepEqual(findings.counts, { fatalError: 2 });
    assert.equal(findings.other_rows, 2);
    // A count given as a numeric string is a count.
    assert.deepEqual(summarizeSchematicDrc([{ type: 'fatalError', count: '69' }, { type: 'warn', count: '35' }]).counts, { fatalError: 69, warn: 35 });
    assert.equal(summarizeSchematicDrc([{ type: 'warn', count: '0' }]).status, 'pass');
    // Rows with no usable type or count (nested categories, an unreadable count) make the status unknown, not pass.
    const nested = summarizeSchematicDrc([{ name: 'Connection', list: [{ errorType: 'overlap' }] }, { type: 'warn', count: 'many' }]);
    assert.equal(nested.status, 'unknown');
    assert.equal(nested.unread_rows, 2);
    assert.deepEqual(nested.counts, {});
    assert.equal(nested.details!.length, 2);
    assert.equal(summarizeSchematicDrc([{ type: 'warn', count: 1 }, { message: 'unknown row' }]).status, 'unknown');
    // A failing count still reads as errors next to an unread row.
    assert.equal(summarizeSchematicDrc([{ type: 'error', count: 1 }, { message: 'unknown row' }]).status, 'errors');
    assert.equal('unread_rows' in summarizeSchematicDrc([{ type: 'warn', count: 1 }]), false);
});

test('other rows are kept as plain JSON under the limit; a non-list result is an error', () => {
    const rows = [{ type: 'warn', count: 1 }, ...[1, 2, 3].map(n => ({ message: `row ${n}`, at: () => n }))];
    const summary = summarizeSchematicDrc(rows, 2);
    assert.deepEqual(summary.counts, { warn: 1 });
    assert.deepEqual(summary.details, [{ message: 'row 1' }, { message: 'row 2' }]);
    assert.equal(summary.other_rows, 3);
    assert.equal(summary.truncated, true);
    assert.throws(() => summarizeSchematicDrc(true), /returned boolean, not its list of results/);
    assert.throws(() => summarizeSchematicDrc(undefined), /returned undefined/);
});

test('the command runs the strict check without the DRC panel, asking for the result list', async () => {
    const calls: unknown[][] = [];
    const page = { dmt_SelectControl: { getCurrentDocumentInfo: async () => onPage } };
    globals.eda = { ...page, sch_Drc: { check: async (...args: unknown[]) => { calls.push(args); return [{ type: 'warn', count: 1 }]; } } };
    assert.equal((await checkSchematicDrc({ limit: 5 })).status, 'warnings');
    assert.deepEqual(calls, [[true, false, true]]);
    const controller = new AbortController();
    globals.eda = { ...page, sch_Drc: { check: () => new Promise(() => undefined) } };
    const pending = checkSchematicDrc({}, controller.signal);
    controller.abort(new Error('cancelled'));
    await assert.rejects(pending, /cancelled/);
});

test('from a linked PCB tab the check runs on the schematic page and the PCB tab is restored', async () => {
    const docs: Record<string, { uuid: string; documentType: number }> = { 'pcb-1': { uuid: 'pcb-1', documentType: 3 }, 'page-1': onPage };
    const run = async (fails: boolean) => {
        let active = docs['pcb-1'];
        const log: string[] = [];
        globals.eda = {
            dmt_SelectControl: { getCurrentDocumentInfo: async () => active },
            dmt_Board: { getCurrentBoardInfo: async () => ({ schematic: { page: [{ uuid: 'page-1' }] } }) },
            dmt_EditorControl: { openDocument: async (uuid: string) => { log.push(`open ${uuid}`); active = docs[uuid]; return true; } },
            sch_Drc: { check: async () => {
                log.push(`check on ${active.uuid}`);
                if (fails) throw new Error('check failed');
                return [{ type: 'fatalError', count: 1 }];
            } },
        };
        return { log, active: () => active.uuid };
    };
    const ok = await run(false);
    assert.equal((await checkSchematicDrc({}, undefined, { settleMs: 0 })).status, 'errors');
    assert.deepEqual(ok.log, ['open page-1', 'check on page-1', 'open pcb-1']);
    const failing = await run(true);
    await assert.rejects(checkSchematicDrc({}, undefined, { settleMs: 0 }), /check failed/);
    assert.equal(failing.active(), 'pcb-1');
    // A cancelled check leaves the editor where it is: the queue may already run the next command.
    const hung = await run(false);
    (globals.eda as { sch_Drc: unknown }).sch_Drc = { check: () => new Promise(() => undefined) };
    const logged: string[] = [];
    (globals.eda as Record<string, unknown>).sys_Log = { add: (line: string) => logged.push(line) };
    const controller = new AbortController();
    const pending = checkSchematicDrc({}, controller.signal, { settleMs: 0 });
    await new Promise(resolve => setTimeout(resolve, 5));
    controller.abort(new Error('cancelled'));
    await assert.rejects(pending, /cancelled/);
    assert.deepEqual(hung.log, ['open page-1']);
    assert.equal(hung.active(), 'page-1');
    assert.match(logged.join('\n'), /command stopped; editor left on the schematic/);
    // A PCB with no linked schematic says so.
    globals.eda = { dmt_SelectControl: { getCurrentDocumentInfo: async () => docs['pcb-1'] }, dmt_Board: { getCurrentBoardInfo: async () => ({}) } };
    await assert.rejects(checkSchematicDrc({}), /PCB linked to a schematic, to run the schematic DRC/);
});
