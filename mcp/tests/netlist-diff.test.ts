import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Bridge } from '../src/bridge';
import { registerCircuitTools } from '../src/tools/circuit';
import { diffNetlists, readNetlistDigest } from '../src/utils/netlist-diff';
import { schematicRequest } from '../src/utils/schematic-request';
import { digestEasyedaNetlist, type ProjectNetlist } from '../../shared/netlist';

/** Synthetic EasyEDA-format export: parts as { designator: { pin: net } }, '' for a pin on no net. */
function exportOf(parts: Record<string, Record<string, string>>, props: Record<string, Record<string, string>> = {}) {
    return { components: Object.fromEntries(Object.entries(parts).map(([designator, pins], i) => [`k${i}`, {
        props: { Designator: designator, ...props[designator] },
        pinInfoMap: Object.fromEntries(Object.entries(pins).map(([number, net]) => [number, { number, name: '', net }])),
    }])) };
}
const digest = (parts: Record<string, Record<string, string>>, props?: Record<string, Record<string, string>>) =>
    digestEasyedaNetlist(exportOf(parts, props));

const BASE = {
    R1: { 1: 'NET_A', 2: '$1N3' },
    R2: { 1: '$1N3', 2: 'GND' },
    C1: { 1: 'NET_A', 2: 'GND' },
    U1: { 1: '', 2: '', 3: 'GND' },
};

test('identical netlists, renumbered auto nets and two unconnected pins are no change', () => {
    assert.equal(diffNetlists(digest(BASE), digest(BASE)).unchanged, true);
    const renumbered = digest({ ...BASE, R1: { 1: 'NET_A', 2: '$2N9' }, R2: { 1: '$2N9', 2: 'GND' } });
    const diff = diffNetlists(digest(BASE), renumbered);
    assert.equal(diff.unchanged, true);
    // U1.1 and U1.2 both have net '': each is its own net, never one shared net.
    const joined = diffNetlists(digest(BASE), digest({ ...BASE, U1: { 1: 'SIG_X', 2: 'SIG_X', 3: 'GND' } }));
    assert.equal(joined.unchanged, false);
    assert.deepEqual(joined.pin_moves.map(m => [m.before, m.after, m.pins]), [[null, 'SIG_X', ['U1.1', 'U1.2']]]);
});

test('a lone pin between no net and a named net is a change; to an automatic net it is not', () => {
    const labelled = { ...BASE, U1: { 1: 'SIG_EXT', 2: '', 3: 'GND' } };
    const given = diffNetlists(digest(BASE), digest(labelled));
    assert.equal(given.unchanged, false);
    assert.deepEqual(given.pin_moves.map(m => [m.before, m.after, m.pins]), [[null, 'SIG_EXT', ['U1.1']]]);
    const taken = diffNetlists(digest(labelled), digest(BASE));
    assert.deepEqual(taken.pin_moves.map(m => [m.before, m.after, m.pins]), [['SIG_EXT', null, ['U1.1']]]);
    assert.deepEqual(taken.renamed_nets, []);
    assert.equal(diffNetlists(digest(BASE), digest({ ...BASE, U1: { 1: '$9N1', 2: '', 3: 'GND' } })).unchanged, true);
});

test('a named rename is a change; a moved pin shows where it left and joined', () => {
    const renamed = diffNetlists(digest(BASE), digest({ ...BASE, R1: { 1: 'NET_B', 2: '$1N3' }, C1: { 1: 'NET_B', 2: 'GND' } }));
    assert.deepEqual(renamed.renamed_nets, [{ before: 'NET_A', after: 'NET_B', pins: 2 }]);
    assert.deepEqual(renamed.pin_moves, []);

    const moved = diffNetlists(digest(BASE), digest({ ...BASE, C1: { 1: '$1N3', 2: 'GND' } }));
    assert.deepEqual(moved.pin_moves, [{ before: 'NET_A', after: '$1N3', pins: ['C1.1'], was_with: ['R1.1'], now_with: ['R1.2', 'R2.1'] }]);
    assert.equal(moved.summary.pin_moves, 1);
});

test('an added part is reported once, not as a change of every pin on the nets it joins', () => {
    const after = digest({ ...BASE, C9: { 1: 'NET_A', 2: 'GND' } }, { C9: { Value: '100n', 'Supplier Part': 'C1' } });
    const diff = diffNetlists(digest(BASE), after);
    assert.deepEqual(diff.parts_added, [{ designator: 'C9', pins: { 1: 'NET_A', 2: 'GND' } }]);
    assert.deepEqual(diff.pin_moves, []);
    assert.deepEqual(diffNetlists(after, digest(BASE)).parts_removed, ['C9']);
});

test('property changes and pins that appear or vanish on a kept part', () => {
    const before = digest(BASE, { R1: { Value: '10k', FootprintName: 'R0402' } });
    const after = digest({ ...BASE, R1: { 1: 'NET_A', 2: '$1N3', 3: '' } }, { R1: { Value: '4k7', FootprintName: 'R0402' } });
    const diff = diffNetlists(before, after);
    assert.deepEqual(diff.prop_changes, [{ designator: 'R1', field: 'value', before: '10k', after: '4k7' }]);
    assert.deepEqual(diff.pins_added, ['R1.3']);
});

test('allow lists move expected rows into allowed', () => {
    const after = digest({ ...BASE, C1: { 1: '$1N3', 2: 'GND' }, R2: { 1: '$1N3', 2: '' }, C9: { 1: 'GND' } });
    const diff = diffNetlists(digest(BASE), after, { allow_pins: ['C1.1'], allow_parts: ['C9'] });
    assert.deepEqual(diff.allowed.pin_moves.map(m => m.pins), [['C1.1']]);
    assert.deepEqual(diff.allowed.parts_added.map(p => p.designator), ['C9']);
    assert.deepEqual(diff.pin_moves.map(m => [m.before, m.after, m.pins]), [['GND', null, ['R2.2']]]);
    assert.equal(diff.summary.allowed, 2);
    assert.equal(diff.unchanged, false);
});

test('saved digests are validated', () => {
    const d = digest(BASE);
    assert.deepEqual(readNetlistDigest({ netlist: d }), d);
    assert.throws(() => readNetlistDigest({ parts: {} }, 'old.json'), /old\.json is not a get_schematic netlist digest/);
    assert.throws(() => readNetlistDigest({ version: 1, parts: { R1: {} } }), /part R1 has no pins/);
});

test('get_schematic netlist mode: options, save and compare_to', async () => {
    assert.deepEqual(schematicRequest({ netlist: true }), { kind: 'project-netlist', event: 'get-project-netlist' });
    assert.throws(() => schematicRequest({ netlist: true, include_geometry: true }), /does not combine/);
    assert.throws(() => schematicRequest({ netlist: true, get_full_schematic: true }), /does not combine/);
    assert.throws(() => schematicRequest({ compare_to: 'x.json' }), /compare_to needs netlist: true/);

    let current: ProjectNetlist = digest(BASE);
    const requests: string[] = [];
    const bridge = {
        getVersionWarning: async () => undefined,
        requestEasyEda: async (event: string) => { requests.push(event); return current; },
    } as unknown as Bridge;
    type Handler = (args: unknown, extra: { signal: AbortSignal }) => Promise<{ content: { text: string }[] }>;
    let tool: { schema: { parse(v: unknown): unknown }; handler: Handler } | undefined;
    registerCircuitTools({ registerTool: (name: string, def: { inputSchema: { parse(v: unknown): unknown } }, handler: Handler) => {
        if (name === 'get_schematic') tool = { schema: def.inputSchema, handler };
    } } as never, bridge);
    const call = async (args: unknown) => JSON.parse((await tool!.handler(tool!.schema.parse(args), { signal: new AbortController().signal })).content[0].text);

    const first = await call({ netlist: true, save: true });
    assert.deepEqual([first.netlist, first.parts, first.pins], [undefined, 4, 9]);
    assert.deepEqual(JSON.parse(await readFile(first.saved_to, 'utf8')), current);
    assert.deepEqual((await call({ netlist: true })).netlist, current);
    requests.length = 0;
    current = digest({ ...BASE, C1: { 1: '$1N3', 2: 'GND' } });
    const second = await call({ netlist: true, compare_to: first.saved_to });
    assert.equal(second.diff.summary.pin_moves, 1);
    assert.equal(second.netlist, undefined);
    assert.deepEqual(requests, ['get-project-netlist']);

    // A digest far over the 8 KiB inline budget still shows saved_to in the response.
    current = digest(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`R${i + 1}`, { 1: `NET_${i}`, 2: 'GND' }])));
    const big = await call({ netlist: true, save: true });
    assert.equal(big.parts, 300);
    assert.deepEqual(JSON.parse(await readFile(big.saved_to, 'utf8')), current);
    requests.length = 0;

    const dir = await mkdtemp(join(tmpdir(), 'netlist-diff-'));
    const bad = join(dir, 'bad.json');
    await writeFile(bad, JSON.stringify({ components: [] }));
    await assert.rejects(call({ netlist: true, compare_to: bad }), /not a get_schematic netlist digest/);
    assert.equal(requests.length, 0, 'a bad compare_to fails before EasyEDA is asked');
});
