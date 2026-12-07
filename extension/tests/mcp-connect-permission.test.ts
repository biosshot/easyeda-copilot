import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { CheckpointScopes } from '../src/eda/checkpoint-scopes';
import { withTimeout } from '../src/timeout';

const src = join(__dirname, '../src');
const runtime = buildSync({
    stdin: {
        contents: readFileSync(join(src, 'mcp-client.ts'), 'utf8')
            + '\nexport const testScan = { state, start: startMcpScan, stop: stopMcpScan };',
        loader: 'ts', resolveDir: src,
    },
    bundle: true, write: false, platform: 'node', format: 'cjs',
    external: ['./eda/*', '@copilot/shared/types/eda', 'p-queue'],
}).outputFiles[0].text;

// EasyEDA throws from sys_WebSocket.register while "External Interactions" is off.
function fixture() {
    const logs: string[] = [];
    const toasts: string[] = [];
    const intervals = new Map<string, () => void>();
    const socket = { allowed: false, registered: 0, connect: undefined as (() => void) | undefined };
    const module = { exports: {} as any };
    runInNewContext(runtime, {
        module, exports: module.exports, setTimeout, clearTimeout, setInterval, clearInterval, AbortController,
        ESCH_PrimitiveComponentType: {}, ESYS_LogType: { ERROR: 'error', INFO: 'info', WARNING: 'warning' },
        ESYS_ToastMessageType: { ERROR: 'error', SUCCESS: 'success', WARNING: 'warning' },
        eda: {
            sys_Log: { add(message: string) { logs.push(message); } },
            sys_Message: { showToastMessage(message: string) { toasts.push(message); } },
            sys_Timer: {
                setIntervalTimer(id: string, _ms: number, callback: () => void) { intervals.set(id, callback); return true; },
                clearIntervalTimer(id: string) { intervals.delete(id); },
                setTimeoutTimer() { return true; },
                clearTimeoutTimer() {},
            },
            sys_WebSocket: {
                close() {},
                send() {},
                register(_id: string, _url: string, _receive: unknown, connected: () => void) {
                    socket.registered++;
                    if (!socket.allowed) throw new Error('No permission to interact with external');
                    socket.connect = connected;
                },
            },
            dmt_Project: { getCurrentProjectInfo: async () => ({ friendlyName: 'Fixture project' }) },
        },
        require(id: string) {
            if (id === './eda/checkpoint-scopes') return { CheckpointScopes };
            if (id === './eda/utils') return { withTimeout };
            return {};
        },
    });
    const { state, start, stop } = module.exports.testScan;
    return { state, start, stop, logs, toasts, intervals, socket };
}

test('a startup scan without External Interactions keeps retrying and says why it cannot connect', () => {
    const f = fixture();
    assert.doesNotThrow(() => f.start(false));
    assert.equal(f.state.isConnecting, false);
    assert.equal(f.state.isScanEnabled, true);
    assert.ok(f.intervals.has('easyeda-copilot-mcp-scan'), 'the retry timer must still be armed');
    assert.equal(f.logs.filter(line => /External Interactions/.test(line)).length, 1);
    assert.equal(f.toasts.length, 0, 'the silent startup scan does not toast');

    // Later scans hit the same error; it is not logged again every 5 seconds.
    f.intervals.get('easyeda-copilot-mcp-scan')!();
    f.intervals.get('easyeda-copilot-mcp-scan')!();
    assert.equal(f.socket.registered, 3);
    assert.equal(f.logs.filter(line => /External Interactions/.test(line)).length, 1);

    // Once the user enables the permission, the next scan connects without another click.
    f.socket.allowed = true;
    f.intervals.get('easyeda-copilot-mcp-scan')!();
    f.socket.connect!();
    assert.equal(f.state.isRegistered, true);
    assert.equal(f.state.registerError, undefined);
    f.stop(false);
});

test('starting the scan from the menu without External Interactions shows a toast', () => {
    const f = fixture();
    f.start(false);
    f.stop(false);
    f.start(true);
    assert.equal(f.toasts.length, 1);
    assert.match(f.toasts[0], /External Interactions/);
    assert.equal(f.state.isConnecting, false);
    f.stop(false);
});
