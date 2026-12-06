import test from 'node:test';
import assert from 'node:assert/strict';

test('Allegro netlist identifies signals with pins on another schematic page', async () => {
    (globalThis as any).eda = { sys_Environment: { getEditorCurrentVersion: () => '3.0.0' } };
    const { signalsOnOtherPages } = await import('../src/eda/schematic');
    const netlist = `$NETS
RESET ; U1.1 R2.1
LOCAL ; U1.2 R1.1
GND ; U1.3 R2.2
NC ; U1.4 R2.3
$END`;
    const currentPage = new Set(['U1.1', 'U1.2', 'R1.1', 'U1.3', 'U1.4']);
    assert.deepEqual(signalsOnOtherPages(netlist, currentPage), ['RESET', 'GND']);
    assert.deepEqual(signalsOnOtherPages(netlist, new Set()), ['RESET', 'LOCAL', 'GND']);
});

test('EasyEDA-format netlist: units merge by designator, a pin on no net stays its own, the page filter matches Allegro', async () => {
    (globalThis as any).eda = { sys_Environment: { getEditorCurrentVersion: () => '3.0.0' } };
    const { digestEasyedaNetlist, pinNetsOf } = await import('../../shared/netlist');
    const { pinNetMap } = await import('../src/eda/schematic');
    const netlist = digestEasyedaNetlist({ components: {
        g1: { props: { Designator: 'U1', 'Supplier Part': 'C1', FootprintName: 'SOIC-8', Footprint: 'f'.repeat(32) },
            pinInfoMap: { 1: { number: '1', net: 'SIG_A' }, 2: { number: '2', net: '' } } },
        g2: { props: { Designator: 'U1' }, pinInfoMap: { 7: { number: '7', net: 'SIG_B' }, 2: { number: '2', net: 'OTHER' } } },
        g3: { props: {}, pinInfoMap: {} },
    } });
    assert.deepEqual(netlist.parts.U1.pins, { 1: 'SIG_A', 2: null, 7: 'SIG_B' });
    assert.equal(netlist.parts.U1.supplier_part, 'C1');
    assert.equal(netlist.parts.U1.footprint, 'SOIC-8');
    assert.match(netlist.warnings!.join('\n'), /U1\.2 is listed twice/);
    assert.match(netlist.warnings!.join('\n'), /1 component\(s\) without a designator/);
    assert.deepEqual([...pinNetsOf(netlist)], [['U1.1', 'SIG_A'], ['U1.2', ''], ['U1.7', 'SIG_B']]);
    const filtered = pinNetMap({ format: 'easyeda', netlist, reasons: [] }, new Set(['SIG_A']));
    assert.deepEqual([...filtered], [['U1.1', 'SIG_A'], ['U1.2', '']]);
    assert.throws(() => digestEasyedaNetlist('[]'), /not an EasyEDA netlist/);
});
