import assert from 'node:assert/strict';
import test from 'node:test';

type Fixture = { id: string; net?: string; layer?: number };

const fixtures: Record<string, Fixture[]> = {
    pcb_PrimitiveLine: [{ id: 'gnd-track', net: 'GND', layer: 1 }],
    pcb_PrimitiveArc: [],
    pcb_PrimitivePolyline: [{ id: 'silk-polyline', layer: 3 }, { id: 'outline', layer: 11 }],
    // A FOLLOW_REGION_RULE region on TOP: a rule area, not copper.
    pcb_PrimitiveRegion: [{ id: 'rule-region', layer: 1 }],
    pcb_PrimitivePour: [{ id: 'gnd-pour', net: 'GND', layer: 1 }],
    pcb_PrimitiveFill: [{ id: 'silk-fill', layer: 3 }, { id: 'gnd-multi-fill', net: 'GND', layer: 12 }],
    pcb_PrimitiveVia: [{ id: 'sig-via', net: 'SIG' }],
};
let live = new Map<string, Fixture[]>();

function primitiveApi(name: string) {
    return {
        getAllPrimitiveId: async () => live.get(name)!.map(item => item.id),
        getAll: async () => live.get(name)!.map(item => ({
            getState_PrimitiveId: () => item.id,
            getState_Net: () => item.net,
            // EasyEDA vias have no layer getter.
            ...(item.layer === undefined ? {} : { getState_Layer: () => item.layer }),
        })),
        delete: async (ids: string[]) => {
            live.set(name, live.get(name)!.filter(item => !ids.includes(item.id)));
            return true;
        },
    };
}

Object.assign(globalThis, {
    EPCB_LayerId: { TOP: 1, BOTTOM: 2, TOP_SILKSCREEN: 3, BOARD_OUTLINE: 11, MULTI: 12, INNER_1: 15, INNER_30: 44 },
    ESYS_LogType: { WARNING: 'warning' },
    ESYS_ToastMessageType: { WARNING: 'warning' },
    eda: {
        sys_Environment: { getEditorCurrentVersion: () => '3.2.209' },
        sys_Log: { add() {} },
        sys_Message: { showToastMessage() {} },
        pcb_Layer: { getTheNumberOfCopperLayers: async () => 2 },
        pcb_Document: { startCalculatingRatline: async () => true },
        ...Object.fromEntries(Object.keys(fixtures).map(name => [name, primitiveApi(name)])),
        // The via cleanup reads component IDs to keep footprint vias; this board has none.
        pcb_PrimitiveComponent: { getAllPrimitiveId: async () => [] },
    },
});

async function clearAndList(nets: 'all' | string[]) {
    live = new Map(Object.entries(fixtures).map(([name, items]) => [name, [...items]]));
    const { applyRoutingCopper } = await import('../src/eda/pcb-assemble.ts');
    await applyRoutingCopper({ clearRouting: { tracks: nets, vias: nets, zones: nets }, tracks: [], vias: [], zones: [] });
    return [...live.values()].flat().map(item => item.id).sort();
}

test('clearRouting with all nets deletes only copper tracks, vias and zones', async () => {
    assert.deepEqual(await clearAndList('all'), ['outline', 'rule-region', 'silk-fill', 'silk-polyline']);
});

test('clearRouting with selected nets keeps other nets and non-copper objects', async () => {
    assert.deepEqual(await clearAndList(['GND']), ['outline', 'rule-region', 'sig-via', 'silk-fill', 'silk-polyline']);
});
