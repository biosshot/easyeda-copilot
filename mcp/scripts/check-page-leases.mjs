// Page leases across one owner broker and two proxy MCP processes, with a disposable editor fixture
// on an ephemeral port. Never touches a live EasyEDA.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { once } from 'node:events';
import { createServer as netServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
await mkdir(join(root, '.test-data'), { recursive: true });
const temp = await mkdtemp(join(root, '.test-data/page-leases-'));
await build({ stdin: { contents: `
export { startBridge, ProxyBridge } from './bridge/index';
export { PageLeaseTable, PageLockedError } from './bridge/page-leases';
export { createServer } from './server';
`, resolveDir: join(root, 'src'), loader: 'ts' }, outfile: join(temp, 'runtime.mjs'),
    bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
    external: ['find-up', 'ws', 'sharp', 'eda-copilot-router', 'eda-copilot-backend'],
    plugins: [{ name: 'sdk-imports', setup(b) {
        b.onResolve({ filter: /^@modelcontextprotocol\/sdk\/server\/mcp$/ }, a => ({ path: require.resolve(a.path + '.js') }));
    } }],
});
const { startBridge, ProxyBridge, PageLeaseTable, PageLockedError, createServer } = await import(pathToFileURL(join(temp, 'runtime.mjs')));

const watchdog = setTimeout(() => { console.error('Page lease test timed out'); process.exit(1); }, 60_000);
async function freePort() {
    const probe = netServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(r => probe.close(r));
    return port;
}
async function until(check, ms = 5000, what = 'condition') {
    const end = Date.now() + ms;
    for (;;) {
        try { if (await check()) return; } catch { /* retry */ }
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
        await delay(50);
    }
}
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`PASS ${name}`); };

const port = await freePort();
const url = `ws://127.0.0.1:${port}`;

/** Fake EasyEDA window: answers every event, honours the document pin like the real extension, reconnects. */
function startEditor(instanceId) {
    const state = { active: 'page-1', events: [], socket: undefined, stopped: false, connected: false };
    state.ready = () => until(() => state.connected, 5000, 'editor connection');
    const connect = () => {
        if (state.stopped) return;
        const socket = new WebSocket(url);
        state.socket = socket;
        socket.on('error', () => undefined);
        socket.on('close', () => { state.connected = false; if (!state.stopped) setTimeout(connect, 100); });
        socket.on('message', raw => {
            const { event, body: encoded } = JSON.parse(raw);
            const body = JSON.parse(encoded || '{}');
            const send = (name, payload) => socket.readyState === 1 && socket.send(JSON.stringify({ event: name, body: JSON.stringify(payload) }));
            if (event === 'connected') { send('easyeda:hello', { instanceId, projectName: instanceId }); send('ping', {}); return; }
            if (event === 'pong') { state.connected = true; return; }
            if (event === 'cancel-command') return;
            state.events.push({ event, body });
            const reply = (result) => send(`${event}:result`, { id: body.id, ok: true, result });
            if (body.__easyedaCopilotDocumentUuid && body.__easyedaCopilotDocumentUuid !== state.active) {
                send(`${event}:result`, { id: body.id, ok: false, error: 'Operation target document changed.' });
                return;
            }
            if (event === 'test-hang') return;
            if (event === 'get-command-target') reply({ documentUuid: state.active });
            else if (event === 'execute-js') reply({ checkpoint: 'cp', result: { kind: 'json', json: '"ran"' } });
            else if (event === 'checkpoint-restore') reply({ restored: true });
            else if (event === 'checkpoint-list') reply({ checkpoints: [] });
            else reply({ ok: true });
        });
    };
    connect();
    return state;
}

async function mcpClient(bridge, name) {
    const server = createServer(bridge);
    const client = new Client({ name, version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    return { bridge, server, client, call: async (tool, args = {}) => {
        const result = await client.callTool({ name: tool, arguments: args });
        let json;
        try { json = JSON.parse(result.content[0].text); } catch { json = result.content[0].text; }
        return { isError: Boolean(result.isError), json };
    } };
}
const countEvents = (editor, name) => editor.events.filter(e => e.event === name).length;

const editor = startEditor('fixture');
const ownerBridge = await startBridge({ host: '127.0.0.1', port });
const bridgeA = await startBridge({ host: '127.0.0.1', port });
const bridgeB = await startBridge({ host: '127.0.0.1', port });
const clients = [];
let oldOwner;
try {
    await editor.ready();
    const owner = await mcpClient(ownerBridge, 'agent-owner'); clients.push(owner);
    const A = await mcpClient(bridgeA, 'agent-a'); clients.push(A);
    const B = await mcpClient(bridgeB, 'agent-b'); clients.push(B);

    await test('lease table: renew by holder, refuse others, expire by TTL, release by token', async () => {
        let now = 1_000;
        const table = new PageLeaseTable(() => now);
        const a = { clientId: 'a', clientName: 'agent-a' };
        table.lock({ instanceId: 'i', documentUuid: 'd', ttlMs: 100, reason: 'r', holder: a, token: 'sa' });
        assert.throws(() => table.lock({ instanceId: 'i', documentUuid: 'd', ttlMs: 100, reason: 'x', holder: { clientId: 'b' }, token: 'sb' }),
            error => error instanceof PageLockedError && error.payload.locked_by.client_name === 'agent-a');
        now += 50;
        assert.equal(table.lock({ instanceId: 'i', documentUuid: 'd', ttlMs: 100, reason: 'r2', holder: a, token: 'sa' }).expiresAt, 1_150);
        assert.equal(table.blocking('i', 'd', 'b')?.reason, 'r2');
        assert.equal(table.blocking('i', 'd', 'a'), undefined);
        assert.equal(table.blocking('i', undefined, 'b')?.documentUuid, 'd');
        now += 101;
        assert.equal(table.blocking('i', 'd', 'b'), undefined);
        table.lock({ instanceId: 'i', documentUuid: 'd', ttlMs: 0, reason: 'default ttl', holder: a, token: 'sa' });
        assert.equal(table.list()[0].expiresAt, now + 600_000);
        assert.equal(table.releaseToken('sa'), 1);
        assert.equal(table.size, 0);
    });

    await test('no leases: mutations pass with no extra broker round trip', async () => {
        const targetsBefore = countEvents(editor, 'get-command-target');
        const restore = await B.call('restore_checkpoint_for_current_page');
        assert.equal(restore.isError, false);
        assert.deepEqual(restore.json, { restored: true });
        assert.equal(countEvents(editor, 'get-command-target'), targetsBefore, 'unpinned restore needs no target lookup without leases');
        const run = await B.call('execute_js', { code: 'return 1' });
        assert.equal(run.isError, false, JSON.stringify(run.json));
        assert.deepEqual((await B.call('list_page_locks')).json, { locks: [] });
    });

    await test('A locks the active page; every client sees the lease with its MCP client name', async () => {
        const locked = await A.call('lock_page', { reason: 'rewiring CLK', ttl_s: 120 });
        assert.equal(locked.isError, false, JSON.stringify(locked.json));
        assert.equal(locked.json.lease.document_uuid, 'page-1');
        assert.equal(locked.json.lease.locked_by.client_name, 'agent-a');
        assert.equal(locked.json.lease.locked_by.client_id, bridgeA.getClientId());
        assert.equal(locked.json.lease.mine, true);
        const seenByB = (await B.call('list_page_locks')).json.locks;
        assert.equal(seenByB.length, 1);
        assert.equal(seenByB[0].mine, false);
        assert.equal(seenByB[0].reason, 'rewiring CLK');
        const seenByOwner = (await owner.call('list_page_locks')).json.locks;
        assert.equal(seenByOwner[0].mine, false);
    });

    await test('B mutation on the leased page is refused at once with a structured page_locked error', async () => {
        const before = countEvents(editor, 'execute-js');
        const refused = await B.call('execute_js', { code: 'return 1' });
        assert.equal(refused.isError, true);
        assert.equal(refused.json.error, 'page_locked');
        assert.equal(refused.json.document_uuid, 'page-1');
        assert.equal(refused.json.locked_by.client_name, 'agent-a');
        assert.equal(refused.json.reason, 'rewiring CLK');
        assert.ok(Date.parse(refused.json.expires_at) > Date.now());
        assert.equal(countEvents(editor, 'execute-js'), before, 'refused mutation never reaches the editor');

        const restoresBefore = countEvents(editor, 'checkpoint-restore');
        const restore = await B.call('restore_checkpoint_for_current_page');
        assert.equal(restore.isError, true);
        assert.equal(restore.json.error, 'page_locked');
        assert.equal(countEvents(editor, 'checkpoint-restore'), restoresBefore);

        const annotate = await B.call('annotate_designators');
        assert.equal(annotate.isError, true);
        assert.equal(annotate.json.error, 'page_locked', 'project-wide annotation is refused while any page is leased');

        // Owner-side enforcement, without the MCP pre-check (e.g. SDK sessions or a racing request).
        await assert.rejects(bridgeB.requestEasyEda('assemble-circuit', { __easyedaCopilotDocumentUuid: 'page-1' }),
            error => error instanceof PageLockedError && error.payload.locked_by.client_id === bridgeA.getClientId());
        // Delete/rename name their document explicitly; board-level calls are project-wide and pass.
        for (const event of ['delete-doc', 'modify-name']) {
            await assert.rejects(bridgeB.requestEasyEda(event, { uuid: 'page-1', name: 'x' }), PageLockedError);
            assert.equal(countEvents(editor, event), 0);
        }
        assert.deepEqual(await bridgeB.requestEasyEda('modify-name', { board_name: 'Board1', name: 'x' }), { ok: true });
        // An SDK session that presents the holder's client ID writes as the holder.
        const holderSdk = new ProxyBridge(url, undefined, bridgeA.getClientId());
        await holderSdk.connect();
        try {
            assert.deepEqual(await holderSdk.requestEasyEda('execute-js', { code: 'x', __easyedaCopilotDocumentUuid: 'page-1' }, 2000, 'fixture'),
                { checkpoint: 'cp', result: { kind: 'json', json: '"ran"' } });
        } finally { holderSdk.close(); }
        // A refusal that only the owner sees (pre-check raced) still comes back structured, inside the operation.
        const precheck = bridgeB.assertDocumentWritable;
        bridgeB.assertDocumentWritable = async () => undefined;
        try {
            const beforeRace = countEvents(editor, 'execute-js');
            const raced = await B.call('execute_js', { code: 'return 1' });
            assert.equal(raced.isError, true);
            assert.equal(raced.json.error, 'page_locked');
            assert.match(raced.json.operation_id, /\S/);
            assert.equal(countEvents(editor, 'execute-js'), beforeRace);
        } finally { bridgeB.assertDocumentWritable = precheck; }
        // The owner process's own MCP client is enforced on the local path too.
        const ownerRefused = await owner.call('execute_js', { code: 'return 1' });
        assert.equal(ownerRefused.json.error, 'page_locked');
    });

    await test('B can still read the leased page', async () => {
        const read = await B.call('list_checkpoints');
        assert.equal(read.isError, false);
        assert.deepEqual(await bridgeB.requestEasyEda('get-schematic', { __easyedaCopilotDocumentUuid: 'page-1' }), { ok: true });
    });

    await test('the holder keeps writing; other pages stay writable for B', async () => {
        const own = await A.call('execute_js', { code: 'return 1' });
        assert.equal(own.isError, false, JSON.stringify(own.json));
        editor.active = 'page-2';
        const other = await B.call('restore_checkpoint_for_current_page');
        assert.equal(other.isError, false, JSON.stringify(other.json));
        const pinned = editor.events.filter(e => e.event === 'checkpoint-restore').at(-1).body;
        assert.equal(pinned.__easyedaCopilotDocumentUuid, 'page-2', 'resolved active document is pinned against a tab switch');
        editor.active = 'page-1';
    });

    await test('an old proxy without a client ID is refused on the leased page', async () => {
        const legacy = new WebSocket(url);
        const messages = [];
        legacy.on('message', raw => messages.push(JSON.parse(raw)));
        await once(legacy, 'open');
        legacy.send(JSON.stringify({ event: 'proxy:hello', body: JSON.stringify({ ok: true, protocolVersion: 1 }) }));
        await until(() => messages.some(m => m.event === 'proxy:hello:result'), 2000, 'legacy hello');
        legacy.send(JSON.stringify({ event: 'proxy:request-easyeda', body: JSON.stringify({
            id: 'legacy-1', event: 'execute-js', body: { code: 'x', __easyedaCopilotDocumentUuid: 'page-1' }, targetInstanceId: 'fixture', timeoutMs: 2000,
        }) }));
        await until(() => messages.some(m => m.event === 'proxy:response'), 2000, 'legacy reply');
        const response = JSON.parse(messages.find(m => m.event === 'proxy:response').body);
        assert.equal(response.ok, false);
        assert.equal(JSON.parse(response.error).error, 'page_locked');
        legacy.terminate();
    });

    await test('broker timeouts report how many requests were pending ahead', async () => {
        const first = assert.rejects(bridgeB.requestEasyEda('test-hang', {}, 400), /Timeout waiting EasyEDA event: test-hang$/);
        await delay(50);
        await assert.rejects(bridgeB.requestEasyEda('test-hang', {}, 100),
            /Timeout waiting EasyEDA event: test-hang \[broker: 1 earlier request\(s\) .* 0 from other MCP clients\]/);
        await first;
    });

    await test('only the holder can unlock; afterwards B writes again', async () => {
        const stolen = await B.call('unlock_page', { document_uuid: 'page-1' });
        assert.equal(stolen.isError, true);
        assert.equal(stolen.json.error, 'page_locked');
        const released = await A.call('unlock_page');
        assert.deepEqual({ released: released.json.released, document_uuid: released.json.document_uuid }, { released: true, document_uuid: 'page-1' });
        assert.equal((await A.call('unlock_page')).json.released, false);
        assert.equal((await B.call('execute_js', { code: 'return 1' })).isError, false);
    });

    await test('a lease expires by TTL', async () => {
        assert.equal((await A.call('lock_page', { document_uuid: 'page-1', ttl_s: 1, reason: 'short' })).isError, false);
        assert.equal((await B.call('execute_js', { code: 'return 1' })).json.error, 'page_locked');
        await delay(1100);
        assert.equal((await B.call('execute_js', { code: 'return 1' })).isError, false);
        assert.deepEqual((await B.call('list_page_locks')).json.locks, []);
    });

    await test('a lease is released when its MCP process disconnects', async () => {
        assert.equal((await A.call('lock_page', { reason: 'until I leave' })).isError, false);
        assert.equal((await B.call('execute_js', { code: 'return 1' })).json.error, 'page_locked');
        await A.client.close(); await A.server.close(); await bridgeA.close();
        clients.splice(clients.indexOf(A), 1);
        await until(async () => (await B.call('list_page_locks')).json.locks.length === 0, 3000, 'lease release');
        assert.equal((await B.call('execute_js', { code: 'return 1' })).isError, false);
    });

    await test('owner MCP client leaving (broker-only mode) releases its own leases', async () => {
        assert.equal((await owner.call('lock_page', { reason: 'owner lease' })).isError, false);
        assert.equal((await B.call('list_page_locks')).json.locks.length, 1);
        assert.equal(ownerBridge.enterBrokerOnlyMode(), true);
        assert.deepEqual((await B.call('list_page_locks')).json.locks, []);
    });

    await test('after owner re-election a surviving holder re-asserts its lease', async () => {
        assert.equal((await B.call('lock_page', { document_uuid: 'page-1', reason: 'survives election' })).isError, false);
        await owner.client.close(); await owner.server.close(); await ownerBridge.close();
        clients.splice(clients.indexOf(owner), 1);
        await until(async () => {
            const locks = (await B.call('list_page_locks')).json.locks;
            return locks.length === 1 && locks[0].reason === 'survives election' && locks[0].mine === true;
        }, 8000, 're-asserted lease');
        await editor.ready();
        const C = await mcpClient(await startBridge({ host: '127.0.0.1', port }), 'agent-c'); clients.push(C);
        await until(async () => (await C.call('execute_js', { code: 'return 1' })).json.error === 'page_locked', 5000, 'enforcement at the new owner');
    });

    await test('a new proxy talking to an old owner reports leases as unavailable instead of hanging', async () => {
        const oldPort = await freePort();
        oldOwner = new WebSocketServer({ host: '127.0.0.1', port: oldPort });
        await once(oldOwner, 'listening');
        oldOwner.on('connection', socket => socket.on('message', raw => {
            const { event } = JSON.parse(raw);
            if (event === 'proxy:hello') socket.send(JSON.stringify({ event: 'proxy:hello:result', body: JSON.stringify({ ok: true }) }));
        }));
        const proxy = new ProxyBridge(`ws://127.0.0.1:${oldPort}`);
        await proxy.connect();
        assert.equal(proxy.supportsPageLeases(), false);
        assert.throws(() => proxy.lockPage({ instanceId: 'x', documentUuid: 'y', ttlMs: 1000, reason: 'r' }), /older EasyEDA Copilot MCP/);
        proxy.close();
    });
} finally {
    editor.stopped = true;
    editor.socket?.terminate();
    for (const c of clients) { await c.client.close().catch(() => undefined); await c.server.close().catch(() => undefined); await c.bridge.close().catch(() => undefined); }
    await Promise.all([ownerBridge, bridgeA, bridgeB].map(b => b.close().catch(() => undefined)));
    if (oldOwner) { for (const s of oldOwner.clients) s.terminate(); await new Promise(r => oldOwner.close(r)); }
    clearTimeout(watchdog);
}
console.log(`Page leases: ${passed} checks passed.`);
process.exit(0);
