import assert from 'node:assert/strict';
import test from 'node:test';
import { getPcbStackLayers, stackLayerWarnings, TRANSPARENT_LAYERS_WARNING } from '../src/eda/pcb-stack-layers.ts';

const globals = globalThis as typeof globalThis & { eda: unknown; EPCB_LayerId: unknown; EPCB_LayerType: unknown };
globals.EPCB_LayerId = { 1: 'TOP', 2: 'BOTTOM', 12: 'MULTI', 47: 'HOLE', 15: 'INNER_1' };
globals.EPCB_LayerType = { SIGNAL: 'SIGNAL' };

const layer = (id: number, inactiveTransparency: number, type = 'SIGNAL') => ({
    id, name: `L${id}`, type, layerStatus: 1, locked: false, inactiveTransparency,
});

function useLayers(layers: ReturnType<typeof layer>[]) {
    globals.eda = { pcb_Layer: { getAllLayers: async () => layers, getTheNumberOfCopperLayers: async () => 4 } };
}

test('every layer at 100 % inactive transparency gives one warning with the fix', async () => {
    useLayers([layer(1, 100), layer(2, 100), layer(15, 100), layer(12, 100, 'OTHER'), layer(47, 100, 'OTHER')]);
    const result = await getPcbStackLayers();
    assert.deepEqual(result.warnings, [TRANSPARENT_LAYERS_WARNING]);
    assert.match(TRANSPARENT_LAYERS_WARNING, /setInactiveLayerTransparency\(0\)/);
    assert.deepEqual(result.layers.map(l => [l.layer, l.inactive_transparency]), [['TOP', 100], ['BOTTOM', 100], ['INNER_1', 100]]);
    assert.equal(result.copperLayerCount, 4);
});

test('opaque layers give no warning; a transparent multi-layer or hole layer alone does', async () => {
    useLayers([layer(1, 0), layer(2, 0), layer(12, 0, 'OTHER'), layer(47, 0, 'OTHER')]);
    assert.equal('warnings' in await getPcbStackLayers(), false);
    assert.deepEqual(stackLayerWarnings([layer(1, 0), layer(12, 100, 'OTHER')]), [TRANSPARENT_LAYERS_WARNING]);
    assert.deepEqual(stackLayerWarnings([layer(1, 50), layer(47, 100, 'OTHER')]), [TRANSPARENT_LAYERS_WARNING]);
    assert.deepEqual(stackLayerWarnings([layer(1, 100), layer(12, 30, 'OTHER')]), []);
    assert.deepEqual(stackLayerWarnings([]), []);
});
