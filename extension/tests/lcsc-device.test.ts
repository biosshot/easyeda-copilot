import assert from 'node:assert/strict';
import test from 'node:test';

const globals = globalThis as Record<string, unknown>;
const calls: unknown[] = [];
let devices: unknown = [];
globals.eda = {
    sys_Environment: { getEditorCurrentVersion: () => '3.2.206' },
    lib_Device: { getByLcscIds: async (ids: string[]) => { calls.push(ids); return devices; } },
};

test('an LCSC number resolves to its system-library device, or null', async () => {
    const { lcscDevice } = await import('../src/eda/search');
    devices = [{ uuid: 'd'.repeat(32), libraryUuid: 'e'.repeat(32), name: 'R 10k', supplierId: 'C123' }];
    assert.deepEqual(await lcscDevice('c123'), { uuid: 'd'.repeat(32), libraryUuid: 'e'.repeat(32), name: 'R 10k', supplierId: 'C123' });
    assert.deepEqual(calls, [['C123']]);
    devices = [];
    assert.equal(await lcscDevice('C123'), null);
    await assert.rejects(lcscDevice('LM358'), /lcsc must look like/);
});
