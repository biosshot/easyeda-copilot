import assert from 'node:assert/strict';
import test from 'node:test';
import { webcrypto } from 'node:crypto';
import { buildSync } from 'esbuild';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { IDBFactory, IDBKeyRange, IDBObjectStore, IDBIndex } from 'fake-indexeddb';

const bundle = buildSync({
    entryPoints: [join(__dirname, '../src/eda/checkpointer.ts')],
    bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['@copilot/shared/types/eda'],
    metafile: true,
});
const runtime = bundle.outputFiles[0].text;

type Saved = { _id: string; timestamp: number; content: string; pageId?: string; name?: string };

async function open(factory: IDBFactory) {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open('checkpoints');
        request.onupgradeneeded = () => request.result.createObjectStore('checkpoints', { keyPath: '_id', autoIncrement: true });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function seed(factory: IDBFactory, rows: Saved[], overwrite = false) {
    const db = await open(factory);
    try {
        await new Promise<void>((resolve, reject) => {
            const transaction = db.transaction('checkpoints', 'readwrite');
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
            const store = transaction.objectStore('checkpoints');
            for (const row of rows) {
                if (overwrite) store.put(row);
                else store.add(row);
            }
        });
    } finally { db.close(); }
}

async function records(factory: IDBFactory) {
    const db = await open(factory);
    try {
        return await new Promise<Saved[]>((resolve, reject) => {
            const transaction = db.transaction('checkpoints');
            const request = transaction.objectStore('checkpoints').getAll();
            transaction.oncomplete = () => resolve(request.result as Saved[]);
            transaction.onabort = () => reject(transaction.error);
        });
    } finally { db.close(); }
}

async function load(rows: Saved[] = [], factory = new IDBFactory(), shadowIndexedDB = false) {
    if (rows.length) await seed(factory, rows);
    const state = {
        pageId: 'page-1', content: 'current source', documentInfoError: false,
        restoreResult: true, restoreError: false, confirmed: true,
        onConfirm: undefined as (() => void | Promise<void>) | undefined,
        onCapture: undefined as (() => void | Promise<void>) | undefined,
        onDocumentInfo: undefined as (() => void) | undefined,
        onRestore: undefined as (() => void) | undefined,
        /** What the editor holds after an accepted write; defaults to the written text. */
        applyWrite: undefined as ((content: string, attempt: number) => string) | undefined,
        readbackUnavailable: false,
        writes: [] as string[], toasts: [] as string[],
        /** What pcb_Drc.getRegionRules returns; a function is called (it may throw). */
        regionRules: undefined as unknown,
        overwriteResult: true as boolean | (() => boolean),
        onOverwrite: undefined as ((rules: unknown) => void) | undefined,
        overwrites: [] as unknown[],
    };
    const module = { exports: {} as any };
    runInNewContext(runtime, {
        module, exports: module.exports, indexedDB: factory, IDBKeyRange, crypto: webcrypto, setTimeout, clearTimeout, AbortController,
        ...(shadowIndexedDB ? { indexedDB: undefined, globalThis: { indexedDB: factory, IDBKeyRange } } : {}),
        require: () => ({}),
        ESYS_ToastMessageType: { WARNING: 1, SUCCESS: 2, ERROR: 3, INFO: 4 },
        eda: {
            dmt_SelectControl: { getCurrentDocumentInfo: async () => {
                state.onDocumentInfo?.();
                if (state.documentInfoError) throw new Error('document metadata unavailable');
                return { uuid: state.pageId, documentType: 3 };
            } },
            sys_FileManager: {
                getDocumentSource: async () => {
                    await state.onCapture?.();
                    return state.readbackUnavailable ? undefined : state.content;
                },
                setDocumentSource: async (content: string) => {
                    state.onRestore?.();
                    state.writes.push(content);
                    if (state.restoreError) throw new Error('restore failed');
                    if (state.restoreResult) state.content = state.applyWrite?.(content, state.writes.length) ?? content;
                    return state.restoreResult;
                },
            },
            pcb_Drc: {
                getRegionRules: async () => typeof state.regionRules === 'function' ? state.regionRules() : state.regionRules,
                overwriteRegionRules: async (rules: unknown) => {
                    state.overwrites.push(JSON.parse(JSON.stringify(rules)));
                    state.onOverwrite?.(rules);
                    return typeof state.overwriteResult === 'function' ? state.overwriteResult() : state.overwriteResult;
                },
            },
            sys_Dialog: { showConfirmationMessage: (...args: any[]) => {
                Promise.resolve(state.onConfirm?.()).then(() => args.at(-1)(state.confirmed));
            } },
            sys_Message: { showToastMessage: (message: string) => { state.toasts.push(message); } },
        },
    });
    return { checkpointer: module.exports.checkpointer, state, factory, records: () => records(factory) };
}

test('old checkpoints get English display names without rewriting records and still restore', async () => {
    const rows: Saved[] = [{ _id: 'old', timestamp: 1700000000000, content: 'old source', pageId: 'page-1' }];
    const f = await load(rows);
    const [entry] = await f.checkpointer.list();
    assert.equal(entry.name, 'Unnamed — 2023-11-14T22:13:20.000Z');
    assert.deepEqual(await f.records(), rows);
    assert.equal(await f.checkpointer.restore('old', true), true);
    assert.equal(f.state.content, 'old source');
});

test('names survive reload and duplicate names restore distinct snapshots by ID', async () => {
    const first = await load();
    const name = 'Schematic verified, before property changes';
    first.state.content = 'first source';
    const firstId = await first.checkpointer.save(false, `  ${name}  `);
    first.state.content = 'second source';
    const secondId = await first.checkpointer.save(false, name);
    assert.notEqual(firstId, secondId);
    const reloaded = await load([], first.factory);
    assert.equal((await reloaded.checkpointer.read(firstId)).name, name);
    assert.equal((await reloaded.checkpointer.list()).filter((row: Saved) => row.name === name).length, 2);
    assert.equal(await reloaded.checkpointer.restore(firstId, true), true);
    assert.equal(reloaded.state.content, 'first source');
    assert.equal(await reloaded.checkpointer.restore(secondId, true), true);
    assert.equal(reloaded.state.content, 'second source');
    reloaded.state.pageId = 'another-page';
    assert.equal(await reloaded.checkpointer.restore(firstId, true), false);
    assert.equal(reloaded.state.content, 'second source');
});

test('legacy save calls and blank names work; invalid names do not save', async () => {
    const f = await load();
    assert.ok(await f.checkpointer.save(false));
    assert.ok(await f.checkpointer.save(false, '   '));
    assert.equal((await f.records()).length, 2);
    assert.ok((await f.records()).every(row => !Object.hasOwn(row, 'name')));
    for (const name of ['x'.repeat(201), 42, null]) assert.equal(await f.checkpointer.save(false, name), null);
    assert.equal((await f.records()).length, 2);
    assert.ok(await f.checkpointer.save(true, 'Temporary checkpoint'));
    assert.equal((await f.records()).length, 2);
    assert.equal(await f.checkpointer.restore(undefined, true), true);
    assert.equal(f.checkpointer.hasCheckpoint(), false);
});

test('a checkpoint is not saved without a stable document UUID or source', async () => {
    const f = await load();
    f.state.documentInfoError = true;
    assert.equal(await f.checkpointer.save(false, 'unsafe'), null);
    f.state.documentInfoError = false;
    f.state.pageId = '';
    assert.equal(await f.checkpointer.save(false), null);
    f.state.pageId = 'page-1';
    f.state.content = '';
    assert.equal(await f.checkpointer.save(false), null);
    f.state.content = 'source';
    f.state.onCapture = () => { f.state.pageId = 'page-2'; };
    assert.equal(await f.checkpointer.save(false), null);
    assert.equal((await f.records()).length, 0);
    assert.equal(f.checkpointer.hasCheckpoint(), false);
});

test('legacy checkpoints without a document UUID cannot be restored', async () => {
    const f = await load([{ _id: 'legacy', timestamp: 1, content: 'other source' }]);
    assert.equal(await f.checkpointer.restore('legacy', true), false);
    assert.equal(f.state.content, 'current source');
    assert.equal((await f.checkpointer.list())[0].isCurrentPage, false);
});

test('active scope baselines survive history pruning, expired pins do not', async () => {
    const f = await load(Array.from({ length: 512 }, (_, i) => ({ _id: `cp-${i}`, timestamp: i, content: 'source', pageId: 'page-1' })));
    f.checkpointer.pin('cp-0', Date.now() + 60000);
    f.checkpointer.pin('cp-1', Date.now() - 1);
    assert.ok(await f.checkpointer.save(false));
    const rows = await f.records();
    assert.equal(rows.length, 101);
    assert.ok(rows.some(r => r._id === 'cp-0'));
    assert.ok(!rows.some(r => r._id === 'cp-1'));
    f.checkpointer.unpin('cp-0');
    await seed(f.factory, Array.from({ length: 512 - rows.length }, (_, i) => ({ _id: `new-${i}`, timestamp: Date.now(), content: 'source' })));
    assert.ok(await f.checkpointer.save(false));
    assert.equal((await f.records()).length, 100);
    assert.ok(!(await f.records()).some(r => r._id === 'cp-0'));
});

test('40 MB history: ordinary saves never scan history; paged lists load only selected records', async t => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ _id: `large-${i}`, timestamp: i, content: String(i) + 'x'.repeat(2 * 1024 * 1024), pageId: 'page-1' }));
    const f = await load(rows);
    t.mock.method(IDBObjectStore.prototype, 'getAll', () => { throw new Error('Bulk history read forbidden'); });
    const cursor = t.mock.method(IDBObjectStore.prototype, 'openCursor');
    const count = t.mock.method(IDBObjectStore.prototype, 'count');
    const get = t.mock.method(IDBObjectStore.prototype, 'get');
    const add = t.mock.method(IDBObjectStore.prototype, 'add');
    const id = await f.checkpointer.save(false, 'Small new checkpoint');
    assert.ok(id);
    assert.equal(count.mock.callCount(), 1);
    assert.equal(cursor.mock.callCount(), 0);
    assert.equal(add.mock.callCount(), 1);
    for (let i = 0; i < 3; i++) {
        const list = await f.checkpointer.list();
        assert.equal(list.length, 16);
        assert.equal(list[0]._id, id);
        assert.ok(list.every((row: object) => !Object.hasOwn(row, 'content')));
    }
    assert.equal(cursor.mock.callCount(), 0);
    assert.equal(get.mock.callCount(), 48);
    assert.equal((await f.checkpointer.read('large-3')).content, rows[3].content);
    assert.equal(get.mock.callCount(), 49);
});

test('public list forwards pagination and keeps display names and page flags', async () => {
    const f = await load(Array.from({ length: 30 }, (_, i) => ({
        _id: `cp-${29 - i}`, timestamp: i + 1, content: 'source',
        ...(i % 2 ? { pageId: 'page-1', name: `named-${i}` } : {}),
    })));
    const page = await f.checkpointer.list({ limit: 3, offset: 10 });
    assert.deepEqual(Array.from(page, (row: Saved) => row.timestamp), [20, 19, 18]);
    assert.equal(page[0].name, 'named-19');
    assert.equal(page[0].isCurrentPage, true);
    assert.match(page[1].name, /^Unnamed/);
    assert.equal(page[1].isCurrentPage, false);
    assert.equal((await f.checkpointer.list({ offset: 30 })).length, 0);
    await assert.rejects(f.checkpointer.list({ offset: -1 }), /offset/);
});

test('an insert error does not report success or replace the last temporary checkpoint', async t => {
    const rows = [{ _id: 'existing', timestamp: 1, content: 'source', pageId: 'page-1' }];
    const f = await load(rows);
    assert.ok(await f.checkpointer.save(true));
    const originalAdd = IDBObjectStore.prototype.add;
    t.mock.method(IDBObjectStore.prototype, 'add', function (this: IDBObjectStore) {
        // Produce a real asynchronous request error.
        return originalAdd.call(this, rows[0]);
    });
    assert.equal(await f.checkpointer.save(false), null);
    assert.deepEqual(await f.records(), rows);
    assert.ok(!f.state.toasts.includes('Create checkpoint'));
    assert.equal(f.checkpointer.hasCheckpoint(), true);
});

test('concurrent saves below the pruning threshold retain both new records', async () => {
    const f = await load();
    const ids = await Promise.all([f.checkpointer.save(false, 'A'), f.checkpointer.save(false, 'B')]);
    assert.ok(ids.every(Boolean));
    assert.notEqual(ids[0], ids[1]);
    const rows = await f.records();
    assert.equal(rows.length, 2);
    assert.ok(ids.every(id => rows.some(row => row._id === id)));
});

test('restore refuses a document switch during confirmation and keeps the temporary checkpoint', async () => {
    const f = await load();
    await f.checkpointer.save(true);
    f.state.onConfirm = () => { f.state.pageId = 'other'; };
    assert.equal(await f.checkpointer.restore(), false);
    assert.equal(f.state.writes.length, 0);
    assert.equal(f.checkpointer.hasCheckpoint(), true);
});

test('failed restores and declined confirmations keep the last checkpoint for retry', async () => {
    const f = await load();
    await f.checkpointer.save(true);
    f.state.confirmed = false;
    assert.equal(await f.checkpointer.restore(), false);
    assert.equal(f.state.writes.length, 0);
    f.state.confirmed = true;
    f.state.restoreResult = false;
    assert.equal(await f.checkpointer.restore(), false);
    assert.equal(f.checkpointer.hasCheckpoint(), true);
    f.state.restoreError = true;
    assert.equal(await f.checkpointer.restore(), false);
    assert.equal(f.checkpointer.hasCheckpoint(), true);
    f.state.restoreError = false;
    f.state.restoreResult = true;
    assert.equal(await f.checkpointer.restore(), true);
    assert.equal(f.checkpointer.hasCheckpoint(), false);
});

test('cancellation before restore, during confirmation or the final UUID lookup prevents edits', async () => {
    for (const when of ['before', 'dialog', 'uuid']) {
        const f = await load();
        await f.checkpointer.save(true);
        const controller = new AbortController();
        if (when === 'before') controller.abort();
        if (when === 'dialog') f.state.onConfirm = () => controller.abort();
        if (when === 'uuid') {
            let calls = 0;
            f.state.onDocumentInfo = () => { if (++calls === 2) controller.abort(); };
        }
        await assert.rejects(f.checkpointer.restore(undefined, false, controller.signal), { name: 'AbortError' });
        assert.equal(f.state.writes.length, 0);
        assert.equal(f.checkpointer.hasCheckpoint(), true);
    }
});

test('missing records differ from database failures; a failed read/list is not an empty history', async t => {
    const f = await load();
    assert.equal(await f.checkpointer.read('missing'), null);
    assert.equal(await f.checkpointer.restore('missing', true), false);
    assert.equal(await f.checkpointer.restore(undefined, true), false);
    const originalGet = IDBObjectStore.prototype.get;
    t.mock.method(IDBObjectStore.prototype, 'get', function (this: IDBObjectStore, key: IDBValidKey) {
        const request = originalGet.call(this, key);
        this.transaction.abort();
        return request;
    });
    await assert.rejects(f.checkpointer.read('missing'));
    await assert.rejects(f.checkpointer.restore('missing', true));
    const originalCursor = IDBIndex.prototype.openKeyCursor;
    t.mock.method(IDBIndex.prototype, 'openKeyCursor', function (this: IDBIndex) {
        const request = originalCursor.call(this);
        request.addEventListener('success', () => this.transaction.abort());
        return request;
    });
    await assert.rejects(f.checkpointer.list(), { name: 'AbortError' });
});

test('literal true/false names and sources round-trip without coercion', async () => {
    const f = await load();
    for (const value of ['true', 'false']) {
        f.state.content = value;
        const id = await f.checkpointer.save(false, value);
        const checkpoint = await f.checkpointer.read(id);
        assert.equal(checkpoint.name, value);
        assert.equal(checkpoint.content, f.state.content);
        assert.equal((await f.checkpointer.list()).find((row: Saved) => row._id === id).name, value);
    }
});

test('the editor sandbox may shadow indexedDB while storage uses the host global', async () => {
    const f = await load([], new IDBFactory(), true);
    const id = await f.checkpointer.save(false, 'Sandbox checkpoint');
    assert.ok(id);
    assert.equal((await f.checkpointer.list())[0]._id, id);
    assert.equal((await f.checkpointer.read(id)).content, 'current source');
    assert.equal(await f.checkpointer.restore(id, true), true);
});

test('existing schema initialization removes old indexes without changing checkpoint records', async () => {
    const factory = new IDBFactory();
    const rows = [{ _id: 'old', timestamp: 1, content: 'unchanged source', name: 'old', pageId: 'page-1' }];
    await seed(factory, rows);
    await new Promise<void>((resolve, reject) => {
        const request = factory.open('checkpoints', 2);
        request.onupgradeneeded = () => request.transaction!.objectStore('checkpoints').createIndex('content', 'content');
        request.onsuccess = () => { request.result.close(); resolve(); };
        request.onerror = () => reject(request.error);
    });
    const f = await load([], factory);
    assert.equal((await f.checkpointer.list())[0]._id, 'old');
    assert.deepEqual(await f.records(), rows);
    const db = await open(factory);
    try {
        assert.deepEqual(Array.from(db.transaction('checkpoints').objectStore('checkpoints').indexNames), ['timestamp']);
    } finally { db.close(); }
});

test('the 512-record threshold preserves 511 records until the next save', async t => {
    const f = await load(Array.from({ length: 511 }, (_, i) => ({ _id: `cp-${i}`, timestamp: i, content: 'source' })));
    const cursor = t.mock.method(IDBIndex.prototype, 'openKeyCursor');
    assert.ok(await f.checkpointer.save(false));
    assert.equal(cursor.mock.callCount(), 0);
    assert.equal((await f.records()).length, 512);
    assert.ok(await f.checkpointer.save(false));
    assert.equal(cursor.mock.callCount(), 1);
    assert.equal((await f.records()).length, 100);
});

test('document sources are not cached on writes or reads', async () => {
    const f = await load();
    const id = await f.checkpointer.save(false, 'Original');
    const [saved] = await f.records();
    await seed(f.factory, [{ ...saved, content: 'changed outside the module' }], true);
    assert.equal((await f.checkpointer.read(id)).content, 'changed outside the module');
    // If read cached the source, the next read would return that old value.
    await seed(f.factory, [{ ...saved, content: 'changed again outside the module' }], true);
    assert.equal((await f.checkpointer.read(id)).content, 'changed again outside the module');
});

test('the checkpointer bundle has no AppDB dependency', () => {
    assert.ok(!Object.keys(bundle.metafile!.inputs).some(file => file.includes('node_modules/appdb/')));
});

test('the last persistent checkpoint retains only an ID and reloads its source on restore', async () => {
    const f = await load();
    await f.checkpointer.save(false);
    const [saved] = await f.records();
    await seed(f.factory, [{ ...saved, content: 'updated persistent source' }], true);
    assert.equal(await f.checkpointer.restore(undefined, true), true);
    assert.equal(f.state.content, 'updated persistent source');
    assert.equal(f.checkpointer.hasCheckpoint(), false);
});

test('saves capture one source at a time and reject an excessive backlog', async () => {
    const f = await load();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let captures = 0;
    let inFlight = 0;
    let peak = 0;
    f.state.onCapture = async () => {
        captures++;
        peak = Math.max(peak, ++inFlight);
        await gate;
        inFlight--;
    };
    const saves = Array.from({ length: 20 }, (_, i) => f.checkpointer.save(false, `Queued ${i}`));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(captures, 1);
    release();
    const ids = await Promise.all(saves);
    assert.equal(ids.filter(Boolean).length, 8);
    assert.equal(peak, 1);
    assert.equal((await f.records()).length, 8);
    assert.ok(await f.checkpointer.save(false, 'After the queue drained'));
});

test('malformed saved sources cannot reach the editor restore API', async () => {
    const f = await load([{ _id: 'bad', timestamp: 1, content: null as unknown as string, pageId: 'page-1' }]);
    assert.equal(await f.checkpointer.restore('bad', true), false);
    assert.equal(f.state.writes.length, 0);
});

test('concurrent restores cannot retain multiple sources behind confirmation dialogs', { timeout: 3000 }, async t => {
    const f = await load([checkpoint('one'), checkpoint('two')]);
    let release!: () => void;
    let shown!: () => void;
    const dialogShown = new Promise<void>(resolve => { shown = resolve; });
    f.state.onConfirm = () => new Promise<void>(resolve => { release = resolve; shown(); });
    const get = t.mock.method(IDBObjectStore.prototype, 'get');
    const first = f.checkpointer.restore('one');
    await dialogShown;
    assert.equal(await f.checkpointer.restore('two'), false);
    assert.equal(get.mock.callCount(), 1);
    release();
    assert.equal(await first, true);
    assert.equal(await f.checkpointer.restore('two', true), true);

    function checkpoint(id: string): Saved {
        return { _id: id, timestamp: 1, content: `source ${id}`, pageId: 'page-1' };
    }
});

test('automatic baselines on an unchanged document reuse the newest checkpoint; named saves always store', async () => {
    const f = await load();
    const auto = () => f.checkpointer.save(false, 'Before JavaScript execution', { reuseUnchanged: true });
    f.state.content = 'source A';
    const first = await auto();
    const toasts = f.state.toasts.length;
    assert.equal(await auto(), first);
    assert.equal((await f.records()).length, 1);
    assert.equal(f.state.toasts.length, toasts, 'no toast for a reused baseline');

    f.state.content = 'source B';
    const changed = await auto();
    assert.notEqual(changed, first);
    assert.equal((await f.records()).length, 2);

    f.state.pageId = 'page-2';
    const otherPage = await auto();
    assert.notEqual(otherPage, changed);
    assert.equal((await f.records()).length, 3);

    const named = await f.checkpointer.save(false, 'Before routing');
    assert.notEqual(named, otherPage);
    assert.notEqual(await f.checkpointer.save(false, 'Before routing'), named);
    assert.notEqual(await f.checkpointer.save(false), named, 'a plain save is never deduplicated');
    assert.equal((await f.records()).length, 6);
});

test('baseline reuse compares only the newest stored checkpoint, of whichever page', async () => {
    const f = await load();
    const auto = () => f.checkpointer.save(false, 'Before JavaScript execution', { reuseUnchanged: true });
    const on = (pageId: string) => { f.state.pageId = pageId; f.state.content = `source of ${pageId}`; };
    on('page-1');
    const first = await auto();
    on('page-2');
    const second = await auto();
    on('page-1');
    const back = await auto();
    assert.notEqual(back, first, 'an unchanged page stores a new baseline after another page stored one');
    assert.equal(await auto(), back, 'and reuses it while it stays the newest');
    on('page-2');
    assert.notEqual(await auto(), second);
    assert.equal((await f.records()).length, 4);
});

test('a header the editor regenerates on every read does not defeat baseline reuse', async () => {
    // EasyEDA 3.2 writes a new DOCHEAD client, updateTime and version into every getDocumentSource() result.
    const source = (client: string, time: number, extra: Record<string, unknown> = {}, endX = 100) => [
        `{"type":"DOCHEAD"}||${JSON.stringify({ docType: 'PCB', uuid: 'pcb-1', client, updateTime: time, version: time, ...extra })}|`,
        `{"type":"LINE","id":"t1","ticket":1}||{"netName":"NET_A","layerId":1,"startX":0,"startY":0,"endX":${endX},"endY":0,"width":10}`,
    ].join('\n');
    const f = await load();
    const auto = () => f.checkpointer.save(false, 'Before JavaScript execution', { reuseUnchanged: true });
    f.state.content = source('aaaa', 1);
    const first = await auto();
    f.state.content = source('bbbb', 2);
    assert.equal(await auto(), first);
    assert.equal((await f.records()).length, 1);

    f.state.content = source('cccc', 3, { editVersion: 'other' });
    const header = await auto();
    assert.notEqual(header, first, 'any other header field counts');
    f.state.content = source('dddd', 4, { editVersion: 'other' }, 200);
    assert.notEqual(await auto(), header, 'a changed record counts');
    assert.equal((await f.records()).length, 3);
});

test('a reused baseline is dropped after a restore, a failed insert or when its record is gone', async () => {
    const f = await load();
    const auto = () => f.checkpointer.save(false, 'Before JavaScript execution', { reuseUnchanged: true });
    f.state.content = 'source A';
    const first = await auto();
    assert.equal(await f.checkpointer.restore(first, true), true);
    const afterRestore = await auto();
    assert.notEqual(afterRestore, first, 'a restore forgets the last baseline');
    assert.equal(await auto(), afterRestore);

    // The record was pruned or deleted elsewhere: never hand out a dead ID.
    const db = await open(f.factory);
    await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction('checkpoints', 'readwrite');
        transaction.objectStore('checkpoints').delete(afterRestore);
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
    });
    db.close();
    const replacement = await auto();
    assert.notEqual(replacement, afterRestore);
    assert.ok((await f.records()).some(row => row._id === replacement));

    f.state.content = 'source C';
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function () { throw new Error('insert failed'); };
    try { assert.equal(await auto(), null); }
    finally { IDBObjectStore.prototype.add = add; }
    f.state.content = 'source A';
    const fresh = await auto();
    assert.notEqual(fresh, replacement, 'a failed insert forgets the last baseline');
});

/** EasyEDA Pro 3.2: a region's rule assignment is a RULE_SELECTOR record keyed by the region; the REGION record has no rule field. */
const REGION_RULE = 'RULE_SELECTOR:["RULE_SELECTOR",["REGION","a1b2c3"]]';
const pcbSource = (ruleKeyValue: unknown) => [
    '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"page-1"}|',
    '{"type":"REGION","id":"a1b2c3","ticket":4}||{"layer":1}|',
    `{"type":"RULE_SELECTOR","ticket":6,"id":${JSON.stringify(JSON.stringify(['RULE_SELECTOR', ['REGION', 'a1b2c3']]))}}||${JSON.stringify({ ruleOrder: 2, ruleKeyValue })}|`,
    '{"type":"LINE","id":"d4e5f6","ticket":5}||{"net":"NET_A","layer":1}',
].join('\n');

function lossyRestore(f: Awaited<ReturnType<typeof load>>, lossy: string) {
    let restored = false;
    f.state.onRestore = () => { restored = true; };
    f.state.onCapture = () => { if (restored) f.state.content = lossy; };
}

test('a PCB restore is read back and a lost region rule is reported', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    f.state.content = saved;
    lossyRestore(f, pcbSource({}));
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, false, 'a read-back that still differs is no verified restore');
    assert.equal(report.verification.reason, 'source-mismatch');
    assert.deepEqual(JSON.parse(JSON.stringify(report.restore_mismatch)), {
        differing: 1,
        sample: [REGION_RULE],
        region_rule_fields: [{ record: REGION_RULE, field: 'ruleKeyValue' }],
    });
    assert.equal(f.state.writes.length, 2, 'without saved rules to re-apply, the source is written once more');
    assert.equal(report.attempts, 2);
    assert.equal(report.region_rules_reapplied.reapplied, false);
    assert.equal(await f.checkpointer.restore('pcb', true), false, 'restore() still returns a boolean');
});

test('a retry write is never sent to another page', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    f.state.content = saved;
    let infos = 0;
    let restored = false;
    f.state.onRestore = () => { restored = true; };
    // The first read-back differs (region rule lost, no saved rules); the tab switches after it, before the retry.
    f.state.onCapture = () => { if (restored) f.state.content = pcbSource({}); };
    f.state.onDocumentInfo = () => { if (restored && ++infos === 3) f.state.pageId = 'page-2'; };
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, false);
    assert.equal(report.verification.reason, 'document-changed');
    assert.equal(f.state.writes.length, 1);
});

test('a first write that empties a region rule selector and a second write that brings it back is a restore', async () => {
    // EasyEDA Pro 3.2 after a change: the first setDocumentSource empties the region's ruleKeyValue, the same write again restores it.
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    f.state.content = saved;
    f.state.applyWrite = (content, attempt) => attempt === 1 ? pcbSource({}) : content;
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, true);
    assert.equal(report.attempts, 2);
    assert.equal(report.region_rules_reapplied, undefined, 'the rewrite fixed it; nothing is reported as still lost');
    assert.deepEqual(f.state.overwrites, [], 'no saved rules: overwriteRegionRules is never called with a guess');
});

test('an automatic PCB rollback carries the restore mismatch in its outcome', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    f.state.content = saved;
    lossyRestore(f, pcbSource({}));
    const outcome = await f.checkpointer.rollback('pcb', { types: ['LINE'] });
    assert.equal(outcome.rollback, 'restored');
    assert.deepEqual(JSON.parse(JSON.stringify(outcome.restore_mismatch.region_rule_fields)), [{ record: REGION_RULE, field: 'ruleKeyValue' }]);
});

test('a clean PCB restore is verified; a failed read-back is reported, not taken for success', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const clean = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    const { region_rules_warning: warning, ...verified } = JSON.parse(JSON.stringify(await clean.checkpointer.restoreWithReport('pcb', true)));
    assert.deepEqual(verified, { restored: true, attempts: 1 });
    assert.match(warning, /1 region rule assignment\(s\); EasyEDA can drop them at the next save/);

    const unreadable = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    let restored = false;
    unreadable.state.onRestore = () => { restored = true; };
    unreadable.state.onCapture = () => { if (restored) throw new Error('source read failed'); };
    const report = await unreadable.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, false);
    assert.equal(report.verification.reason, 'readback-unavailable');
    assert.equal(report.restore_check_error, 'source read failed');
});

test('an automatic PCB rollback reports a failed read-back without failing', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    f.state.content = saved;
    let restored = false;
    f.state.onRestore = () => { restored = true; };
    f.state.onCapture = () => { if (restored) throw new Error('source read failed'); };
    const outcome = await f.checkpointer.rollback('pcb', { types: ['LINE'] });
    assert.equal(outcome.rollback, 'restored');
    assert.equal(outcome.restore_check_error, 'source read failed');
});

test('a restore of a PCB with region rule assignments warns that a later save can drop them; without assignments it does not', async () => {
    // A verified restore cannot see this loss: it only shows after the next save, close or reopen.
    const ruled = await load([{ _id: 'pcb', timestamp: 1, content: pcbSource({ SAFE: 'R1' }), pageId: 'page-1' }]);
    const report = await ruled.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, true);
    assert.match(report.region_rules_warning, /read eda\.pcb_Drc\.getRegionRules\(\) with execute_js/);
    const outcome = await ruled.checkpointer.rollback('pcb', { types: ['LINE'] });
    assert.equal(outcome.rollback, 'restored');
    assert.match(outcome.region_rules_warning, /region rule assignment/);

    for (const ruleKeyValue of [{}, { SAFE: null }]) {
        const plain = await load([{ _id: 'pcb', timestamp: 1, content: pcbSource(ruleKeyValue), pageId: 'page-1' }]);
        assert.equal((await plain.checkpointer.restoreWithReport('pcb', true)).region_rules_warning, undefined);
    }
    const refused = await load([{ _id: 'pcb', timestamp: 1, content: pcbSource({ SAFE: 'R1' }), pageId: 'page-1' }]);
    refused.state.restoreResult = false;
    assert.equal((await refused.checkpointer.restoreWithReport('pcb', true)).region_rules_warning, undefined, 'nothing written, nothing to warn about');
});

test('a schematic restore is read back once and never touches region rules', async () => {
    const f = await load([{ _id: 'sch', timestamp: 1, content: 'schematic source', pageId: 'page-1' }]);
    let reads = 0;
    f.state.onCapture = () => { reads++; };
    assert.deepEqual(JSON.parse(JSON.stringify(await f.checkpointer.restoreWithReport('sch', true))), { restored: true, attempts: 1 });
    assert.equal(reads, 1);
    assert.deepEqual(f.state.overwrites, []);
});

test('a schematic restore whose hidden ATTRs read back with zIndex -2 instead of null is verified in one write', async () => {
    const page = (zIndex: unknown) => [
        '{"type":"DOCHEAD"}||{"docType":"SCH_PAGE","uuid":"page-1"}|',
        `{"type":"ATTR","id":"e7","ticket":3}||${JSON.stringify({ parentId: 'e5', key: 'Unique ID', value: '', valueVisible: false, zIndex })}`,
    ].join('\n');
    const f = await load([{ _id: 'sch', timestamp: 1, content: page(null), pageId: 'page-1' }]);
    f.state.content = page(null);
    lossyRestore(f, page(-2));
    assert.deepEqual(JSON.parse(JSON.stringify(await f.checkpointer.restoreWithReport('sch', true))), { restored: true, attempts: 1 });
    assert.equal(f.state.writes.length, 1);
});

const regionRules = [{ name: 'R1', regions: ['a1b2c3'] }];

test('a PCB checkpoint keeps the region rules; reused baselines read them only once', async () => {
    const f = await load();
    f.state.content = pcbSource({ SAFE: 'R1' });
    let reads = 0;
    f.state.regionRules = () => { reads++; return regionRules; };
    const id = await f.checkpointer.save(false, undefined, { reuseUnchanged: true });
    assert.equal(await f.checkpointer.save(false, undefined, { reuseUnchanged: true }), id);
    assert.equal(reads, 1, 'a reused baseline costs no region rules read');
    const [saved] = await f.records() as Array<Saved & { regionRules?: unknown }>;
    assert.deepEqual(saved.regionRules, regionRules);
    const read = await f.checkpointer.read(id);
    assert.equal('regionRules' in read, false);
});

test('a failed or empty region rules read never fails the save', async () => {
    for (const rules of [() => { throw new Error('beta API failed'); }, [], null, [1, 2]]) {
        const f = await load();
        f.state.content = pcbSource({ SAFE: 'R1' });
        f.state.regionRules = rules;
        const id = await f.checkpointer.save(false);
        assert.ok(id, 'saved');
        const [saved] = await f.records() as Array<Saved & { regionRules?: unknown }>;
        assert.equal('regionRules' in saved, false);
    }
});

test('rules read after a tab switch are not kept with the checkpoint', async () => {
    const f = await load();
    f.state.content = pcbSource({ SAFE: 'R1' });
    f.state.regionRules = () => { f.state.pageId = 'page-2'; return regionRules; };
    assert.ok(await f.checkpointer.save(false));
    const [saved] = await f.records() as Array<Saved & { regionRules?: unknown }>;
    assert.equal(saved.pageId, 'page-1');
    assert.equal('regionRules' in saved, false);
});

test('a region rule field on a REGION record (other EasyEDA versions) is still found and written back', async () => {
    const legacy = (ruleKeyValue: unknown) => [
        '{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"page-1"}|',
        `{"type":"REGION","id":"a1b2c3","ticket":4}||${JSON.stringify({ layer: 1, ruleKeyValue })}`,
    ].join('\n');
    const saved = legacy({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    f.state.content = saved;
    f.state.applyWrite = () => legacy({});
    f.state.onOverwrite = () => { f.state.content = saved; };
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, true);
    assert.equal(report.attempts, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(report.region_rules_reapplied.fixed)), [{ record: 'REGION:a1b2c3', field: 'ruleKeyValue' }]);
});

test('a lost region rule is written back from the saved rules and read back again', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    f.state.content = saved;
    // The restore loses the rule; writing the saved region rules brings it back.
    let lost = false;
    f.state.onRestore = () => { lost = true; };
    f.state.onCapture = () => { if (lost) f.state.content = pcbSource({}); };
    f.state.onOverwrite = () => { lost = false; f.state.content = saved; };
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, true);
    assert.deepEqual(f.state.overwrites, [regionRules]);
    assert.equal(report.restore_mismatch, undefined, 'the second read-back matches');
    assert.deepEqual(JSON.parse(JSON.stringify(report.region_rules_reapplied)), {
        reapplied: true, fixed: [{ record: REGION_RULE, field: 'ruleKeyValue' }], still_differing: 0,
    });
});

test('a region rule that does not come back is still reported after re-applying', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    f.state.content = saved;
    lossyRestore(f, pcbSource({}));
    const outcome = await f.checkpointer.rollback('pcb', { types: ['LINE'] });
    assert.equal(outcome.rollback, 'restored');
    assert.equal(f.state.writes.length, 2, 'the source is written once more after a re-apply that did not help');
    assert.equal(f.state.overwrites.length, 2, 'and the rules are re-applied after each write');
    assert.deepEqual(JSON.parse(JSON.stringify(outcome.region_rules_reapplied)), { reapplied: true, fixed: [], still_differing: 1 });
    assert.deepEqual(JSON.parse(JSON.stringify(outcome.restore_mismatch.region_rule_fields)), [{ record: REGION_RULE, field: 'ruleKeyValue' }]);
});

test('without saved rules, or when overwriting fails, nothing is claimed as re-applied', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const old = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1' }]);
    old.state.content = saved;
    lossyRestore(old, pcbSource({}));
    const report = await old.checkpointer.restoreWithReport('pcb', true);
    assert.deepEqual(old.state.overwrites, [], 'never overwrite all region rules without a saved list');
    assert.equal(report.region_rules_reapplied.reapplied, false);
    assert.match(report.region_rules_reapplied.reason, /no saved region rules/);
    assert.equal(report.restore_mismatch.differing, 1);

    for (const [result, reason] of [[false, /returned false/], [() => { throw new Error('beta API failed'); }, /beta API failed/]] as const) {
        const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
        f.state.content = saved;
        lossyRestore(f, pcbSource({}));
        f.state.overwriteResult = result;
        const failed = await f.checkpointer.restoreWithReport('pcb', true);
        assert.equal(failed.restored, false);
        assert.equal(failed.region_rules_reapplied.reapplied, false);
        assert.match(failed.region_rules_reapplied.reason, reason);
        assert.equal(failed.region_rules_reapplied.still_differing, 1);
    }
});

test('a mismatch without region rule fields does not touch the region rules', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    f.state.content = saved;
    lossyRestore(f, saved.replace('"NET_A"', '"NET_B"'));
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.deepEqual(f.state.overwrites, []);
    assert.equal(report.region_rules_reapplied, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(report.restore_mismatch.sample)), ['LINE:d4e5f6']);
});

test('a tab switch after the restore stops the read-back and never overwrites the other PCB\'s region rules', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    // The switch lands before the first read-back: nothing is compared against the other page.
    const early = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    early.state.content = saved;
    early.state.onRestore = () => { early.state.pageId = 'page-2'; };
    const before = await early.checkpointer.restoreWithReport('pcb', true);
    assert.equal(before.restored, false);
    assert.equal(before.verification.reason, 'document-changed');
    assert.equal(before.restore_mismatch, undefined);
    assert.deepEqual(early.state.overwrites, []);

    // The switch lands during the first read-back, which then reads the other PCB: its rules are not overwritten.
    const late = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    late.state.content = saved;
    let restored = false;
    late.state.onRestore = () => { restored = true; };
    late.state.onCapture = () => { if (restored) { late.state.pageId = 'page-2'; late.state.content = pcbSource({}); } };
    const during = await late.checkpointer.restoreWithReport('pcb', true);
    assert.equal(during.restored, false);
    assert.deepEqual(late.state.overwrites, [], 'overwriteRegionRules is never called on another page');
    assert.equal(during.verification.reason, 'document-changed', 'the other page\'s source is not compared');
    assert.equal(during.region_rules_reapplied, undefined);
});

test('a switch after re-applying is reported as a failed read-back, not as another page\'s diff', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    f.state.content = saved;
    lossyRestore(f, pcbSource({}));
    f.state.onOverwrite = () => { f.state.pageId = 'page-2'; };
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, false);
    assert.equal(report.verification.reason, 'document-changed');
    assert.equal(f.state.overwrites.length, 1);
    assert.match(report.restore_check_error, /re-applying region rules failed: the active page is no longer/);
    assert.equal(report.region_rules_reapplied.reapplied, true);
});

test('an unreadable active page after the restore is reported as a page change and writes nothing more', async () => {
    const saved = pcbSource({ SAFE: 'R1' });
    const f = await load([{ _id: 'pcb', timestamp: 1, content: saved, pageId: 'page-1', regionRules } as Saved]);
    f.state.content = saved;
    lossyRestore(f, pcbSource({}));
    f.state.onRestore = () => { f.state.documentInfoError = true; };
    const report = await f.checkpointer.restoreWithReport('pcb', true);
    assert.equal(report.restored, false);
    assert.equal(report.verification.reason, 'document-changed');
    assert.deepEqual(f.state.overwrites, []);
    assert.equal(f.state.writes.length, 1);
});

/** Results are created inside the vm context; compare their JSON shape. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const trackSource = (client: string, tracks: Array<[string, number, number]>) => [
    `{"type":"DOCHEAD"}||{"docType":"PCB","uuid":"pcb-1","client":"${client}","updateTime":1}`,
    ...tracks.map(([id, ticket, endX]) =>
        `{"type":"LINE","id":"${id}","ticket":${ticket}}||{"netName":"NET_A","layerId":1,"startX":0,"startY":0,"endX":${endX},"endY":0,"width":10}`),
].map((record, index, all) => index < all.length - 1 ? `${record}|` : record).join('\n');

test('an accepted write is reported as restored only after the readback matches the checkpoint', async () => {
    const saved = trackSource('saved', [['t1', 1, 100], ['t2', 2, 200]]);
    const f = await load([{ _id: 'cp', timestamp: 1, content: saved, pageId: 'page-1' }]);
    // The editor renumbers tickets, reorders records and regenerates the header.
    f.state.applyWrite = () => trackSource('readback', [['t2', 7, 200], ['t1', 8, 100]]);
    assert.deepEqual(plain(await f.checkpointer.restoreWithReport('cp', true)), { restored: true, attempts: 1 });
    assert.equal(f.state.writes.length, 1);
});

test('a write accepted but not applied is retried once, then reported with the differing records', async () => {
    const saved = trackSource('saved', [['t1', 1, 100], ['t2', 2, 200]]);
    const routed = trackSource('routed', [['t1', 1, 100], ['t2', 2, 250], ['t9', 3, 900]]);
    const f = await load([{ _id: 'cp', timestamp: 1, content: saved, pageId: 'page-1' }]);
    await f.checkpointer.save(true);
    f.state.content = routed;
    f.state.applyWrite = () => routed;
    const report = plain(await f.checkpointer.restoreWithReport('cp', true));
    assert.deepEqual(report, {
        restored: false,
        attempts: 2,
        verification: {
            reason: 'source-mismatch',
            difference: { missing: {}, unexpected: { LINE: 1 }, changed: { LINE: 1 }, total: 2 },
        },
        restore_mismatch: { differing: 2, sample: ['LINE:t2', 'LINE:t9'] },
    });
    assert.equal(f.state.writes.length, 2);
    assert.ok(f.state.toasts.includes('Checkpoint restore not verified: 2 record(s) still differ'));
    assert.equal(await f.checkpointer.restore('cp', true), false, 'the boolean API must not report success either');
});

test('a second write that applies the checkpoint completes the restore', async () => {
    const saved = trackSource('saved', [['t1', 1, 100]]);
    const f = await load([{ _id: 'cp', timestamp: 1, content: saved, pageId: 'page-1' }]);
    f.state.applyWrite = (content, attempt) => attempt === 1 ? trackSource('stale', [['t1', 1, 150]]) : content;
    assert.deepEqual(plain(await f.checkpointer.restoreWithReport('cp', true)), { restored: true, attempts: 2 });
});

test('a restore without readback is not reported as successful', async () => {
    const f = await load([{ _id: 'cp', timestamp: 1, content: 'saved source', pageId: 'page-1' }]);
    f.state.readbackUnavailable = true;
    assert.deepEqual(plain(await f.checkpointer.restoreWithReport('cp', true)), {
        restored: false, attempts: 2, verification: { reason: 'readback-unavailable' },
    });
});

test('a document switch after the write is not verified against the wrong page', async () => {
    const f = await load([{ _id: 'cp', timestamp: 1, content: 'saved source', pageId: 'page-1' }]);
    f.state.onRestore = () => { f.state.pageId = 'page-2'; };
    assert.deepEqual(plain(await f.checkpointer.restoreWithReport('cp', true)), {
        restored: false, attempts: 1, verification: { reason: 'document-changed' },
    });
});
