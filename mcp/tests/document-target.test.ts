import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bridge } from '../src/bridge';
import { currentTarget, withTarget } from '../src/operations/cancellation';
import {
    currentAddressedDocument, documentRequestBody, documentUuidInput, EXPECTED_DOCUMENT_FIELD, findProjectDocument, pcbDocumentUuidInput,
    resolveDocumentUuid, takeDocumentInput, TARGET_DOCUMENT_FIELD,
} from '../src/operations/document-target';
import { captureTarget } from '../src/operations/target';
import { documentToolHandler, managedMutationHandler, pcbDocumentToolHandler } from '../src/tools/handler';

const extra = () => ({ signal: new AbortController().signal });

/** Mimics MeshBridge.requestEasyEda: body fields come from the async context. */
function fakeBridge(pin?: string) {
    const requests: Array<{ event: string; body: Record<string, unknown> }> = [];
    const bridge = {
        requests,
        async requestEasyEda(event: string, body: Record<string, unknown> = {}) {
            requests.push({ event, body: documentRequestBody(body, currentTarget()) });
            if (event === 'get-command-target') return { documentUuid: 'active-doc' };
            return { ok: true };
        },
        async listEasyEdaInstances() { return [{ instanceId: 'w1', projectName: 'p', connectedAt: 0, lastSeenAt: 0 }]; },
        async getSelectedEasyEdaInstance() { return undefined; },
        getSelectedEasyEdaInstanceId() { return undefined; },
        getPinnedDocumentUuid: () => pin,
        async getVersionWarning() { return undefined; },
    };
    return bridge as typeof bridge & Bridge;
}

test('request body is untouched without a target or addressed document', () => {
    const body = { a: 1 };
    assert.equal(documentRequestBody(body, undefined, undefined), body);
});

test('managed active-tab target only pins; addressed target also switches', () => {
    assert.deepEqual(documentRequestBody({}, { instanceId: 'w', documentUuid: 'd' }, 'ignored'), { [EXPECTED_DOCUMENT_FIELD]: 'd' });
    assert.deepEqual(documentRequestBody({}, { instanceId: 'w', documentUuid: 'd', addressDocument: true }),
        { [EXPECTED_DOCUMENT_FIELD]: 'd', [TARGET_DOCUMENT_FIELD]: 'd' });
    assert.deepEqual(documentRequestBody({}, undefined, 'page'), { [EXPECTED_DOCUMENT_FIELD]: 'page', [TARGET_DOCUMENT_FIELD]: 'page' });
});

test('explicit document_uuid beats the pin, which beats the active tab', () => {
    assert.equal(resolveDocumentUuid({ getPinnedDocumentUuid: () => 'pin' }, ' page '), 'page');
    assert.equal(resolveDocumentUuid({ getPinnedDocumentUuid: () => 'pin' }, undefined), 'pin');
    assert.equal(resolveDocumentUuid({}, undefined), undefined);
});

test('document_uuid is removed from tool input before the handler sees it', () => {
    const e = extra();
    assert.deepEqual(takeDocumentInput([{ a: 1, document_uuid: 'x' }, e]), { documentUuid: 'x', args: [{ a: 1 }, e] });
    const unchanged = [{ a: 1 }, e];
    assert.equal(takeDocumentInput(unchanged).args, unchanged);
    assert.equal(documentUuidInput().safeParse(undefined).success, true);
    assert.equal(documentUuidInput().safeParse('').success, false);
});

test('finds a page UUID anywhere in project info', () => {
    const info = { current_doc_uuid: 'x', project_data: [{ uuid: 'b', schematic: { uuid: 's', page: [{ uuid: 'p', name: 'CLK' }] } }] };
    assert.equal(findProjectDocument(info, 'p')?.name, 'CLK');
    assert.equal(findProjectDocument(info, 'x'), undefined);
});

test('documentToolHandler addresses every request of one call and strips the input', async () => {
    const bridge = fakeBridge();
    let seen: unknown;
    const handler = documentToolHandler(bridge, async (input: unknown) => {
        seen = input;
        await bridge.requestEasyEda('get-schematic');
        await bridge.requestEasyEda('get-other-page-signals');
        return { content: [] };
    });
    await handler({ flag: true, document_uuid: 'page-B' }, extra());
    assert.deepEqual(seen, { flag: true });
    assert.deepEqual(bridge.requests.map(r => r.body[TARGET_DOCUMENT_FIELD]), ['page-B', 'page-B']);
    assert.equal(currentAddressedDocument(), undefined);

    bridge.requests.length = 0;
    await handler({ flag: true }, extra());
    assert.deepEqual(bridge.requests.map(r => r.body), [{}, {}]);
});

test('managed mutation without document_uuid still reads the active tab once', async () => {
    const bridge = fakeBridge();
    const handler = managedMutationHandler(bridge, 'x', async () => {
        await bridge.requestEasyEda('annotate-designators', {});
        return { content: [{ type: 'text', text: '{}' }] };
    }, { addressable: true });
    await handler({}, extra());
    assert.deepEqual(bridge.requests.map(r => r.event), ['get-command-target', 'annotate-designators']);
    assert.deepEqual(bridge.requests[1].body, { [EXPECTED_DOCUMENT_FIELD]: 'active-doc' });
});

test('managed mutation with document_uuid or a pin skips the active-tab lookup', async () => {
    for (const [pin, input, expected] of [[undefined, { document_uuid: 'page-B' }, 'page-B'], ['pin', {}, 'pin']] as const) {
        const bridge = fakeBridge(pin);
        let seen: unknown;
        const handler = managedMutationHandler(bridge, 'x', async (args: unknown) => {
            seen = args;
            await bridge.requestEasyEda('assemble-circuit', {});
            return { content: [{ type: 'text', text: '{}' }] };
        }, { addressable: true });
        await handler({ ...input, mode: 'm' }, extra());
        assert.deepEqual(seen, { mode: 'm' });
        assert.deepEqual(bridge.requests.map(r => r.event), ['assemble-circuit']);
        assert.deepEqual(bridge.requests[0].body, { [EXPECTED_DOCUMENT_FIELD]: expected, [TARGET_DOCUMENT_FIELD]: expected });
    }
});

test('a managed PCB mutation (usePin: false) takes an explicit document_uuid and ignores the pin', async () => {
    for (const [input, events, expected] of [
        [{ document_uuid: 'pcb-A' }, ['edit-pcb'], { [EXPECTED_DOCUMENT_FIELD]: 'pcb-A', [TARGET_DOCUMENT_FIELD]: 'pcb-A' }],
        [{}, ['get-command-target', 'edit-pcb'], { [EXPECTED_DOCUMENT_FIELD]: 'active-doc' }],
    ] as const) {
        const bridge = fakeBridge('pinned-schematic-page');
        const handler = managedMutationHandler(bridge, 'x', async () => {
            await bridge.requestEasyEda('edit-pcb', {});
            return { content: [{ type: 'text', text: '{}' }] };
        }, { addressable: true, usePin: false });
        await handler(input, extra());
        assert.deepEqual(bridge.requests.map(r => r.event), events);
        assert.deepEqual(bridge.requests.at(-1)!.body, expected);
    }
    assert.match(String(pcbDocumentUuidInput('edit').description), /UUID of the PCB to edit/);
});

test('non-addressable managed tools ignore the pin', async () => {
    const bridge = fakeBridge('pin');
    const target = await withTarget(undefined, () => captureTarget(bridge));
    assert.deepEqual(target, { instanceId: 'w1', documentUuid: 'active-doc' });
});

test('pcbDocumentToolHandler addresses only an explicit document_uuid and ignores the pin', async () => {
    const bridge = fakeBridge('pinned-schematic-page');
    const handler = pcbDocumentToolHandler(bridge, async () => {
        await bridge.requestEasyEda('check-pcb-drc', { limit: 1 });
        return { content: [] };
    });
    await handler({ document_uuid: 'pcb-A' }, extra());
    assert.deepEqual(bridge.requests[0].body, { limit: 1, [EXPECTED_DOCUMENT_FIELD]: 'pcb-A', [TARGET_DOCUMENT_FIELD]: 'pcb-A' });
    bridge.requests.length = 0;
    await handler({}, extra());
    assert.deepEqual(bridge.requests[0].body, { limit: 1 });
    assert.equal(pcbDocumentUuidInput().safeParse(undefined).success, true);
    assert.match(String(pcbDocumentUuidInput().description), /not used/);
});
