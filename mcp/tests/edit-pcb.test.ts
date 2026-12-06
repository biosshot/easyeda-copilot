import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Bridge } from '../src/bridge';
import { readEditPcbRequest, registerEditPcbTools } from '../src/tools/edit-pcb';

const OPS = ['track', 'via', 'polyline', 'delete', 'set_track', 'set_via', 'set_polyline', 'place'];

test('edit_pcb is listed as a destructive managed mutation with a schema per op', async () => {
    const server = new McpServer({ name: 'test', version: '0' });
    registerEditPcbTools(server, {} as Bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientTransport);
    try {
        const [tool] = (await client.listTools()).tools;
        assert.equal(tool.name, 'edit_pcb');
        assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
        assert.match(tool.description ?? '', /Runs as a managed operation/);
        assert.match(tool.description ?? '', /mm in the native PCB frame \(Y up\)/);
        assert.match(tool.description ?? '', /pcb-layout[\\/]edit-pcb\.md/);
        const props = tool.inputSchema.properties as Record<string, any>;
        assert.deepEqual(Object.keys(props).sort(), ['document_uuid', 'dry_run', 'file_path', 'ops']);
        assert.match(props.document_uuid.description, /pin_document pin is not used/);
        const variants = JSON.stringify(props.ops.items);
        for (const op of OPS) assert.ok(variants.includes(`"const":"${op}"`) || variants.includes(`"enum":["${op}"]`), op);
    } finally {
        await client.close();
        await server.close();
    }
});

test('requests come inline or from a file, never both', async () => {
    const inline = await readEditPcbRequest({ ops: [{ op: 'delete', ids: ['a1'] }], dry_run: true } as any);
    assert.deepEqual(inline, { ops: [{ op: 'delete', ids: ['a1'] }], dry_run: true });

    const dir = await mkdtemp(join(tmpdir(), 'edit-pcb-'));
    const arrayFile = join(dir, 'ops.json');
    await writeFile(arrayFile, JSON.stringify([{ op: 'polyline', layer: 'BOARD_OUTLINE', points: [[0, 0], [10, 0], [10, 10]], width: 0.1 }]));
    const fromArray = await readEditPcbRequest({ file_path: arrayFile, dry_run: false } as any);
    assert.deepEqual(fromArray.ops[0], { op: 'polyline', layer: 'BOARD_OUTLINE', points: [[0, 0], [10, 0], [10, 10]], width: 0.1, closed: false });

    const objectFile = join(dir, 'request.json');
    await writeFile(objectFile, JSON.stringify({ ops: [{ op: 'place', target: 'U1', side: 'bottom' }], dry_run: true }));
    assert.equal((await readEditPcbRequest({ file_path: objectFile, dry_run: false } as any)).dry_run, true);

    await assert.rejects(readEditPcbRequest({ file_path: arrayFile, ops: [{ op: 'delete', ids: ['a'] }], dry_run: false } as any), /either file_path or ops/);
    const badFile = join(dir, 'bad.json');
    await writeFile(badFile, JSON.stringify([{ op: 'via', net: 'GND', x: 0, y: 0, diameter: 0.3, drill: 0.4 }]));
    await assert.rejects(readEditPcbRequest({ file_path: badFile, dry_run: false } as any), /drill must be smaller/);
});
