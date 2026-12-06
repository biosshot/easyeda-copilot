import assert from 'node:assert/strict';
import test from 'node:test';
import {
    ROUTING_DRC_TIMEOUT_MS,
    routingDrcTimeoutMs,
    runRoutingTransaction,
    summarizeRoutingDrc,
    type RoutingTransactionSteps,
} from '../src/eda/routing-transaction';

type Calls = string[];

function steps(calls: Calls, overrides: Partial<RoutingTransactionSteps> = {}): RoutingTransactionSteps {
    return {
        saveCheckpoint: async () => { calls.push('checkpoint'); return 'cp-1'; },
        applyCopper: async () => { calls.push('copper'); return { segmentsDropped: 2, footprintViasSkipped: ['abcde1'], clearedCounts: { tracks: 5, vias: 0 } }; },
        sync: async () => { calls.push('sync'); },
        drc: async () => { calls.push('drc'); return []; },
        rollback: async checkpointId => { calls.push(`rollback:${checkpointId}`); return { rollback: 'restored', checkpointId }; },
        step: action => action(),
        isAborted: () => false,
        refusedError: error => new Error(`refused: ${String(error)}`),
        ...overrides,
    };
}

test('a DRC throw after applied copper keeps the copper and reports verification unavailable', async () => {
    const calls: Calls = [];
    const result = await runRoutingTransaction(steps(calls, {
        drc: async () => { calls.push('drc'); throw new Error('Error: undefined'); },
    }));
    assert.deepEqual(calls, ['checkpoint', 'copper', 'sync', 'drc']);
    assert.equal(result.applied, true);
    assert.equal(result.nativeVerification, 'unavailable');
    assert.equal(result.drcError, 'Error: undefined');
    assert.equal(result.segmentsDropped, 2);
    assert.deepEqual(result.footprintViasSkipped, ['abcde1']);
    assert.deepEqual(result.cleared, { tracks: 5, vias: 0 }, 'the cleanup counts reach the result');
});

test('a copper failure rolls the transaction back and skips DRC', async () => {
    const calls: Calls = [];
    await assert.rejects(
        runRoutingTransaction(steps(calls, {
            applyCopper: async () => { calls.push('copper'); throw new Error('create failed'); },
        })),
        /Routing transaction board application failed: create failed; routing transaction rolled back/,
    );
    assert.deepEqual(calls, ['checkpoint', 'copper', 'rollback:cp-1']);
});

test('a sync failure rolls back; a refused rollback keeps its structured error', async () => {
    const calls: Calls = [];
    await assert.rejects(
        runRoutingTransaction(steps(calls, {
            sync: async () => { throw new Error('save failed'); },
            rollback: async checkpointId => ({ rollback: 'refused', checkpointId, reason: 'changed' }),
        })),
        /^Error: refused: Error: Routing transaction document synchronization failed: save failed$/,
    );
});

test('a DRC that never settles times out without rollback', async () => {
    const calls: Calls = [];
    const result = await runRoutingTransaction(steps(calls, {
        drc: () => new Promise(() => undefined),
        drcTimeoutMs: 20,
    }));
    assert.equal(result.nativeVerification, 'unavailable');
    assert.match(result.drcError ?? '', /native DRC did not finish/);
    assert.ok(!calls.some(call => call.startsWith('rollback')));
});

test('an aborted DRC still surfaces the abort', async () => {
    let aborted = false;
    await assert.rejects(
        runRoutingTransaction(steps([], {
            drc: async () => { aborted = true; throw new Error('aborted'); },
            isAborted: () => aborted,
        })),
        /aborted/,
    );
});

test('DRC rows give failed, an empty report gives passed', async () => {
    const failed = await runRoutingTransaction(steps([], {
        drc: async () => [{ name: 'Clearance', violation_count: 1, list: [{ name: 'NET_A', violation_count: 1, list: [{ message: 'x' }] }] }],
    }));
    assert.equal(failed.nativeVerification, 'failed');
    const passed = await runRoutingTransaction(steps([]));
    assert.equal(passed.nativeVerification, 'passed');
    assert.equal(passed.drcError, undefined);
});

test('the DRC wait is cut to what is left of the command deadline', () => {
    assert.equal(routingDrcTimeoutMs({}), ROUTING_DRC_TIMEOUT_MS);
    assert.equal(routingDrcTimeoutMs({ deadlineAt: 1_000_000, now: () => 1_000_000 - 50_000 }), 40_000);
    assert.equal(routingDrcTimeoutMs({ deadlineAt: 1_000_000, now: () => 1_000_000 - 5_000 }), 0);
});

test('no DRC is started when the command budget is used up', async () => {
    const calls: Calls = [];
    const result = await runRoutingTransaction(steps(calls, { deadlineAt: Date.now() + 1000 }));
    assert.deepEqual(calls, ['checkpoint', 'copper', 'sync']);
    assert.equal(result.nativeVerification, 'unavailable');
    assert.match(result.drcError ?? '', /no time left/);
});

test('a rolled-back routing error names a restore mismatch', async () => {
    await assert.rejects(
        runRoutingTransaction(steps([], {
            applyCopper: async () => { throw new Error('create failed'); },
            rollback: async checkpointId => ({
                rollback: 'restored', checkpointId,
                restore_mismatch: { differing: 1, sample: ['RULE_SELECTOR:["RULE_SELECTOR",["REGION","a1"]]'], region_rule_fields: [{ record: 'RULE_SELECTOR:["RULE_SELECTOR",["REGION","a1"]]', field: 'ruleKeyValue' }] },
            }),
        })),
        /rolled back; restore_mismatch: 1 record\(s\) differ .*region rule fields lost or changed: RULE_SELECTOR:.*\["REGION","a1"\]\] ruleKeyValue/,
    );
});

test('a rolled-back routing error says whether lost region rules were written back', async () => {
    await assert.rejects(
        runRoutingTransaction(steps([], {
            applyCopper: async () => { throw new Error('create failed'); },
            rollback: async checkpointId => ({
                rollback: 'restored', checkpointId,
                region_rules_reapplied: { reapplied: true, fixed: [{ record: 'RULE_SELECTOR:["RULE_SELECTOR",["REGION","a1"]]', field: 'ruleKeyValue' }], still_differing: 0 },
            }),
        })),
        /routing transaction rolled back; region_rules_reapplied: yes, 1 region rule field\(s\) back, 0 still differ$/,
    );
});

test('a rolled-back routing error says when the restore could not be read back', async () => {
    await assert.rejects(
        runRoutingTransaction(steps([], {
            applyCopper: async () => { throw new Error('create failed'); },
            rollback: async checkpointId => ({ rollback: 'restored', checkpointId, restore_check_error: 'source read failed' }),
        })),
        /routing transaction rolled back; restore_check_error: source read failed$/,
    );
});

const twoCategories = [
    {
        name: 'Clearance', violation_count: 2, truncated: true as const,
        list: [{
            name: 'Track to Pad', violation_count: 2, truncated: true as const,
            list: [{ message: 'too close', obj1: '(SIG_P):Track', obj2: '(NET_B) R1:1', rule_name: 'copperThickness1oz' }],
        }],
    },
    {
        name: 'Connection', violation_count: 1,
        list: [{ name: 'NET_A', violation_count: 1, list: [{ message: 'not connected', layer: 'Top Layer' }] }],
    },
];

test('the DRC summary counts every row by category and lists rows for scope nets', async () => {
    const result = await runRoutingTransaction(steps([], { drc: async () => twoCategories, scopeNets: ['SIG_P', 'NET_A'] }));
    assert.equal(result.nativeVerification, 'failed');
    assert.deepEqual(result.drcSummary, {
        violation_count: 3,
        by_category: { Clearance: 2, Connection: 1 },
        scope_rows: [
            { category: 'Clearance', group: 'Track to Pad', message: 'too close', obj1: '(SIG_P):Track', obj2: '(NET_B) R1:1', rule_name: 'copperThickness1oz' },
            { category: 'Connection', group: 'NET_A', message: 'not connected', layer: 'Top Layer' },
        ],
    });
});

test('rows of other nets are counted but not listed, and the list is bounded', () => {
    assert.deepEqual(summarizeRoutingDrc(twoCategories, ['NET_C']).scope_rows, []);
    assert.equal(summarizeRoutingDrc(twoCategories, ['NET_B']).scope_rows.length, 1);
    assert.equal(summarizeRoutingDrc(twoCategories, ['SIG']).scope_rows.length, 0, 'net names match exactly');
    const many = [{ name: 'Clearance', list: [{ name: 'NET_A', list: Array.from({ length: 15 }, () => ({ message: 'x' })) }] }];
    const summary = summarizeRoutingDrc(many, ['NET_A'], 10);
    assert.equal(summary.violation_count, 15, 'falls back to list length without violation_count');
    assert.equal(summary.scope_rows.length, 10);
    assert.equal(summary.scope_rows_omitted, 5);
});

test('a clean board passes with a zero summary; unavailable DRC has none', async () => {
    const passed = await runRoutingTransaction(steps([], { scopeNets: ['NET_A'] }));
    assert.deepEqual(passed.drcSummary, { violation_count: 0, by_category: {}, scope_rows: [] });
    const unavailable = await runRoutingTransaction(steps([], { drc: async () => { throw new Error('x'); } }));
    assert.equal(unavailable.drcSummary, undefined);
});
