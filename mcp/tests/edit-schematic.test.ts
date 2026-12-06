import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Bridge } from '../src/bridge';
import { readEditSchematicRequest, registerEditSchematicTools } from '../src/tools/edit-schematic';

const OPS = ['move', 'move_by', 'rotate', 'delete', 'wire', 'flag', 'port', 'no_connect', 'set_prop', 'set_net', 'page_size'];

test('edit_schematic is listed as a destructive managed mutation with a schema per op', async () => {
    const server = new McpServer({ name: 'test', version: '0' });
    registerEditSchematicTools(server, {} as Bridge);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(clientTransport);
    try {
        const [tool] = (await client.listTools()).tools;
        assert.equal(tool.name, 'edit_schematic');
        assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
        assert.match(tool.description ?? '', /Runs as a managed operation/);
        assert.match(tool.description ?? '', /schematic[\\/]edit-schematic\.md/);
        const props = tool.inputSchema.properties as Record<string, any>;
        assert.deepEqual(Object.keys(props).sort(), ['document_uuid', 'dry_run', 'file_path', 'ops']);
        assert.equal(props.dry_run.default, false);
        const variants = JSON.stringify(props.ops.items);
        for (const op of OPS) assert.ok(variants.includes(`"const":"${op}"`) || variants.includes(`"enum":["${op}"]`), op);
    } finally {
        await client.close();
        await server.close();
    }
});

test('requests come inline or from a file, never both', async () => {
    const inline = await readEditSchematicRequest({ ops: [{ op: 'delete', targets: ['R1'] }], dry_run: true } as any);
    assert.deepEqual(inline, { ops: [{ op: 'delete', targets: ['R1'] }], dry_run: true });

    const dir = await mkdtemp(join(tmpdir(), 'edit-schematic-'));
    const arrayFile = join(dir, 'ops.json');
    await writeFile(arrayFile, JSON.stringify([{ op: 'wire', from: 'U4.12', to: [10, 0] }]));
    const fromArray = await readEditSchematicRequest({ file_path: arrayFile, dry_run: false } as any);
    assert.deepEqual(fromArray, { ops: [{ op: 'wire', from: 'U4.12', to: [10, 0], prefer: 'h-first' }], dry_run: false });

    const objectFile = join(dir, 'request.json');
    await writeFile(objectFile, JSON.stringify({ ops: [{ op: 'no_connect', pins: ['U4.5'] }], dry_run: true }));
    assert.equal((await readEditSchematicRequest({ file_path: objectFile, dry_run: false } as any)).dry_run, true);

    await assert.rejects(readEditSchematicRequest({ file_path: arrayFile, ops: [{ op: 'delete', targets: ['R1'] }], dry_run: false } as any), /either file_path or ops/);
    await assert.rejects(readEditSchematicRequest({ dry_run: false } as any), /either file_path or ops/);
    const badFile = join(dir, 'bad.json');
    await writeFile(badFile, JSON.stringify([{ op: 'flag', kind: 'power', net: 'X' }]));
    await assert.rejects(readEditSchematicRequest({ file_path: badFile, dry_run: false } as any), /exactly one of pin or at/);
});
