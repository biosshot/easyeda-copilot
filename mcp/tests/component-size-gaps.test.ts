import assert from 'node:assert/strict';
import test from 'node:test';
import { componentSizeGaps, formatComponentSizeGaps, NO_FOOTPRINT_HINT, UNRESOLVED_SIZE_HINT } from '../src/tools/pcb/component-size-gaps';

const part = (designator: string, footprint_uuid?: string) => ({ designator, value: 'x', pins: [], part_uuid: null, footprint_uuid });
const circuit = { components: [part('R1', 'fp-0a1'), part('U1', 'fp-0b2'), part('J1')] };
const report = { components: [{ designator: 'R1', width: 1, height: 0.5 }] };

test('requested designators: unsized parts are unresolved and unknown ones are not in the schematic', () => {
    const gaps = componentSizeGaps(circuit, { designators: ['r1', 'U1', 'X9'] }, report);
    assert.deepEqual(gaps, { unresolved: [{ designator: 'U1', footprint_uuid: 'fp-0b2' }], notFound: ['X9'] });
    assert.deepEqual(formatComponentSizeGaps(gaps), [
        'unresolved: U1 (footprint_uuid fp-0b2)',
        'not_in_schematic: X9',
        `unresolved_hint: ${UNRESOLVED_SIZE_HINT}`,
    ]);
});

test('includeAll or no designators checks every schematic component', () => {
    for (const query of [{ includeAll: true, designators: ['R1'] }, {}, { designators: [] }]) {
        const gaps = componentSizeGaps(circuit, query, report);
        assert.deepEqual(gaps.unresolved.map(item => item.designator), ['U1', 'J1']);
        assert.deepEqual(gaps.notFound, []);
    }
    assert.deepEqual(formatComponentSizeGaps(componentSizeGaps(circuit, {}, report)), [
        'unresolved: U1 (footprint_uuid fp-0b2)',
        'unresolved: J1 (footprint_uuid none)',
        `unresolved_hint: ${UNRESOLVED_SIZE_HINT}`,
        `unresolved_hint: ${NO_FOOTPRINT_HINT}`,
    ]);
});

test('nothing is added when every component was sized', () => {
    const all = { components: circuit.components.map(c => ({ designator: c.designator })) };
    assert.deepEqual(formatComponentSizeGaps(componentSizeGaps(circuit, {}, all)), []);
    // A report without a component list cannot show what was left out: no part is claimed unresolved.
    assert.deepEqual(formatComponentSizeGaps(componentSizeGaps(circuit, {}, undefined)), []);
    assert.deepEqual(componentSizeGaps(circuit, { designators: ['X9'] }, {}), { unresolved: [], notFound: ['X9'] });
});
