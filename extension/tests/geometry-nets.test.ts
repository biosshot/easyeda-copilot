import assert from 'node:assert/strict';
import test from 'node:test';
import { geometryPinNets } from '../src/eda/geometry-nets';

const pin = (ref: string, x: number, y: number) => ({ ref, x, y });

test('wires give pins one net per island; names come from flags and wire labels; nothing joins without a wire', () => {
    const { pins, warnings } = geometryPinNets({
        pins: [
            pin('R1.1', 0, 0), pin('R1.2', 40, 0), pin('R2.1', 100, 0), pin('R2.2', 140, 0),
            pin('C1.1', 70, -40), pin('C1.2', 70, -80), pin('U1.1', 300, 0), pin('U1.2', 400, 0), pin('U1.3', 500, 0), pin('D1.1', 60, 20), pin('TP1.1', 160, 0),
        ],
        wires: [
            // R1.2 to R2.1, with C1.1 joined by a T: its wire ends on the middle of the first.
            { points: [[40, 0], [100, 0]] },
            { points: [[70, -40], [70, 0]] },
            // The dot left under a ground flag on C1.2.
            { points: [[70, -80], [70, -80]] },
            // Two islands with the same label are one net. TP1.1 and the MID flag at (50, 0) sit inside a segment, with
            // no vertex there: EasyEDA connects only at wire vertices, so neither joins.
            { points: [[140, 0], [180, 0]], net: 'OUT' },
            { points: [[500, 0], [500, 40]], net: 'OUT' },
            // A wire crossing another without a vertex there does not join it.
            { points: [[60, 20], [60, -20]] },
        ],
        symbols: [
            { net: 'GND', x: 70, y: -80 },
            // A flag drawn straight onto R1.1, no wire under it.
            { net: 'VCC', x: 0, y: 0 },
            // A flag on U1.1 through a zero-length wire would join; this one sits next to the pin.
            { net: 'VCC', x: 300, y: 10 },
            { net: 'MID', x: 50, y: 0 },
        ],
    });
    assert.deepEqual(Object.fromEntries(pins), {
        'R1.2': '$geo1', 'R2.1': '$geo1', 'C1.1': '$geo1', 'C1.2': 'GND', 'R2.2': 'OUT', 'U1.3': 'OUT', 'D1.1': '$geo2',
    });
    assert.deepEqual(warnings, []);
});

test('an island with two names keeps the first in order and says so; the prefix names unnamed islands', () => {
    const { pins, warnings } = geometryPinNets({
        pins: [pin('R1.1', 0, 0), pin('R2.1', 50, 50)],
        wires: [{ points: [[0, 0], [20, 0], [20, 40]], net: 'B' }, { points: [[50, 50], [60, 50]] }],
        symbols: [{ net: 'A', x: 20, y: 40 }],
    }, '$geo2_');
    assert.deepEqual(Object.fromEntries(pins), { 'R1.1': 'A', 'R2.1': '$geo2_1' });
    assert.deepEqual(warnings, ['wires joined by geometry carry the names A, B; A is used']);
});
