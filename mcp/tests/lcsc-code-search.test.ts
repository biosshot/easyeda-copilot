import assert from 'node:assert/strict';
import test from 'node:test';
import { withLcscCodeFallback } from '../src/utils/lcsc-code-search';

const EMPTY = { bestComponent: null, components: [] as unknown[] };
const HIT = { bestComponent: { name: 'R 10k 0402', part_uuid: 'a'.repeat(32) } };

function deps(found = HIT as Record<string, unknown>, device: unknown = { uuid: 'a'.repeat(32), libraryUuid: '0819f05c4eef4c71ace90d822a990e87', supplierId: 'C123' }) {
    const calls: unknown[] = [];
    return {
        calls,
        search: async (input: unknown) => { calls.push(['search', input]); return found as typeof EMPTY; },
        lookup: async (code: string) => { calls.push(['lookup', code]); if (device instanceof Error) throw device; return device as never; },
    };
}

test('an empty keyword search for an LCSC number falls back to the device uuid', async () => {
    const d = deps();
    const result = await withLcscCodeFallback('c123', EMPTY, d);
    assert.equal(result.match, 'lcsc_code');
    assert.equal(result.lcsc, 'C123');
    assert.deepEqual(result.bestComponent, HIT.bestComponent);
    assert.deepEqual(d.calls, [['lookup', 'C123'], ['search', { part_uuid: 'a'.repeat(32), library_uuid: 'lcsc' }]]);
});

test('a device from another library is searched there', async () => {
    const d = deps(HIT, { uuid: 'b'.repeat(32), libraryUuid: 'c'.repeat(32) });
    await withLcscCodeFallback('C9', EMPTY, d);
    assert.deepEqual(d.calls[1], ['search', { part_uuid: { uuid: 'b'.repeat(32), libraryUuid: 'c'.repeat(32) }, library_uuid: 'c'.repeat(32) }]);
});

test('hits, non LCSC queries and part_uuid searches are left alone', async () => {
    const d = deps();
    assert.equal(await withLcscCodeFallback('C123', HIT as never, d), HIT);
    assert.equal(await withLcscCodeFallback('LM358', EMPTY, d), EMPTY);
    assert.equal(await withLcscCodeFallback(undefined, EMPTY, d), EMPTY);
    assert.deepEqual(d.calls, []);
});

test('no device, a failed lookup (no EasyEDA) or an empty second search give a hint', async () => {
    const none = await withLcscCodeFallback('C123', EMPTY, deps(HIT, null));
    assert.match(String(none.hint), /edit_schematic add \{ "lcsc": "C123" \}/);
    const offline = await withLcscCodeFallback('C123', EMPTY, deps(HIT, new Error('EasyEDA MCP interface is not connected.')));
    assert.match(String(offline.lcsc_lookup_error), /not connected/);
    assert.ok(offline.hint);
    const failing = deps();
    failing.search = async () => { throw new Error('device has no symbol'); };
    const searchFailed = await withLcscCodeFallback('C123', EMPTY, failing);
    assert.deepEqual([searchFailed.components, searchFailed.lcsc_lookup_error], [[], 'device has no symbol']);
    assert.ok(searchFailed.hint);
    const stillEmpty = await withLcscCodeFallback('C123', EMPTY, deps(EMPTY));
    assert.ok(stillEmpty.hint);
    assert.equal(stillEmpty.match, undefined);
});
