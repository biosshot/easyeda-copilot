import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { parseRollbackRefusal, ROLLBACK_REFUSED_REASON } from '@copilot/shared/rollback';
import * as rollbackGuard from '../src/eda/rollback-guard';
import * as rollbackScopes from '../src/eda/rollback-scopes';
import { CheckpointScopes } from '../src/eda/checkpoint-scopes';
import { withTimeout } from '../src/timeout';
import { withMcpTargetDocument } from '../src/eda/mcp-target-document';
import { executeJsRuns } from '../src/eda/execute-js-runs';

const { designFingerprint, diffSourceRecords, fingerprintSource, foreignChanges, RollbackRefusedError } = rollbackGuard;

// ---- source fixtures -------------------------------------------------------

type Rec = [outer: Record<string, unknown>, inner: Record<string, unknown> | null];
const src = (records: Rec[]) => records
    .map(([outer, inner], i) => `${JSON.stringify(outer)}||${inner ? JSON.stringify(inner) : ''}${i < records.length - 1 ? '|' : ''}`)
    .join('\n');
const component = (id: string, designator: string, x = 0, ticket = 1): Rec[] => [
    [{ type: 'COMPONENT', id, ticket }, { x, y: 0 }],
    [{ type: 'ATTR', id: `${id}-d`, ticket }, { parentId: id, key: 'Designator', value: designator }],
];
const wire = (id: string, x = 0): Rec[] => [
    [{ type: 'WIRE', id, ticket: 1 }, {}],
    [{ type: 'LINE', id: `${id}-l`, ticket: 1 }, { lineGroup: id, startX: x, startY: 0, endX: x + 10, endY: 0 }],
];
const header: Rec = [{ type: 'DOCHEAD', ticket: 1 }, { docType: 'SCH_PAGE', maxId: 10 }];
const page = (overrides: { r1x?: number; r2x?: number; wx?: number; extra?: Rec[]; r1?: string; headerMax?: number; ticket?: number } = {}) => src([
    [header[0], { ...header[1], maxId: overrides.headerMax ?? 10 }],
    ...component('c1', overrides.r1 ?? 'R1', overrides.r1x ?? 0, overrides.ticket ?? 1),
    ...component('c2', 'R2', overrides.r2x ?? 100, overrides.ticket ?? 1),
    ...wire('w1', overrides.wx ?? 0),
    ...(overrides.extra ?? []),
]);

// ---- checkpointer harness (same pattern as checkpointer.test.ts) ----------

const checkpointerRuntime = buildSync({
    entryPoints: [join(__dirname, '../src/eda/checkpointer.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['@copilot/shared/types/eda'],
}).outputFiles[0].text;

async function seed(factory: IDBFactory, row: Record<string, unknown>) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open('checkpoints');
        request.onupgradeneeded = () => request.result.createObjectStore('checkpoints', { keyPath: '_id', autoIncrement: true });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('checkpoints', 'readwrite');
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        transaction.objectStore('checkpoints').add(row);
    });
    db.close();
}

function load(factory = new IDBFactory()) {
    const state = {
        pageId: 'page-1', content: page(), confirmed: true, reads: 0,
                writes: [] as string[], toasts: [] as string[], dialogs: 0,
    };
    const module = { exports: {} as any };
    runInNewContext(checkpointerRuntime, {
        module, exports: module.exports, indexedDB: factory, IDBKeyRange, crypto: webcrypto, require: () => ({}),
        ESYS_ToastMessageType: { WARNING: 1, SUCCESS: 2, ERROR: 3, INFO: 4 },
        eda: {
            dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ uuid: state.pageId, documentType: 1 }) },
            sys_FileManager: {
                getDocumentSource: async () => { state.reads++; return state.content; },
                setDocumentSource: async (content: string) => { state.writes.push(content); state.content = content; return true; },
            },
            sys_Dialog: { showConfirmationMessage: (...args: any[]) => { state.dialogs++; args.at(-1)(state.confirmed); } },
            sys_Message: { showToastMessage: (message: string) => { state.toasts.push(message); } },
        },
    });
    return { checkpointer: module.exports.checkpointer, state, factory };
}

const beautifyScope = () => {
    const scope = rollbackScopes.beautifyRollbackScope(['R1']);
    scope.ids.add('c1');
    return scope;
};

// ---- the three required behaviours ---------------------------------------

test('unchanged page: automatic rollback restores by explicit ID', async () => {
    const f = load();
    const id = await f.checkpointer.save(false, 'Before operation');
    const outcome = await f.checkpointer.rollback(id, beautifyScope());
    assert.deepEqual({ ...outcome }, { rollback: 'restored', checkpointId: id });
    assert.equal(f.state.writes.length, 1);
    assert.equal(f.state.dialogs, 0);
});

test('only the operation\'s own changes: rollback restores the checkpoint', async () => {
    const f = load();
    const baseline = f.state.content;
    const id = await f.checkpointer.save(false);
    // Rewired, moved its own component, added new records, rewrote the header and renumbered tickets.
    f.state.content = page({ wx: 50, r1x: 30, headerMax: 99, ticket: 7, extra: [...component('c9', 'R9'), ...wire('w9')] });
    const outcome = await f.checkpointer.rollback(id, beautifyScope());
    assert.equal(outcome.rollback, 'restored');
    assert.equal(f.state.content, baseline);
});

test('foreign change since the checkpoint: rollback is refused with a structured result and nothing is written', async () => {
    const f = load();
    const id = await f.checkpointer.save(false);
    const changed = page({ wx: 50, r2x: 555 }); // own wire edit plus a hand-moved R2
    f.state.content = changed;
    const outcome = await f.checkpointer.rollback(id, beautifyScope());
    assert.equal(outcome.rollback, 'refused');
    assert.equal(outcome.reason, ROLLBACK_REFUSED_REASON);
    assert.equal(outcome.reason, 'page changed by someone else since checkpoint');
    assert.equal(outcome.checkpointId, id);
    assert.deepEqual([...outcome.sample], ['COMPONENT:c2']);
    assert.equal(f.state.writes.length, 0);
    assert.equal(f.state.content, changed);
    assert.ok(f.state.toasts.some(message => message.startsWith('Automatic rollback refused')));
});

test('explicit user restore by ID still works after a refusal (and stays unguarded)', async () => {
    const f = load();
    const baseline = f.state.content;
    const id = await f.checkpointer.save(false);
    f.state.content = page({ r2x: 555 });
    assert.equal((await f.checkpointer.rollback(id, beautifyScope())).rollback, 'refused');
    assert.equal(await f.checkpointer.restore(id, true), true);
    assert.equal(f.state.content, baseline);
    // UI path with confirmation is unchanged as well.
    f.state.content = page({ r2x: 777 });
    assert.equal(await f.checkpointer.restore(id), true);
    assert.equal(f.state.dialogs, 1);
    assert.equal(f.state.content, baseline);
});

// ---- further guard behaviour ---------------------------------------------

test('a page that drifted before the operation started is refused without reading it', async () => {
    const f = load();
    const id = await f.checkpointer.save(false);
    f.state.content = page({ r2x: 1 });
    assert.equal(await f.checkpointer.matchesCurrentPage(id), false);
    const reads = f.state.reads;
    const outcome = await f.checkpointer.rollback(id, beautifyScope(), { baselineChanged: true });
    assert.equal(outcome.rollback, 'refused');
    assert.equal(outcome.baselineChanged, true);
    assert.equal(f.state.reads, reads);
    assert.equal(f.state.writes.length, 0);
});

test('temporary checkpoints roll back by ID even after newer temporary saves', async () => {
    const f = load();
    const first = f.state.content;
    const a = await f.checkpointer.save(true);
    f.state.content = page({ wx: 5 });
    const b = await f.checkpointer.save(true);
    assert.notEqual(a, b);
    f.state.content = page({ wx: 9, extra: wire('w2') });
    const outcome = await f.checkpointer.rollback(a, { types: ['WIRE', 'LINE'] });
    assert.equal(outcome.rollback, 'restored');
    assert.equal(f.state.content, first);
    // The older one is consumed; the newer one is still addressable.
    assert.equal((await f.checkpointer.read(b)).content, page({ wx: 5 }));
});

test('automatic rollback needs an explicit ID; it never falls back to the last checkpoint', async () => {
    const f = load();
    await f.checkpointer.save(true);
    f.state.content = page({ wx: 3 });
    const outcome = await f.checkpointer.rollback(undefined, { types: ['WIRE'] });
    assert.equal(outcome.rollback, 'failed');
    assert.equal(f.state.writes.length, 0);
});

test('new checkpoints store a fingerprint; legacy ones without it are compared from content', async () => {
    const factory = new IDBFactory();
    await seed(factory, { _id: 'legacy', timestamp: 1, content: page(), pageId: 'page-1' });
    const f = load(factory);
    assert.equal(await f.checkpointer.matchesCurrentPage('legacy'), true);
    f.state.content = page({ wx: 1 });
    assert.equal(await f.checkpointer.matchesCurrentPage('legacy'), false);
    assert.equal((await f.checkpointer.rollback('legacy', { types: ['WIRE', 'LINE'] })).rollback, 'restored');

    const id = await f.checkpointer.save(false);
    const db = await new Promise<IDBDatabase>(resolve => { const r = factory.open('checkpoints'); r.onsuccess = () => resolve(r.result); });
    const row = await new Promise<any>(resolve => { const r = db.transaction('checkpoints').objectStore('checkpoints').get(id); r.onsuccess = () => resolve(r.result); });
    db.close();
    assert.equal(row.fingerprint, designFingerprint(row.content));

    // A record from before the design fingerprint stores a raw-source one; it still matches its own page.
    await seed(factory, { _id: 'raw', timestamp: 2, content: page(), pageId: 'page-1', fingerprint: fingerprintSource(page()) });
    f.state.content = page();
    assert.equal(await f.checkpointer.matchesCurrentPage('raw'), true);
});

test('an unparseable current source fails closed', async () => {
    const f = load();
    const id = await f.checkpointer.save(false);
    f.state.content = 'not a document source';
    const outcome = await f.checkpointer.rollback(id, { types: ['WIRE'] });
    assert.equal(outcome.rollback, 'refused');
    assert.match(outcome.reason, /could not be compared/);
    assert.equal(f.state.writes.length, 0);
});

test('annotation scope owns only the listed primitives and refuses any added record', () => {
    const before = page();
    const scope = rollbackScopes.annotationRollbackScope(['c1']);
    assert.deepEqual(foreignChanges(before, page({ r1: 'R7' }), scope), []);
    assert.deepEqual(foreignChanges(before, page({ r1: 'R7', extra: component('c5', 'R5') }), scope), ['COMPONENT:c5', 'ATTR:c5-d']);
    assert.deepEqual(foreignChanges(before, page({ r2x: 1 }), scope), ['COMPONENT:c2']);
});

test('record diff ignores ticket renumbering and keys header records by position', () => {
    const diff = diffSourceRecords(page(), page({ ticket: 42 }));
    assert.deepEqual([diff.added, diff.removed, diff.modified], [[], [], []]);
    assert.deepEqual(diffSourceRecords(page(), page({ headerMax: 2 })).modified, ['DOCHEAD#0']);
    assert.notEqual(fingerprintSource(page()), fingerprintSource(page({ ticket: 2 })));
    assert.match(fingerprintSource(page()), /^c53:\d+:[0-9a-f]{14}$/);
});

test('ID-less records other than the page header fail closed', () => {
    const before = src([header, [{ type: 'META' }, { v: 1 }], [{ type: 'TRACK' }, { x: 0 }]]);
    assert.deepEqual(foreignChanges(before, src([header, [{ type: 'META' }, { v: 2 }], [{ type: 'TRACK' }, { x: 0 }]]), { types: ['TRACK'] }), []);
    assert.deepEqual(foreignChanges(before, src([header, [{ type: 'META' }, { v: 1 }], [{ type: 'TRACK' }, { x: 9 }]]), {}), ['TRACK#0']);
});

test('a ticket-only difference does not count as baseline drift', async () => {
    const f = load();
    const id = await f.checkpointer.save(false);
    f.state.content = page({ ticket: 5, headerMax: 77 });
    assert.equal(await f.checkpointer.matchesCurrentPage(id), true);
    f.state.content = page({ ticket: 5, extra: component('c7', 'R7') });
    assert.equal(await f.checkpointer.matchesCurrentPage(id), false);
});

test('a removed wire listed by id owns its LINE and ATTR records; unlisted, all three are foreign', () => {
    const dot: Rec[] = [...wire('d1', 200), [{ type: 'ATTR', id: 'd1-n', ticket: 1 }, { parentId: 'd1', key: 'NET', value: 'GND' }]];
    const before = page({ extra: dot });
    assert.deepEqual(foreignChanges(before, page(), { ownsNewRecords: true, ids: ['d1'] }), []);
    assert.deepEqual(foreignChanges(before, page(), { ownsNewRecords: true, ids: [] }).sort(), ['ATTR:d1-n', 'LINE:d1-l', 'WIRE:d1']);
});

test('removing a foreign component is refused; removing an owned one is not', () => {
    const before = page();
    const withoutR2 = src([header, ...component('c1', 'R1'), ...wire('w1')]);
    assert.deepEqual(foreignChanges(before, withoutR2, beautifyScope()), ['COMPONENT:c2', 'ATTR:c2-d']);
    const withoutR1 = src([header, ...component('c2', 'R2', 100), ...wire('w1')]);
    assert.deepEqual(foreignChanges(before, withoutR1, beautifyScope()), []);
    assert.deepEqual(foreignChanges(before, withoutR2, { ownsRemovedRecords: true }), []);
});

test('the structured refusal survives the string-only wire and later suffixes', () => {
    const error = new RollbackRefusedError('Beautify failed', {
        rollback: 'refused', reason: ROLLBACK_REFUSED_REASON, checkpointId: 'inner', foreignChanges: 1, sample: ['COMPONENT:c"2}'],
    });
    const outer = error.retarget('outer');
    const wire = new Error(outer.message).message + ' (operation_id: op_1)';
    assert.deepEqual(parseRollbackRefusal(wire), {
        rollback: 'refused', reason: ROLLBACK_REFUSED_REASON, checkpointId: 'outer', innerCheckpointId: 'inner', foreignChanges: 1, sample: ['COMPONENT:c"2}'],
    });
    assert.equal(parseRollbackRefusal('plain failure'), undefined);
    assert.ok(rollbackGuard.isRollbackRefused(outer));
    assert.equal(outer.message.split('ROLLBACK_REFUSED').length, 2, 'retargeting does not repeat the refusal text');
});

// ---- beautify handler: nested rollback ------------------------------------

const srcDir = join(__dirname, '../src');
const clientRuntime = buildSync({
    stdin: {
        contents: readFileSync(join(srcDir, 'mcp-client.ts'), 'utf8')
            + '\nexport const testQueue = { state, enqueue: enqueueMcpCommand };',
        loader: 'ts', resolveDir: srcDir,
    },
    bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['./eda/*', '@copilot/shared/types/eda', 'p-queue'],
}).outputFiles[0].text;

function beautifyFixture(assemble: () => Promise<void>, matches = true) {
    const replies: any[] = [];
    const calls = { rollback: [] as any[], restore: 0, deletedWires: 0 };
    const checkpointer = {
        save: async () => 'unused',
        read: async (id: string) => ({ _id: id, pageId: 'page-1', content: 'x', timestamp: 1 }),
        matchesCurrentPage: async () => matches,
        restore: async () => { calls.restore++; return true; },
        rollback: async (id: string, scope: any, options: any) => {
            calls.rollback.push({ id, ids: [...scope.ids], designators: scope.designators, baselineChanged: options?.baselineChanged });
            return { ...rollbackGuard.refusal(id, ['COMPONENT:x']) };
        },
    };
    let wires = ['w1'];
    const module = { exports: {} as any };
    runInNewContext(clientRuntime, {
        module, exports: module.exports, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
        ESCH_PrimitiveComponentType: {}, ESYS_LogType: {},
        eda: {
            sys_Log: { add() {} },
            sys_Message: { showToastMessage() {} },
            sys_WebSocket: { send(_id: string, value: string) { replies.push(JSON.parse(JSON.parse(value).body)); } },
            dmt_Schematic: { getCurrentSchematicPageInfo: async () => ({ uuid: 'page-1' }) },
            sch_PrimitiveComponent: { getAll: async () => [], delete: async () => true },
            sch_PrimitiveWire: {
                getAllPrimitiveId: async () => wires,
                delete: async () => { calls.deletedWires++; wires = []; return true; },
            },
        },
        require(id: string) {
            if (id === './eda/checkpoint-scopes') return { CheckpointScopes };
            if (id === './eda/checkpointer') return { checkpointer };
            if (id === './eda/rollback-guard') return rollbackGuard;
            if (id === './eda/rollback-scopes') return rollbackScopes;
            if (id === './eda/assemble') return { assembleCircuit: assemble, deleteCopilotBlockBoxes: async () => ['box-1'] };
            if (id === './eda/utils') return { withTimeout, rmPartFromDesignator: (value: string) => value };
            if (id === './eda/mcp-document-context') return { assertMcpDocumentContext: async () => {} };
            if (id === './eda/mcp-target-document') return { withMcpTargetDocument };
            if (id === './eda/execute-js-runs') return { executeJsRuns };
            return {};
        },
    });
    const { state, enqueue } = module.exports.testQueue;
    state.isRegistered = true;
    const run = () => enqueue({
        event: 'beautify-current-page',
        body: JSON.stringify({ id: 'b1', circuit: {}, checkpointId: 'outer', expectedDesignators: ['R1'], __easyedaCopilotDeadlineAt: Date.now() + 5000 }),
    }, state.connectionEpoch);
    return { replies, calls, run };
}

test('beautify: a refused nested assembly rollback is reported against the outer checkpoint and never restored over', async () => {
    const f = beautifyFixture(async () => {
        throw new RollbackRefusedError('Assembly failed', rollbackGuard.refusal('inner-temp', ['COMPONENT:c2']));
    });
    await f.run();
    assert.equal(f.replies.length, 1);
    assert.equal(f.replies[0].ok, false);
    const refusal = parseRollbackRefusal(f.replies[0].error);
    assert.equal(refusal?.checkpointId, 'outer');
    assert.equal(refusal?.innerCheckpointId, 'inner-temp');
    assert.equal(f.calls.rollback.length, 0);
    assert.equal(f.calls.restore, 0);
});

test('beautify: a plain failure attempts a guarded rollback by the outer ID with its own deletions in scope', async () => {
    const f = beautifyFixture(async () => { throw new Error('Assembly failed'); }, false);
    await f.run();
    assert.equal(f.calls.restore, 0);
    assert.deepEqual(f.calls.rollback, [{ id: 'outer', ids: ['box-1'], designators: ['R1'], baselineChanged: true }]);
    assert.equal(parseRollbackRefusal(f.replies[0].error)?.checkpointId, 'outer');
    // The test realm differs from the bundle's, so only the message body is compared.
    assert.match(f.replies[0].error, /Assembly failed; automatic rollback refused/);
});

test('the documented PCB source format is compared by the restore read-back', () => {
    const documented = [
        '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-uuid","client":"client-id","editVersion":"3.2.149.88089769"}|',
        '{"type":"LINE","id":"track-id","ticket":199}||{"netName":"NET_A","layerId":1,"startX":-249.2165,"startY":174.248,"endX":-249.2165,"endY":208.6969,"width":9.8425,"locked":false}',
    ].join('\n');
    assert.equal(rollbackGuard.restoreMismatch(documented, documented.replace('"ticket":199', '"ticket":200')), undefined, 'ticket renumbering is no mismatch');
});

test('restore mismatch ignores key order, layer display colours and default rule entries', () => {
    const head = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-uuid"}|';
    const layer = (colour: string) => `{"type":"LAYER","ticket":20,"id":"[\\"LAYER\\",19]"}||{"layerId":19,"layerName":"Inner5","use":false,"activeColor":"#00ffff","inactiveColor":"${colour}","inactiveTransparency":1}|`;
    const rules = (extra: string) => `{"type":"RULE_SELECTOR","ticket":93,"id":"[\\"RULE_SELECTOR\\",[\\"NET\\",\\"\\"]]"}||{"ruleOrder":4,"ruleKeyValue":{${extra}},"copperValue":{}}|`;
    const part = (attrs: string) => `{"type":"COMPONENT","ticket":144,"id":"c1"}||{"layerId":1,"x":800,"y":0,"attrs":{${attrs}}}|`;
    const before = [head, layer('#a.492f'), rules(''), part('"Reuse Block":"","Group ID":""')].join('\n');
    const after = [head, layer('#0a492f'), rules('"NET_LENGTH_TOLERANCE":["default",null]'), part('"Group ID":"","Reuse Block":""')].join('\n');
    assert.equal(rollbackGuard.restoreMismatch(before, after), undefined);
    assert.deepEqual(rollbackGuard.diffSourceRecords(before, after).modified.includes('COMPONENT:c1'), false, 'key order is no change');
    const moved = after.replace('"x":800', '"x":900');
    const renamed = after.replace('"Inner5"', '"Inner6"');
    const ruled = after.replace('["default",null]', '["rule_b",null]');
    assert.deepEqual(rollbackGuard.restoreMismatch(before, moved)!.sample, ['COMPONENT:c1']);
    assert.ok(rollbackGuard.restoreMismatch(before, renamed)!.sample[0].startsWith('LAYER:'));
    assert.ok(rollbackGuard.restoreMismatch(before, ruled)!.sample[0].startsWith('RULE_SELECTOR:'));
    assert.equal(rollbackGuard.restoreMismatch(before, ruled)!.region_rule_fields, undefined, 'a net rule selector is no region rule');
});

test('a region rule lost from its RULE_SELECTOR record (EasyEDA Pro 3.2) is named as a region rule field', () => {
    const head = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-uuid"}|';
    const region = '{"type":"REGION","ticket":7,"id":"r9"}||{"layer":1,"path":[[0,0,"L",10,0,10,10]]}|';
    const selector = (ruleKeyValue: unknown) => `{"type":"RULE_SELECTOR","ticket":8,"id":"[\\"RULE_SELECTOR\\",[\\"REGION\\",\\"r9\\"]]"}||${JSON.stringify({ ruleOrder: 2, ruleKeyValue })}`;
    const key = 'RULE_SELECTOR:["RULE_SELECTOR",["REGION","r9"]]';
    const before = [head, region, selector({ SAFE: 'copperThickness2oz' })].join('\n');
    const after = [head, region, selector({})].join('\n');
    const compared = rollbackGuard.compareRestored(before, after);
    assert.deepEqual(compared.mismatch!.sample, [key]);
    assert.deepEqual(compared.regionRuleFields, [{ record: key, field: 'ruleKeyValue' }]);
    assert.equal(rollbackGuard.regionRuleAssignments(before), 1);
    assert.equal(rollbackGuard.regionRuleAssignments(after), 0, 'an empty ruleKeyValue assigns nothing');
});

test('restore mismatch ignores a schematic ATTR zIndex rewritten on load, but not its value', () => {
    const head = '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"page-1"}|';
    const attr = (zIndex: unknown) => `{"type":"ATTR","id":"e7","ticket":3}||{"parentId":"e5","key":"Relevance","value":"","valueVisible":false,"zIndex":${JSON.stringify(zIndex)}}`;
    assert.equal(rollbackGuard.restoreMismatch([head, attr(null)].join('\n'), [head, attr(-2)].join('\n')), undefined);
    assert.equal(rollbackGuard.restoreMismatch([head, attr(null)].join('\n'), [head, attr(0)].join('\n')), undefined);
    const valued = (value: string) => `{"type":"ATTR","id":"e7","ticket":3}||{"parentId":"e5","key":"NET","value":"${value}","zIndex":null}`;
    assert.deepEqual(rollbackGuard.restoreMismatch([head, valued('A')].join('\n'), [head, valued('B')].join('\n'))!.sample, ['ATTR:e7']);
});

test('restore mismatch lists are bounded', () => {
    const region = (id: string, value: string) => `{"type":"REGION","id":"${id}","ticket":1}||{"ruleKeyValue":"${value}","ruleName":"${value}"}|`;
    const head = '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-uuid"}|';
    const ids = Array.from({ length: 30 }, (_, index) => `a${index.toString(16).padStart(3, '0')}`);
    const before = [head, ...ids.map(id => region(id, 'RULE_A'))].join('\n');
    const after = [head, ...ids.map(id => region(id, ''))].join('\n');
    const mismatch = rollbackGuard.restoreMismatch(before, after)!;
    assert.equal(mismatch.differing, 30);
    assert.equal(mismatch.sample.length, 10);
    assert.equal(mismatch.region_rule_fields!.length, 10);
    assert.equal(mismatch.region_rule_fields_omitted, 50);
});

test('a restored rollback keeps the original error unless the read-back still differs', () => {
    const original = new Error('op 2 failed');
    assert.equal(rollbackGuard.rollbackError(original, { rollback: 'restored', checkpointId: 'cp-1' }), original);
    const unverified = rollbackGuard.rollbackError(original, {
        rollback: 'restored', checkpointId: 'cp-1',
        restore_check_error: 'the read-back still differs from the checkpoint in 1 record(s)',
    });
    assert.notEqual(unverified, original);
    assert.equal(unverified.message,
        'op 2 failed; rolled back to checkpoint cp-1; restore_check_error: the read-back still differs from the checkpoint in 1 record(s)');
    assert.equal((unverified as Error & { cause?: unknown }).cause, original);
    const mismatch = rollbackGuard.rollbackError('boom', {
        rollback: 'restored', checkpointId: 'cp-2', restore_mismatch: { differing: 1, sample: ['WIRE:w1'] },
    });
    assert.match(mismatch.message, /^boom; rolled back to checkpoint cp-2; restore_mismatch: 1 record\(s\) differ .*WIRE:w1/);
    const warned = rollbackGuard.rollbackError(original, { rollback: 'restored', checkpointId: 'cp-3', region_rules_warning: 'check them after the next save' });
    assert.equal(warned.message, 'op 2 failed; rolled back to checkpoint cp-3; region_rules_warning: check them after the next save');
});
