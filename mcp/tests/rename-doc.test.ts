import assert from 'node:assert/strict';
import test from 'node:test';
import { renameDoc } from '../src/tools/docs.ts';
import { currentAddressedDocument } from '../src/operations/document-target.ts';

const FAST = { tries: 2, delayMs: 0 };

test('a never-saved page is saved (addressed to that page, not the active tab), renamed again and verified', async () => {
    let pageName = 'Sheet_3';
    let saved = false;
    const calls: Array<{ event: string; addressed?: string }> = [];
    const bridge = {
        async requestEasyEda(event: string, body: Record<string, unknown> = {}) {
            calls.push({ event, addressed: currentAddressedDocument() });
            if (event === 'modify-name') { if (saved) pageName = String(body.name); return { success: true, new_sch_page_name: body.name }; }
            if (event === 'save-document') { saved = true; return { saved: true }; }
            if (event === 'get-current-project-info') return { project_data: [{ uuid: 's1', page: [{ uuid: 'p1', name: pageName }] }] };
            throw new Error(event);
        },
    };
    const renamed = await renameDoc(bridge as never, { name: 'TEST', doc: { uuid: 'p1' } }, FAST) as Record<string, unknown>;
    assert.equal(renamed.verified, true);
    assert.equal(renamed.saved_first, true);
    assert.deepEqual(calls.map(c => [c.event, c.addressed]), [
        ['modify-name', undefined], ['get-current-project-info', undefined], ['get-current-project-info', undefined],
        ['save-document', 'p1'],
        ['modify-name', undefined], ['get-current-project-info', undefined],
    ]);
    const again = await renameDoc(bridge as never, { name: 'TEST2', doc: { uuid: 'p1' } }, FAST) as Record<string, unknown>;
    assert.equal(again.verified, true);
    assert.equal(again.saved_first, undefined);
});

test('a rename that never takes is reported, and boards are passed through untouched', async () => {
    const bridge = {
        async requestEasyEda(event: string) {
            if (event === 'modify-name') return { success: true, new_sch_page_name: 'X' };
            if (event === 'get-current-project-info') return { project_data: [{ uuid: 's1', name: 'S', page: [{ uuid: 'p1', name: 'old' }] }] };
            return { saved: true };
        },
    };
    const result = await renameDoc(bridge as never, { name: 'X', doc: { uuid: 'p1' } }, FAST) as Record<string, unknown>;
    assert.equal(result.verified, false);
    assert.equal(result.refreshed_schematic, true);
    assert.match(String(result.warning), /accepted the rename but the project tree still shows the old name.*rename it in the project tree/);
    assert.equal(result.native_refused, undefined);
    const board = { async requestEasyEda() { return { success: true, new_board_name: 'B' }; } };
    assert.deepEqual(await renameDoc(board as never, { name: 'B', doc: { board_name: 'A' } }), { success: true, new_board_name: 'B' });
});

test('a rename the project tree shows late is verified by polling, without the save fallback', async () => {
    let reads = 0;
    const events: string[] = [];
    const bridge = {
        async requestEasyEda(event: string, body: Record<string, unknown> = {}) {
            events.push(event);
            if (event === 'modify-name') return { success: true, new_sch_page_name: body.name };
            if (event === 'get-current-project-info') return { project_data: [{ uuid: 's1', page: [{ uuid: 'p1', name: ++reads >= 3 ? 'LATE' : 'P1' }] }] };
            throw new Error(event);
        },
    };
    const result = await renameDoc(bridge as never, { name: 'LATE', doc: { uuid: 'p1' } }, { tries: 3, delayMs: 0 }) as Record<string, unknown>;
    assert.equal(result.verified, true);
    assert.equal(result.saved_first, undefined);
    assert.ok(!events.includes('save-document'));
});

test('a page rename stuck after a restart goes through once the parent schematic is renamed to its own name', async () => {
    let unstuck = false;
    let pageName = 'P1';
    const events: Array<[string, unknown]> = [];
    const bridge = {
        async requestEasyEda(event: string, body: Record<string, unknown> = {}) {
            events.push([event, body.uuid]);
            if (event === 'modify-name') {
                if (body.uuid === 's1') { unstuck = true; return { success: true, new_sch_name: body.name }; }
                if (unstuck) pageName = String(body.name);
                return { success: unstuck, new_sch_page_name: body.name };
            }
            if (event === 'save-document') return { saved: true };
            if (event === 'get-current-project-info') return { project_data: [{ schematic: { uuid: 's1', name: 'SCH', page: [{ uuid: 'p1', name: pageName }] } }] };
            throw new Error(event);
        },
    };
    const result = await renameDoc(bridge as never, { name: 'MAIN', doc: { uuid: 'p1' } }, FAST) as Record<string, unknown>;
    assert.equal(result.verified, true);
    assert.equal(result.refreshed_schematic, true);
    assert.equal(result.warning, undefined);
    assert.deepEqual(events.filter(([e]) => e === 'modify-name').map(([, u]) => u), ['p1', 'p1', 's1', 'p1']);
});

test('a page rename EasyEDA keeps refusing is reported as EasyEDA refusing it, with when to retry', async () => {
    const renames: unknown[] = [];
    const bridge = {
        async requestEasyEda(event: string, body: Record<string, unknown> = {}) {
            if (event === 'modify-name') { renames.push(body.uuid); return { success: false, new_sch_page_name: body.name }; }
            if (event === 'save-document') return { saved: true };
            if (event === 'get-current-project-info') return { project_data: [{ schematic: { uuid: 's1', name: 'SCH', page: [{ uuid: 'p1', name: 'P2' }] } }] };
            throw new Error(event);
        },
    };
    const result = await renameDoc(bridge as never, { name: 'POWER', doc: { uuid: 'p1' } }, FAST) as Record<string, unknown>;
    assert.equal(result.success, false);
    assert.equal(result.verified, false);
    assert.equal(result.native_refused, true);
    assert.match(String(result.warning), /EasyEDA refused to rename the page/);
    assert.match(String(result.warning), /just created/);
    assert.match(String(result.warning), /call modify_name again later or rename it in the project tree/);
    assert.match(String(result.warning), /document_uuid/);
    assert.deepEqual(renames, ['p1', 'p1', 's1', 'p1']);
});
