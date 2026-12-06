import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs/promises';
import { mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import PQueue from 'p-queue';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { executeJs, ExecuteJsInputSchema, registerExecuteJsTools } from '../dist/tools/execute-js.js';
const MAX_INLINE_RESPONSE_BYTES = 8 * 1024;
const MAX_CODE_BYTES = 64 * 1024 * 1024;
const MAX_INPUT_BYTES = 512 * 1024 * 1024;

const mcpRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const root = resolve(mcpRoot, '..');
await mkdir(join(mcpRoot, '.test-data'), { recursive: true });
const temp = await mkdtemp(join(mcpRoot, '.test-data', 'execute-js-'));
const runtimeDir = join(temp, 'runtime');
// Two entries share one chunk, so the run registry seen here is the one the executor writes to.
await build({ entryPoints: { runtime: join(root, 'extension/src/eda/execute-js.ts'), runs: join(root, 'extension/src/eda/execute-js-runs.ts') },
    outdir: runtimeDir, outExtension: { '.js': '.mjs' }, splitting: true,
    bundle: true, minify: true, platform: 'browser', format: 'esm', logLevel: 'silent' });
const { executeJavaScript } = await import(pathToFileURL(join(runtimeDir, 'runtime.mjs')).href);
const { executeJsRuns } = await import(pathToFileURL(join(runtimeDir, 'runs.mjs')).href);
const { operationManager, OperationManager } = await import('../dist/operations/manager.js');

const cases = [];
const test = (name, fn) => cases.push([name, fn]);
const size = value => Buffer.byteLength(JSON.stringify(value));
const payload = result => JSON.parse(result.content[0].text);
const bounded = result => assert.ok(size(result) <= MAX_INLINE_RESPONSE_BYTES, 'response exceeds 8 KiB');
const save = async () => 'checkpoint-test';
const runtime = (code, api = {}, checkpoint = save) => executeJavaScript(code, api, checkpoint);
const dispatches = [];
const api = { state: { edits: 0 } };
const bridge = {
    getSelectedEasyEdaInstanceId: () => 'execute-js-fixture',
    getSelectedEasyEdaInstance: async () => ({ instanceId: 'execute-js-fixture' }),
    listEasyEdaInstances: async () => [{ instanceId: 'execute-js-fixture' }],
    getVersionWarning: async () => undefined,
    async requestEasyEda(event, body, timeout) {
        if (event === 'get-command-target') return { documentUuid: 'execute-js-document' };
        dispatches.push({ event, code: body.code, timeout });
        // Exercise the real executor and the JSON bridge boundary, not just a result fixture.
        return JSON.parse(JSON.stringify(await executeJavaScript(body.code, api, save, JSON.parse(JSON.stringify(body.inputs ?? {})))));
    },
};

test('inline and file inputs are mutually exclusive', () => {
    for (const input of [{}, { code: 'return 1', file_path: 'x' }, { code: '' }, { code: 4 }]) {
        assert.equal(ExecuteJsInputSchema.safeParse(input).success, false);
    }
    assert.equal(ExecuteJsInputSchema.safeParse({ code: 'return 1' }).success, true);
});

test('async JavaScript, multiline comments, checkpoint and public result', async () => {
    const result = await executeJs(bridge, { code: '// comment\nreturn await Promise.resolve({answer: 42});' });
    bounded(result);
    assert.deepEqual(payload(result), { checkpoint: 'checkpoint-test', result: { answer: 42 }, artifacts: [] });
    assert.equal(dispatches.at(-1).timeout, 60_000);
    assert.equal(dispatches.at(-1).event, 'execute-js');
});

test('file_path reads UTF-8 from the MCP host, including spaces and BOM', async () => {
    const path = join(temp, 'script with spaces.js');
    await writeFile(path, '\uFEFF// file\nreturn "Привет";');
    const result = await executeJs(bridge, { file_path: path });
    assert.equal(payload(result).result, 'Привет');
});

test('invalid files and oversized UTF-8 code never dispatch', async () => {
    const empty = join(temp, 'empty.js');
    const huge = join(temp, 'huge.js');
    await writeFile(empty, '   \n');
    await writeFile(huge, '');
    await fs.truncate(huge, MAX_CODE_BYTES + 1);
    const before = dispatches.length;
    for (const input of [
        { file_path: 'relative.js' }, { file_path: join(temp, 'missing.js') }, { file_path: temp },
        { file_path: empty }, { file_path: huge }, { code: ' \n' },
        { code: '界'.repeat(Math.floor(MAX_CODE_BYTES / 3) + 1) },
    ]) {
        const result = await executeJs(bridge, input);
        bounded(result);
        assert.equal(result.isError, true);
        assert.equal(payload(result).checkpoint, null);
    }
    assert.equal(dispatches.length, before);
});

test('checkpoint happens before compilation and execution', async () => {
    let created = 0;
    const checkpoint = async () => { created++; return 'syntax-checkpoint'; };
    const bad = await runtime('return (', {}, checkpoint);
    assert.equal(created, 1);
    assert.equal(bad.checkpoint, 'syntax-checkpoint');
    assert.equal(bad.error.phase, 'execute');
    assert.match(bad.error.message, /SyntaxError/);
    const good = await runtime('return eda.created();', { created: () => created }, checkpoint);
    assert.equal(JSON.parse(good.result.json), 2);
});

test('checkpoint failure prevents side effects', async () => {
    for (const checkpoint of [async () => null, async () => { throw new Error('storage failed'); }]) {
        const state = { edited: false };
        const result = await runtime('eda.edited = true;', state, checkpoint);
        assert.equal(state.edited, false);
        assert.equal(result.checkpoint, null);
        assert.equal(result.error.phase, 'checkpoint');
    }
});

test('existing runtime constants remain accessible without injection', async () => {
    globalThis.EPCB_LayerId = { TOP: 1 };
    assert.equal(JSON.parse((await runtime('return EPCB_LayerId.TOP;')).result.json), 1);
});

test('null, undefined, empty string, false and zero retain the intended values', async () => {
    for (const [code, expected] of [['', null], ['return null', null], ['return undefined', null],
        ['return ""', ''], ['return false', false], ['return 0', 0]]) {
        assert.equal(JSON.parse((await runtime(code)).result.json), expected);
    }
});

test('serialization failures retain checkpoint and report already-applied changes', async () => {
    for (const expression of ['1n', '(()=>{})', 'Symbol("x")',
        '(()=>{ const x={};x.x=x;return x; })()', '{blob: new Blob(["x"])}',
        '{data:new Uint8Array([1])}', '{ get value() { throw new Error("getter failed"); } }']) {
        const result = await executeJs(bridge, { code: `eda.state.edits++; return ${expression};` });
        bounded(result);
        assert.equal(result.isError, true);
        assert.equal(payload(result).checkpoint, 'checkpoint-test');
        assert.equal(payload(result).result.error.phase, 'serialize');
    }
    assert.equal(api.state.edits, 7);
});

test('thrown primitives and errors with broken string conversion are reported', async () => {
    for (const code of ['throw null', 'throw 5', 'throw Object.create(null)',
        'throw {toString(){throw Error("bad conversion")}}']) {
        const result = await runtime(code);
        assert.equal(result.error.phase, 'execute');
        assert.equal(typeof result.error.message, 'string');
        assert.equal(result.checkpoint, 'checkpoint-test');
    }
});

for (const length of [0, 1, 2, 3, 4, 24577, 1_000_000]) {
    test(`binary round trip, ${length} bytes`, async () => {
        const result = await executeJs(bridge, { code:
            `return new Blob([Uint8Array.from({length:${length}}, (_,i)=>i%256)], {type:'image/png'});` });
        bounded(result);
        const body = payload(result);
        assert.equal(body.result, null);
        const artifact = body.artifacts[0];
        assert.equal(artifact.mime_type, 'image/png');
        assert.equal(artifact.bytes, length);
        assert.ok(artifact.path.endsWith('.png'));
        const bytes = await readFile(artifact.path);
        assert.equal(bytes.equals(Buffer.from(Array.from({ length }, (_, i) => i % 256))), true);
        assert.equal(JSON.stringify(result).includes('base64'), false);
    });
}

test('typed arrays and DataView preserve byteOffset and byteLength', async () => {
    for (const expression of ['a.subarray(1,3)', 'new DataView(a.buffer,1,2)', 'a.buffer.slice(1,3)']) {
        const result = await executeJs(bridge, { code: `const a=new Uint8Array([0,11,22,33]); return ${expression};` });
        assert.deepEqual([...await readFile(payload(result).artifacts[0].path)], [11, 22]);
    }
});

test('binary data from another JavaScript realm is preserved', async () => {
    const data = runInNewContext('new Uint8Array([11,22]).buffer');
    const result = await runtime('return eda.data;', { data });
    assert.equal(result.result.kind, 'binary');
    assert.deepEqual([...Buffer.from(result.result.base64, 'base64')], [11, 22]);
});

test('a file exactly at the 64 MiB code limit executes', async () => {
    const path = join(temp, 'limit.js');
    const code = '/*' + 'x'.repeat(MAX_CODE_BYTES - 15) + '*/return 1;';
    assert.equal(Buffer.byteLength(code), MAX_CODE_BYTES - 2);
    // Pad trailing whitespace to exactly 64 MiB.
    await writeFile(path, code + '  ');
    assert.equal(payload(await executeJs(bridge, { file_path: path })).result, 1);
});

test('named UTF-8 inputs remain data across transport, including BOM and code-like text', async () => {
    const path = join(temp, 'source data.txt');
    const value = '\uFEFFПривет\r\n` ${eda.edits++} \\" \\u0000';
    await writeFile(path, value);
    const before = api.state.edits;
    const result = await executeJs(bridge, { code: 'return inputs.source;', input_files: { source: { path, encoding: 'utf8' } } });
    assert.equal(payload(result).result, value);
    assert.equal(api.state.edits, before);
    const script = join(temp, 'with-input.js');
    await writeFile(script, 'return inputs.source.length;');
    assert.equal(payload(await executeJs(bridge, { file_path: script, input_files: { source: { path } } })).result, value.length);
});

test('input_files accepts a bare absolute path string as shorthand for {path}', async () => {
    const a = join(temp, 'short-a.txt');
    const b = join(temp, 'short-b.txt');
    await writeFile(a, 'alpha\n');
    await writeFile(b, 'beta');
    assert.equal(ExecuteJsInputSchema.safeParse({ code: 'return inputs.a', input_files: { a } }).success, true);
    assert.equal(payload(await executeJs(bridge, { code: 'return inputs.a;', input_files: { a } })).result, 'alpha\n');
    const mixed = await executeJs(bridge, { code: 'return [inputs.a, inputs.b];', input_files: { a, b: { path: b } } });
    assert.deepEqual(payload(mixed).result, ['alpha\n', 'beta']);
    const before = dispatches.length;
    const relative = await executeJs(bridge, { code: 'return 1;', input_files: { a: 'relative.txt' } });
    assert.equal(relative.isError, true);
    assert.match(payload(relative).result.error.message, /absolute/);
    assert.equal(ExecuteJsInputSchema.safeParse({ code: 'return 1', input_files: { a: '' } }).success, false);
    assert.equal(dispatches.length, before);
});

test('json input_files arrive as parsed values; bad JSON fails before dispatch with the file named', async () => {
    const good = join(temp, 'data.json');
    const bom = join(temp, 'bom.json');
    const proto = join(temp, 'proto.json');
    const bad = join(temp, 'bad data.json');
    await writeFile(good, '{"a":[1,2]}\n');
    await writeFile(bom, '﻿[3]');
    await writeFile(proto, '{"x":1}');
    await writeFile(bad, '{"x":"\\."}');
    let captured;
    const capture = { ...bridge, async requestEasyEda(event, body, timeout) {
        if (event === 'execute-js') captured = body;
        return bridge.requestEasyEda(event, body, timeout);
    } };
    const code = '// first line\nreturn [inputs.data.a.length, inputs.bom[0], inputs.text, inputs.__proto__.x, Object.getPrototypeOf(inputs)];';
    const result = await executeJs(capture, { code, input_files: {
        data: { path: good, encoding: 'json' }, bom: { path: bom, encoding: 'json' },
        ['__proto__']: { path: proto, encoding: 'json' }, text: { path: good } } });
    assert.deepEqual(payload(result).result, [2, 3, '{"a":[1,2]}\n', 1, null]);
    // Data stays separate from code; only a fixed parse prefix is added, on the first line.
    assert.equal(typeof captured.inputs.data, 'string');
    assert.equal(captured.code.includes('[1,2]'), false);
    assert.equal(captured.code.split('\n').length, code.split('\n').length);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    assert.deepEqual(await new AsyncFunction('eda', 'inputs', 'console', captured.code)({}, captured.inputs, console),
        [2, 3, '{"a":[1,2]}\n', 1, null]);
    // A script error keeps its own line number.
    const thrown = await executeJs(bridge, { code: 'const x = 1;\nthrow new Error("line two");', input_files: { data: { path: good, encoding: 'json' } } });
    assert.match(payload(thrown).result.error.message, /line two/);

    // A leading 'use strict' stays a directive: the parse goes after it, on the same line.
    const json = { data: { path: good, encoding: 'json' } };
    for (const strict of ["'use strict';", '"use strict"', "// header\n/* block */ 'use strict' // why", "'a'; 'use strict';"]) {
        const strictCode = `${strict}\nundeclaredGlobal = inputs.data.a.length;\nreturn 1;`;
        const reply = payload(await executeJs(capture, { code: strictCode, input_files: json }));
        assert.equal(reply.result.error?.phase, 'execute', strict);
        assert.match(reply.result.error.message, /undeclaredGlobal is not defined/, strict);
        assert.equal(captured.code.split('\n').length, strictCode.split('\n').length, strict);
        assert.equal(globalThis.undeclaredGlobal, undefined);
    }
    // A leading string that is not a statement of its own is left alone.
    for (const leading of ["'use strict'.length", "'ab'\n.length"]) {
        assert.equal(payload(await executeJs(capture, { code: `${leading}; return inputs.data.a.length;`, input_files: json })).result, 2, leading);
    }

    const before = dispatches.length;
    const failed = await executeJs(bridge, { code: 'return inputs.bad;', input_files: { bad: { path: bad, encoding: 'json' } } });
    assert.equal(failed.isError, true);
    assert.equal(payload(failed).checkpoint, null);
    assert.equal(payload(failed).result.error.phase, 'input');
    assert.match(payload(failed).result.error.message, /input_files\.bad/);
    assert.ok(payload(failed).result.error.message.includes(bad));
    assert.match(payload(failed).result.error.message, /not valid JSON/);
    assert.equal(dispatches.length, before);
});

test('a script that reads an input that was not supplied gets a hint naming it', async () => {
    const fixed = error => ({ requestEasyEda: async () => ({ checkpoint: 'checkpoint-test', result: null, error }) });
    const parseError = { phase: 'execute', message: 'SyntaxError: "undefined" is not valid JSON' };
    const missing = payload(await executeJs(fixed(parseError), { code: 'const ids = JSON.parse(inputs.ids);' }));
    assert.equal(missing.result.error.message, parseError.message);
    assert.match(missing.result.error.hint, /inputs\.ids/);
    assert.match(missing.result.error.hint, /given: none/);
    assert.match(missing.result.error.hint, /^Possible cause: /);
    const path = join(temp, 'ids.txt');
    await writeFile(path, '[1]');
    const bracket = payload(await executeJs(fixed({ phase: 'execute', message: "TypeError: Cannot read properties of undefined (reading 'trim')" }),
        { code: 'return [inputs.ids, inputs["part list"].trim()];', input_files: { ids: path } }));
    assert.match(bracket.result.error.hint, /inputs\.part list/);
    assert.match(bracket.result.error.hint, /given: ids/);
    assert.equal(bracket.result.error.hint.includes('inputs.ids'), false);
    const supplied = payload(await executeJs(fixed(parseError), { code: 'JSON.parse(inputs.ids)', input_files: { ids: path } }));
    assert.equal(supplied.result.error.hint, undefined);
    const unrelated = payload(await executeJs(fixed({ phase: 'execute', message: 'Error: boom' }), { code: 'JSON.parse(inputs.ids)' }));
    assert.equal(unrelated.result.error.hint, undefined);
    const ok = payload(await executeJs(bridge, { code: 'return inputs.ids === undefined;' }));
    assert.deepEqual(ok, { checkpoint: 'checkpoint-test', result: true, artifacts: [] });
});

test('bad input files and aggregate size are rejected before dispatch', async () => {
    const huge = join(temp, 'huge-input.txt');
    const extra = join(temp, 'extra-input.txt');
    const invalid = join(temp, 'invalid-utf8.txt');
    await writeFile(huge, ''); await fs.truncate(huge, MAX_INPUT_BYTES);
    await writeFile(extra, 'x'); await writeFile(invalid, Buffer.from([0xff]));
    const before = dispatches.length;
    for (const input_files of [
        { a: { path: 'relative.txt' } }, { a: { path: temp } },
        { a: { path: join(temp, 'missing.txt') } }, { a: { path: invalid } },
        { a: { path: huge }, b: { path: extra } },
        { a: { path: extra, encoding: 'base64' } },
    ]) {
        const result = await executeJs(bridge, { code: 'return 1;', input_files });
        assert.equal(result.isError, true); assert.equal(payload(result).checkpoint, null);
    }
    assert.equal(dispatches.length, before);
});

test('native screenshot call becomes a file, without model-visible bytes', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/AAAAABJRU5ErkJggg==', 'base64');
    const eda = { dmt_EditorControl: { getCurrentRenderedAreaImage: async () => new Blob([png], { type: 'image/png' }) } };
    const screenshotBridge = { requestEasyEda: async (_event, { code }) => runtime(code, eda) };
    const result = await executeJs(screenshotBridge, {
        code: 'return await eda.dmt_EditorControl.getCurrentRenderedAreaImage();',
    });
    assert.equal((await readFile(payload(result).artifacts[0].path)).equals(png), true);
    bounded(result);
});

test('File names and MIME parameters cannot control artifact paths', async () => {
    const result = await executeJs(bridge, { code: 'return new File(["file"], "../../escape.js", {type:"text/plain; charset=utf-8"});' });
    const artifact = payload(result).artifacts[0];
    assert.equal(dirname(artifact.path), join(tmpdir(), 'easyeda-copilot-mcp', 'responses'));
    assert.equal(artifact.mime_type, 'text/plain');
    assert.equal(artifact.path.includes('escape'), false);
    assert.equal(await readFile(artifact.path, 'utf8'), 'file');
});

test('large JavaScript result is preserved in a file with checkpoint', async () => {
    const result = await executeJs(bridge, { code: 'return {items:Array.from({length:10000},(_,i)=>({i,text:"界😀"}))};' });
    bounded(result);
    const body = payload(result);
    assert.equal(body.checkpoint, 'checkpoint-test');
    assert.equal(body.result, null);
    const saved = JSON.parse(await readFile(body.artifacts[0].path, 'utf8'));
    assert.equal(saved.result.items.length, 10000);
    assert.deepEqual(saved.result.items[9999], { i: 9999, text: '界😀' });
});

test('large execution error is preserved without leaking its message inline', async () => {
    const result = await executeJs(bridge, { code: 'throw new Error("PRIVATE_MARKER".repeat(10000));' });
    bounded(result);
    assert.equal(result.isError, true);
    assert.equal(JSON.stringify(result).includes('PRIVATE_MARKER'), false);
    const saved = JSON.parse(await readFile(payload(result).artifacts[0].path, 'utf8'));
    assert.ok(saved.result.error.message.length > 100000);
    assert.equal(saved.checkpoint, 'checkpoint-test');
});

test('artifact write failures stay small and preserve known checkpoint', async () => {
    const stub = mock.method(fs, 'writeFile', async () => { throw Error('DISK_MARKER'.repeat(50000)); });
    try {
        for (const code of ['return "x".repeat(100000)', 'return new Blob(["x"])', 'throw Error("x".repeat(100000))']) {
            const result = await executeJs(bridge, { code });
            bounded(result);
            assert.equal(result.isError, true);
            assert.equal(payload(result).checkpoint, 'checkpoint-test');
            assert.equal(payload(result).result.error.phase, 'artifact');
            assert.equal(JSON.stringify(result).includes('DISK_MARKER'), false);
        }
    } finally { stub.mock.restore(); }
});

test('disconnect/timeout is not reported as cancellation and does not trigger a retry', async () => {
    let calls = 0;
    const result = await executeJs({ requestEasyEda: async () => { calls++; throw Error('Timeout waiting EasyEDA event'); } },
        { code: 'return 1' });
    assert.equal(calls, 1);
    assert.equal(payload(result).checkpoint, null);
    assert.match(payload(result).result.error.message, /does not stop JavaScript/);
});

test('caller timeout cannot release the extension queue while execution continues', async () => {
    const queue = new PQueue({ concurrency: 1 });
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const order = [];
    const first = queue.add(() => runtime('await eda.wait; eda.order.push("first");', { wait: pending, order }));
    const timed = await Promise.race([first, new Promise(resolve => setTimeout(() => resolve('timed out'), 5))]);
    assert.equal(timed, 'timed out');
    const second = queue.add(() => runtime('eda.order.push("second");', { order }));
    assert.deepEqual(order, []);
    release();
    await Promise.all([first, second]);
    assert.deepEqual(order, ['first', 'second']);
});

test('8 KiB boundary counts the serialized execute_js response', async () => {
    const empty = await executeJs(bridge, { code: 'return "";' });
    const overhead = size(empty);
    const exactValue = 'x'.repeat(MAX_INLINE_RESPONSE_BYTES - overhead);
    const exact = await executeJs(bridge, { code: `return ${JSON.stringify(exactValue)};` });
    assert.equal(size(exact), MAX_INLINE_RESPONSE_BYTES);
    assert.equal(payload(exact).result, exactValue);
    assert.deepEqual(payload(exact).artifacts, []);
    const above = await executeJs(bridge, { code: `return ${JSON.stringify(exactValue + 'x')};` });
    bounded(above);
    assert.equal(payload(above).result, null);
    const saved = JSON.parse(await readFile(payload(above).artifacts[0].path, 'utf8'));
    assert.equal(saved.result, exactValue + 'x');
});

for (const [name, value] of [['UTF-8', '界😀'.repeat(4000)], ['JSON escapes', '\u0000\\"\n'.repeat(3000)]]) {
    test(`large ${name} result survives file round trip`, async () => {
        const result = await executeJs(bridge, { code: `return ${JSON.stringify(value)};` });
        bounded(result);
        const saved = JSON.parse(await readFile(payload(result).artifacts[0].path, 'utf8'));
        assert.equal(saved.result, value);
    });
}

test('unknown binary format is saved verbatim as .bin with a format note', async () => {
    const result = await executeJs(bridge, { code: 'return new Blob([new Uint8Array([0,255,12])], {type:"application/x-custom"});' });
    bounded(result);
    const artifact = payload(result).artifacts[0];
    assert.ok(artifact.path.endsWith('.bin'));
    assert.equal(artifact.mime_type, 'application/x-custom');
    assert.match(artifact.note, /Unsupported format/);
    assert.deepEqual([...await readFile(artifact.path)], [0,255,12]);
    assert.equal(result.isError, undefined);
});

test('a PDF without a usable MIME type is recognised by its signature', async () => {
    const result = await executeJs(bridge, { code: 'return new Blob([new TextEncoder().encode("%PDF-1.7\\n%x")], {type:"application/octet-stream"});' });
    const artifact = payload(result).artifacts[0];
    assert.ok(artifact.path.endsWith('.pdf'), artifact.path);
    assert.equal(artifact.mime_type, 'application/pdf');
    assert.equal(artifact.note, undefined);
});

test('a zip with a generic MIME type is saved as .zip; a specific zip-based type is kept', async () => {
    const zip = '[0x50,0x4b,0x03,0x04,0x14,0,0,0]';
    for (const type of ['application/octet-stream', '']) {
        const result = await executeJs(bridge, { code: `return new Blob([new Uint8Array(${zip})], {type:${JSON.stringify(type)}});` });
        const artifact = payload(result).artifacts[0];
        assert.ok(artifact.path.endsWith('.zip'), artifact.path);
        assert.equal(artifact.mime_type, 'application/zip');
        assert.equal(artifact.note, undefined);
        assert.deepEqual([...await readFile(artifact.path)], [0x50, 0x4b, 3, 4, 0x14, 0, 0, 0]);
    }
    const office = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const kept = payload(await executeJs(bridge, { code: `return new Blob([new Uint8Array(${zip})], {type:${JSON.stringify(office)}});` })).artifacts[0];
    assert.equal(kept.mime_type, office);
    assert.ok(kept.path.endsWith('.bin'));
});

test('a nested binary value is reported with its key path', async () => {
    for (const [code, where] of [['return {a:{pdf:new Blob(["x"])}};', /a Blob at result\.a\.pdf/],
        ['return {files:[1, new Uint8Array([1])]};', /a Uint8Array at result\.files\[1\]/],
        ['return {"odd key": new ArrayBuffer(1)};', /an ArrayBuffer at result\["odd key"\]/]]) {
        const result = await executeJs(bridge, { code });
        assert.equal(payload(result).result.error.phase, 'serialize');
        assert.match(payload(result).result.error.message, where);
        assert.match(payload(result).result.error.message, /base64/);
    }
});

test('unprintable transport errors still return the public error contract', async () => {
    const result = await executeJs({ requestEasyEda: async () => { throw Object.create(null); } }, { code: 'return 1' });
    bounded(result);
    assert.equal(result.isError, true);
    assert.equal(payload(result).checkpoint, null);
    assert.equal(payload(result).result.error.phase, 'transport');
});

test('concurrent artifacts use unique names and preserve each payload', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        executeJs(bridge, { code: `return new Blob(["${i}"], {type:"text/plain"});` })));
    const artifacts = results.map(result => payload(result).artifacts[0]);
    assert.equal(new Set(artifacts.map(item => item.path)).size, 20);
    for (let i = 0; i < artifacts.length; i++) assert.equal(await readFile(artifacts[i].path, 'utf8'), String(i));
});

const quietConsole = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
/** Bridge that runs the real executor with a short budget and answers execute-js-status from the real registry. */
const lateBridge = (api, { timeoutMs = 20, status, oldExtension = false, noCancel = false, sent } = {}) => ({
    ...bridge,
    async requestEasyEda(event, body) {
        if (event === 'get-command-target') return { documentUuid: 'execute-js-document' };
        if (event === 'execute-js-status') {
            if (status) return status(body);
            return JSON.parse(JSON.stringify(executeJsRuns.status(body.runId)));
        }
        if (event === 'execute-js-cancel') {
            if (oldExtension || noCancel) throw new Error('Unknown MCP event: execute-js-cancel');
            return JSON.parse(JSON.stringify(executeJsRuns.cancel(body.runId)));
        }
        sent?.push(body);
        // An older extension does not know detach and runs the script in the foreground.
        return JSON.parse(JSON.stringify(await executeJavaScript(body.code, api, save, {},
            { runId: body.runId, timeoutMs, console: quietConsole, detach: !oldExtension && body.detach === true })));
    },
});

test('console output is returned as logs next to the result', async () => {
    const result = await executeJs(lateBridge({}), { code: 'console.log("n", 1); console.warn({a: 1}); return 2;' });
    assert.deepEqual(payload(result), { checkpoint: 'checkpoint-test', result: 2, artifacts: [],
        logs: [{ level: 'log', text: 'n 1' }, { level: 'warn', text: '{"a":1}' }] });
});

test('logs are kept on script errors', async () => {
    const result = await executeJs(lateBridge({}), { code: 'console.error("context"); throw new Error("boom");' });
    assert.equal(result.isError, true);
    assert.equal(payload(result).result.error.phase, 'execute');
    assert.deepEqual(payload(result).logs, [{ level: 'error', text: 'context' }]);
});

test('chatty logs do not push a small result into a file; all logs are saved', async () => {
    const result = await executeJs(lateBridge({}), { code: 'for (let i = 0; i < 150; i++) console.log("line " + i + " " + "z".repeat(80)); return {ok: true};' });
    bounded(result);
    const body = payload(result);
    assert.deepEqual(body.result, { ok: true });
    assert.deepEqual(body.artifacts, []);
    assert.ok(body.logs.length > 0 && body.logs.length < 150);
    assert.equal(body.logs[0].text.startsWith('line 0 '), true);
    assert.equal(body.logs.length + body.logs_omitted, 150);
    const saved = JSON.parse(await readFile(body.logs_artifact.path, 'utf8'));
    assert.equal(saved.logs.length, 150);
    assert.equal(saved.logs[149].text.startsWith('line 149 '), true);
    // Room is left for the operation_id added by the managed-operation wrapper.
    assert.ok(size(result) <= MAX_INLINE_RESPONSE_BYTES - 200);
});

test('a large result with logs keeps both in the artifact', async () => {
    const result = await executeJs(lateBridge({}), { code: 'console.log("hello"); return "x".repeat(20000);' });
    bounded(result);
    const body = payload(result);
    assert.equal(body.result, null);
    assert.equal(body.logs_omitted, 1);
    const saved = JSON.parse(await readFile(body.artifacts[0].path, 'utf8'));
    assert.deepEqual(saved.logs, [{ level: 'log', text: 'hello' }]);
    assert.equal(saved.result.length, 20000);
});

test('timeout reply reports phase, logs and still_running; the late result replaces it', async () => {
    const gate = deferred();
    let refresh;
    const api = { wait: () => gate.promise.then(() => ({ value: 42 })) };
    const result = await executeJs(lateBridge(api), {
        code: 'console.log("before"); const r = await eda.wait(); console.log("after"); return r;',
    }, { onPending: fn => { refresh = fn; } });
    const body = payload(result);
    assert.equal(result.isError, true);
    assert.equal(body.checkpoint, 'checkpoint-test');
    assert.equal(body.result.error.phase, 'execute');
    assert.match(body.result.error.message, /timed out/);
    assert.deepEqual(body.logs, [{ level: 'log', text: 'before' }]);
    assert.match(body.still_running.note, /wait_operation/);
    assert.equal(JSON.stringify(result).includes('unconfirmed'), false);
    assert.equal(typeof refresh, 'function');
    assert.equal(await refresh(), undefined, 'still running: keep the provisional result');
    gate.resolve();
    await tick();
    const late = await refresh();
    assert.equal(late.isError, undefined);
    const lateBody = payload(late);
    assert.deepEqual(lateBody.result, { value: 42 });
    assert.equal(lateBody.completed_after_timeout, true);
    assert.equal(lateBody.timed_out.phase, 'execute');
    assert.deepEqual(lateBody.logs, [{ level: 'log', text: 'before' }, { level: 'log', text: 'after' }]);
});

test('a large late result moves to a file but keeps its late-completion flags inline', async () => {
    const gate = deferred();
    let refresh;
    await executeJs(lateBridge({ wait: () => gate.promise }), { code: 'await eda.wait(); return "x".repeat(20000);' },
        { onPending: fn => { refresh = fn; } });
    gate.resolve();
    await tick();
    const late = await refresh();
    bounded(late);
    const body = payload(late);
    assert.equal(body.completed_after_timeout, true);
    assert.equal(body.result, null);
    assert.equal(JSON.parse(await readFile(body.artifacts[0].path, 'utf8')).result.length, 20000);
});

test('an old extension without execute-js-status degrades to a clear final note', async () => {
    let refresh;
    const bridge = lateBridge({ wait: () => new Promise(() => {}) }, {
        status: () => { throw new Error('Unknown MCP event: execute-js-status'); },
    });
    await executeJs(bridge, { code: 'await eda.wait();' }, { onPending: fn => { refresh = fn; } });
    const final = payload(await refresh());
    assert.equal(final.late_completion.status, 'unsupported');
    assert.equal(final.result.error.phase, 'execute');
});

test('a transient status failure keeps the provisional result', async () => {
    let refresh;
    const bridge = lateBridge({ wait: () => new Promise(() => {}) }, { status: () => { throw new Error('EasyEDA disconnected'); } });
    await executeJs(bridge, { code: 'await eda.wait();' }, { onPending: fn => { refresh = fn; } });
    assert.equal(await refresh(), undefined);
});

test('a transport timeout asks the extension about the run ID it sent', async () => {
    let sentRunId;
    let refresh;
    const bridge = { async requestEasyEda(event, body) {
        if (event === 'execute-js') { sentRunId = body.runId; throw new Error('Timeout waiting EasyEDA event: execute-js'); }
        assert.equal(event, 'execute-js-status');
        assert.equal(body.runId, sentRunId);
        return { status: 'replied', runId: body.runId };
    } };
    const result = await executeJs(bridge, { code: 'return 1' }, { onPending: fn => { refresh = fn; } });
    assert.match(payload(result).result.error.message, /unconfirmed/);
    assert.match(sentRunId, /^[\w-]+$/);
    const final = payload(await refresh());
    assert.equal(final.late_completion.status, 'replied');
    assert.equal(final.result.error.phase, 'transport');
});

test('a finish between the MCP wait and the script budget already lands in the operation record', async () => {
    const manager = new OperationManager();
    const gate = deferred();
    const bridge = lateBridge({ wait: () => gate.promise }, { timeoutMs: 60_000 });
    const id = manager.start('mutation', async context => ({ operation_id: context.id,
        tool_result: await executeJs(bridge, { code: 'console.log("slow"); await eda.wait(); return "done";' }) }));
    assert.equal((await manager.wait(id, 5)).status, 'running');
    gate.resolve();
    const done = await manager.wait(id, 1000);
    assert.deepEqual(payload(done.tool_result), { checkpoint: 'checkpoint-test', result: 'done', artifacts: [],
        logs: [{ level: 'log', text: 'slow' }] });
});

test('execute_js works through the ordinary MCP SDK transport', async () => {
    const server = new McpServer({ name: 'test', version: '1' });
    const client = new Client({ name: 'test-client', version: '1' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    server.registerTool('existing_tool', {}, async () => ({ content: [{ type: 'text', text: 'x'.repeat(20000) }] }));
    registerExecuteJsTools(server, bridge);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        const listed = await client.listTools();
        assert.ok(listed.tools.some(tool => tool.name === 'execute_js'));
        const small = await client.callTool({ name: 'execute_js', arguments: { code: 'return 42' } });
        assert.equal(payload(small).result, 42);
        assert.ok(payload(small).operation_id);
        for (const code of ['return "x".repeat(50000)', 'return new Blob(["x"])', 'throw Error("x".repeat(50000))']) {
            const result = await client.callTool({ name: 'execute_js', arguments: { code } });
            bounded(result);
            assert.ok(payload(result).artifacts[0].path);
        }
        const invalid = await client.callTool({ name: 'execute_js', arguments: {} });
        assert.equal(invalid.isError, true);
        const existing = await client.callTool({ name: 'existing_tool', arguments: {} });
        assert.equal(existing.content[0].text.length, 20000);
    } finally {
        await client.close();
        await server.close();
    }
});

test('managed execute_js: wait_operation returns the late result after a timeout', async () => {
    const gate = deferred();
    const server = new McpServer({ name: 'test', version: '1' });
    const client = new Client({ name: 'test-client', version: '1' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    registerExecuteJsTools(server, lateBridge({ wait: () => gate.promise.then(() => 'late value') }));
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        const first = payload(await client.callTool({ name: 'execute_js', arguments: { code: 'console.log("x"); return await eda.wait();' } }));
        assert.ok(first.still_running);
        const id = first.operation_id;
        assert.equal(operationManager.list().find(op => op.operation_id === id).awaiting_late_result, true);
        const pending = await operationManager.wait(id, 1000);
        assert.ok(payload(pending.tool_result).still_running);
        gate.resolve();
        await tick();
        const late = await operationManager.wait(id, 1000);
        assert.equal(late.tool_result.isError, undefined);
        assert.equal(payload(late.tool_result).result, 'late value');
        assert.equal(payload(late.tool_result).completed_after_timeout, true);
        const listed = operationManager.list().find(op => op.operation_id === id);
        assert.equal(listed.status, 'completed');
        assert.equal(listed.awaiting_late_result, undefined);
    } finally {
        await client.close();
        await server.close();
    }
});

test('managed execute_js: a polling wait returns the late result once the script finishes', async () => {
    const gate = deferred();
    const server = new McpServer({ name: 'test', version: '1' });
    const client = new Client({ name: 'test-client', version: '1' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    registerExecuteJsTools(server, lateBridge({ wait: () => gate.promise.then(() => 'polled value') }));
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        const first = payload(await client.callTool({ name: 'execute_js', arguments: { code: 'return await eda.wait();' } }));
        assert.ok(first.still_running);
        assert.equal(first.awaiting_late_result, true);
        setTimeout(() => gate.resolve(), 50);
        const late = await operationManager.wait(first.operation_id, 10_000, { awaitLateResult: true });
        assert.equal(payload(late.tool_result).result, 'polled value');
        assert.equal(late.awaiting_late_result, undefined);
    } finally {
        await client.close();
        await server.close();
    }
});

test('managed execute_js: the wait_operation tool itself keeps polling until the late result arrives', async () => {
    // operations.ts is not a package entry: bundle it, sharing the operation manager the execute_js tool uses.
    const outdir = join(temp, 'operation-tools');
    const managerPath = join(mcpRoot, 'dist/operations/manager.js');
    await build({ entryPoints: [join(mcpRoot, 'src/tools/operations.ts')], outdir, outExtension: { '.js': '.mjs' },
        bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
        plugins: [{ name: 'shared-manager', setup(context) {
            context.onResolve({ filter: /\/operations\/manager$/ }, () => ({ path: managerPath, external: true }));
            // npm packages load from node_modules; the workspace's own TypeScript packages are bundled.
            context.onResolve({ filter: /^[^./]/ }, args => args.path.startsWith('@copilot/') ? undefined : { path: args.path, external: true });
        } }] });
    const { registerOperationTools } = await import(pathToFileURL(join(outdir, 'operations.mjs')).href);
    const gate = deferred();
    const server = new McpServer({ name: 'test', version: '1' });
    const client = new Client({ name: 'test-client', version: '1' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    const late = lateBridge({ wait: () => gate.promise.then(() => 'tool value') });
    registerExecuteJsTools(server, late);
    registerOperationTools(server, late);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        const first = payload(await client.callTool({ name: 'execute_js', arguments: { code: 'return await eda.wait();' } }));
        assert.ok(first.still_running);
        setTimeout(() => gate.resolve(), 50);
        const started = Date.now();
        const waited = payload(await client.callTool({ name: 'wait_operation', arguments: { operation_id: first.operation_id, wait_ms: 10_000 } }));
        assert.equal(waited.result, 'tool value', 'one wait_operation call returns the late result');
        assert.equal(waited.completed_after_timeout, true);
        assert.equal(waited.awaiting_late_result, undefined);
        assert.ok(Date.now() - started < 8_000, 'returned once the result was known, not at wait_ms');
    } finally {
        await client.close();
        await server.close();
    }
});

test('background: true returns at once without an error; the refresher collects the result and logs', async () => {
    const gate = deferred();
    const sent = [];
    let refresh;
    let cancel;
    const result = await executeJs(lateBridge({ wait: () => gate.promise.then(() => 9) }, { timeoutMs: 60_000, sent }), {
        code: 'console.log("go"); const v = await eda.wait(); console.log("got", v); return { v };', background: true,
    }, { onPending: fn => { refresh = fn; }, onCancel: fn => { cancel = fn; } });
    assert.equal(sent[0].detach, true);
    assert.equal(result.isError, undefined);
    const body = payload(result);
    assert.equal(body.result, null);
    assert.equal(body.checkpoint, 'checkpoint-test');
    assert.equal(body.still_running.background, true);
    assert.match(body.still_running.run_id, /^[\w-]+$/);
    assert.match(body.still_running.note, /wait_operation/);
    assert.deepEqual(body.logs, [{ level: 'log', text: 'go' }]);
    assert.equal(typeof cancel, 'function');
    assert.equal(await refresh(), undefined, 'still running');
    gate.resolve();
    await tick();
    const done = await refresh();
    assert.equal(done.isError, undefined);
    const final = payload(done);
    assert.deepEqual(final.result, { v: 9 });
    assert.equal(final.background, true);
    assert.equal(typeof final.settled_after_ms, 'number');
    assert.equal(final.completed_after_timeout, undefined);
    assert.deepEqual(final.logs, [{ level: 'log', text: 'go' }, { level: 'log', text: 'got 9' }]);
});

test('without background nothing changes: no detach is sent and the reply is the result', async () => {
    const sent = [];
    const result = await executeJs(lateBridge({}, { sent }), { code: 'return 3' });
    assert.equal(sent[0].detach, undefined);
    assert.deepEqual(payload(result), { checkpoint: 'checkpoint-test', result: 3, artifacts: [] });
});

test('an older extension that ignores detach returns the foreground result', async () => {
    let refresh;
    const result = await executeJs(lateBridge({}, { oldExtension: true }), { code: 'return 4', background: true },
        { onPending: fn => { refresh = fn; } });
    assert.deepEqual(payload(result), { checkpoint: 'checkpoint-test', result: 4, artifacts: [] });
    assert.equal(refresh, undefined);
});

test('managed background execute_js: wait_operation collects it, cancel_operation revokes its eda', async () => {
    const manager = new OperationManager({ latePollMs: 5 });
    const run = (bridge, code) => {
        const id = manager.start('mutation', async context => ({ operation_id: context.id, tool_result: await executeJs(bridge, { code, background: true }, {
            onPending: refresh => context.setResultRefresher(async () => { const r = await refresh(); return r && { operation_id: context.id, tool_result: r }; }),
            onCancel: handler => context.onCancel(handler),
        }) }));
        return id;
    };
    const gate = deferred();
    const done = run(lateBridge({ wait: () => gate.promise.then(() => 'drc rows') }, { timeoutMs: 60_000 }), 'return await eda.wait();');
    const first = await manager.wait(done, 1000);
    assert.equal(first.tool_result.isError, undefined);
    assert.equal(first.awaiting_late_result, true);
    assert.equal(payload(first.tool_result).still_running.background, true);
    assert.equal(manager.list().find(op => op.operation_id === done).awaiting_late_result, true);
    gate.resolve();
    const collected = await manager.wait(done, 1000, { awaitLateResult: true });
    assert.equal(payload(collected.tool_result).result, 'drc rows');
    assert.equal(collected.awaiting_late_result, undefined);

    const hold = deferred();
    const stopped = run(lateBridge({ wait: () => hold.promise, after: () => 'never' }, { timeoutMs: 60_000 }), 'await eda.wait(); return eda.after();');
    await manager.wait(stopped, 1000);
    assert.deepEqual(await manager.cancel(stopped), { status: 'cancel_requested', operation_id: stopped });
    hold.resolve();
    const cancelled = await manager.wait(stopped, 1000, { awaitLateResult: true });
    assert.equal(cancelled.tool_result.isError, true);
    const error = payload(cancelled.tool_result).result.error;
    assert.equal(error.revoked, true);
    assert.match(error.message, /Stopped after cancel_operation/);
    assert.equal(manager.list().find(op => op.operation_id === stopped).status, 'failed');

    const old = run(lateBridge({ wait: () => new Promise(() => {}) }, { timeoutMs: 60_000, noCancel: true }), 'await eda.wait();');
    await manager.wait(old, 1000);
    const unsupported = await manager.cancel(old);
    assert.equal(unsupported.status, 'completed', 'nothing was stopped');
    assert.match(unsupported.cancellation_error, /cannot cancel a background script; update it/);
});

test('managed execute_js tool: background returns at once, not as an error, with awaiting_late_result', async () => {
    const gate = deferred();
    const server = new McpServer({ name: 'test', version: '1' });
    const client = new Client({ name: 'test-client', version: '1' });
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    registerExecuteJsTools(server, lateBridge({ wait: () => gate.promise.then(() => 'rows') }, { timeoutMs: 60_000 }));
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
        const started = Date.now();
        const first = await client.callTool({ name: 'execute_js', arguments: { code: 'return await eda.wait();', background: true } });
        assert.ok(Date.now() - started < 5_000);
        assert.equal(first.isError, undefined);
        const body = payload(first);
        assert.equal(body.still_running.background, true);
        assert.equal(body.awaiting_late_result, true);
        gate.resolve();
        await tick();
        const late = await operationManager.wait(body.operation_id, 1000, { awaitLateResult: true });
        assert.equal(payload(late.tool_result).result, 'rows');
    } finally {
        await client.close();
        await server.close();
    }
});

test('a background operation awaiting its result is not evicted before finished ones', async () => {
    const manager = new OperationManager();
    const gate = deferred();
    const bg = manager.start('mutation', async context => ({ operation_id: context.id, tool_result: await executeJs(
        lateBridge({ wait: () => gate.promise }, { timeoutMs: 60_000 }), { code: 'await eda.wait();', background: true },
        { onPending: refresh => context.setResultRefresher(refresh) }) }));
    await manager.wait(bg, 1000);
    for (let i = 0; i < 25; i++) await manager.wait(manager.start('mutation', async () => ({ ok: i })), 1000);
    assert.ok(manager.list().some(op => op.operation_id === bg), 'the background operation is kept');
    gate.resolve();
});

let failures = 0;
for (const [name, fn] of cases) {
    try { await fn(); }
    catch (error) {
        failures++;
        console.error(`FAIL: ${name}\n${String(error.stack ?? error).slice(0, 1600)}`);
    }
}
if (failures) throw new Error(`${failures}/${cases.length} execute-js checks failed.`);
console.log(`Execute JS checks passed: ${cases.length} cases (runtime, tool-local artifacts, ordinary MCP transport).`);
