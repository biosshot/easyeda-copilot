import assert from 'node:assert/strict';
import test from 'node:test';
import { exportRoutingInput, hasBoardOutline, NO_BOARD_OUTLINE_MESSAGE } from '../src/eda/routing-input';

const OUTLINE = 11;
const reader = (items: unknown[] | Error) => ({
    getAll: async (_net?: string, layer?: number) => {
        if (items instanceof Error) throw items;
        assert.equal(layer, OUTLINE);
        return items;
    },
});

function deps(file: { text: string } | undefined, outline: boolean | undefined) {
    const calls = { exports: 0, ratlines: 0 };
    return {
        calls,
        deps: {
            getAutoRouteJsonFile: async () => {
                calls.exports++;
                return file ? { name: 'routing.json', size: file.text.length, type: 'application/json', text: async () => file.text } as unknown as File : undefined;
            },
            recalculateRatlines: async () => { calls.ratlines++; return true; },
            delay: async () => undefined,
            hasBoardOutline: async () => outline,
        },
    };
}

test('hasBoardOutline looks at every outline primitive type and degrades to unknown', async () => {
    assert.equal(await hasBoardOutline([reader([]), reader([]), reader([])], OUTLINE as never), false);
    assert.equal(await hasBoardOutline([reader([]), reader([{ id: 'outline' }])], OUTLINE as never), true);
    assert.equal(await hasBoardOutline([reader(new Error('api missing'))], OUTLINE as never), undefined);
});

test('a PCB without an outline gets a clear error after one export attempt', async () => {
    const { deps: d, calls } = deps(undefined, false);
    await assert.rejects(exportRoutingInput(d), { message: NO_BOARD_OUTLINE_MESSAGE });
    assert.deepEqual(calls, { exports: 1, ratlines: 0 });
});

test('a PCB with an outline goes on to the autoroute export', async () => {
    const { deps: d, calls } = deps({ text: '{"boardOutline":{}}' }, true);
    const result = await exportRoutingInput(d);
    assert.equal(result.text, '{"boardOutline":{}}');
    assert.equal(calls.exports, 1);
});

test('an export that works despite a missing-outline reading still succeeds', async () => {
    const { deps: d } = deps({ text: '{}' }, false);
    assert.equal((await exportRoutingInput(d)).text, '{}');
});

test('an unknown outline keeps the ratline retry and the old error', async () => {
    const { deps: d, calls } = deps(undefined, undefined);
    await assert.rejects(exportRoutingInput(d), /empty autoroute JSON file after 3 attempts/);
    assert.deepEqual(calls, { exports: 3, ratlines: 2 });
});
