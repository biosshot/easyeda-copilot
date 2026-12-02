import assert from 'node:assert/strict';
import test from 'node:test';
import { easyEdaPointToPlacement, easyEdaRotationToPlacement } from '../src/eda/pcb-existing-placement.ts';

test('converts EasyEDA y-up coordinates to placement y-down coordinates', () => {
    const origin = { x: 100, y: 50 };

    assert.deepEqual(easyEdaPointToPlacement({ x: 104, y: 58 }, origin), { x: 4, y: -8 });
    assert.deepEqual(easyEdaPointToPlacement({ x: 96, y: 43 }, origin), { x: -4, y: 7 });
    const precise = easyEdaPointToPlacement({ x: 104.26, y: 58.24 }, origin);
    assert.ok(Math.abs(precise.x - 4.26) < 1e-12);
    assert.ok(Math.abs(precise.y + 8.24) < 1e-12);
});

test('converts an asymmetric board outline with the same transform as components', () => {
    const origin = { x: 5, y: 4 };
    const board = [
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 6 },
        { x: 7, y: 8 },
        { x: 0, y: 8 },
    ];

    assert.deepEqual(board.map(point => easyEdaPointToPlacement(point, origin)), [
        { x: -5, y: 4 },
        { x: 5, y: 4 },
        { x: 5, y: -2 },
        { x: 2, y: -4 },
        { x: -5, y: -4 },
    ]);
    assert.deepEqual(easyEdaPointToPlacement({ x: 7, y: 7 }, origin), { x: 2, y: -3 });
});

test('converts EasyEDA component rotations to placement rotations', () => {
    assert.deepEqual(
        [0, 90, 180, 270].map(rotation => easyEdaRotationToPlacement(rotation, 'top')),
        [180, 90, 0, 270],
    );
    assert.deepEqual(
        [0, 90, 180, 270].map(rotation => easyEdaRotationToPlacement(rotation, 'bottom')),
        [0, 270, 180, 90],
    );
});

test('capture returns the outline center so assembly maps placement back onto the off-center board', async () => {
    const mil = (mm: number) => mm / 0.0254;
    const outline = [{ x: 0, y: 0 }, { x: 35, y: 0 }, { x: 35, y: 20 }, { x: 0, y: 20 }];
    const parts = [
        { designator: 'U1', x: 5, y: 15, rotation: 90, layer: 1 },
        { designator: 'C1', x: 30.5, y: 4.25, rotation: 0, layer: 2 },
    ];
    Object.assign(globalThis, {
        EDMT_EditorDocumentType: { PCB: 3 },
        EPCB_LayerId: { TOP: 1, BOTTOM: 2, BOARD_OUTLINE: 11 },
        eda: {
            sys_Environment: { getEditorCurrentVersion: () => '3.2.209' },
            dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3 }) },
            pcb_PrimitivePolyline: { getAll: async () => [{ getState_Layer: () => 11, getState_Polygon: () => ({
                getSource: () => [mil(0), mil(0), 'L', ...outline.slice(1).flatMap(point => [mil(point.x), mil(point.y)])],
            }) }] },
            pcb_PrimitiveComponent: { getAll: async () => parts.map(part => ({
                getState_Designator: () => part.designator, getState_Layer: () => part.layer,
                getState_X: () => mil(part.x), getState_Y: () => mil(part.y), getState_Rotation: () => part.rotation,
            })) },
        },
    });
    const { getPcbExistingPlacement } = await import('../src/eda/pcb.ts');
    const placement = await getPcbExistingPlacement();
    assert.ok(placement);
    assert.deepEqual(placement.origin, { x: 17.5, y: 10 });
    assert.deepEqual(placement.board.polygon, [
        { x: -17.5, y: 10 }, { x: 17.5, y: 10 }, { x: 17.5, y: -10 }, { x: -17.5, y: -10 },
    ]);

    // Assembly inverse: the backend negates Y and the MCP adds the captured origin.
    const toEasyEda = (point: { x: number; y: number }) => ({ x: point.x + placement.origin.x, y: placement.origin.y - point.y });
    assert.deepEqual(placement.board.polygon.map(toEasyEda), outline);
    assert.deepEqual(placement.components.map(component => ({ designator: component.designator, ...toEasyEda(component) })),
        parts.map(({ designator, x, y }) => ({ designator, x, y })));
});
