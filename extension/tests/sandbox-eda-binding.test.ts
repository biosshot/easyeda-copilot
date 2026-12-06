import assert from 'node:assert/strict';
import test from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { buildSync } from 'esbuild';

/**
 * JLCEDA runs the extension inside `with (sandbox) { ... }`: `eda` is a sandbox binding and
 * `globalThis.eda` is undefined. Node tests usually install `eda` on globalThis, where both
 * spellings work, so they cannot see a module that reads `globalThis.eda`.
 */

const src = resolve(__dirname, '../src');
const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|vue)$/.test(name) ? [path] : [];
});

test('no extension module reads eda through globalThis', () => {
    const offenders: string[] = [];
    for (const file of files(src)) {
        readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
            if (/globalThis\b[^;]*?\)?\??\.eda\b/.test(line)) offenders.push(`${relative(src, file)}:${index + 1}`);
        });
    }
    assert.deepEqual(offenders, []);
});

test('edit_pcb runs when eda is only a sandbox binding, as in JLCEDA', async () => {
    const bundle = buildSync({
        stdin: { contents: `export { editPcb } from './eda/edit-pcb';`, loader: 'ts', resolveDir: src },
        bundle: true, write: false, platform: 'browser', format: 'iife', globalName: 'sandboxedModule',
    }).outputFiles[0].text;
    const eda = {
        pcb_PrimitiveLine: { getAllPrimitiveId: async () => [] },
        pcb_PrimitiveVia: { getAllPrimitiveId: async () => [] },
        pcb_PrimitiveArc: { getAllPrimitiveId: async () => [] },
        pcb_PrimitivePolyline: { getAllPrimitiveId: async () => [] },
        pcb_PrimitiveComponent: { getAll: async () => [] },
    };
    // The host global has no eda; only the with() scope supplies it.
    const host = { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, structuredClone, AbortController };
    const sandbox = new Proxy({ eda, EPCB_PrimitiveViaType: { VIA: 'VIA' } } as Record<PropertyKey, unknown>, {
        has: (target, key) => key in target,
        get: (target, key) => key === Symbol.unscopables ? undefined : target[key],
        set: (target, key, value) => { target[key] = value; return true; },
    });
    const context = createContext({ sandbox, ...host });
    runInContext(`with (sandbox) { ${bundle} }`, context);
    const result = await runInContext(`with (sandbox) { sandboxedModule.editPcb({
        ops: [{ op: 'via', net: 'N', x: 1, y: 0, diameter: 0.6, drill: 0.3 }], dry_run: true,
    }, { checkpointer: {} }) }`, context) as { dry_run?: boolean; plan?: unknown[] };
    assert.equal(runInContext('typeof globalThis.eda', context), 'undefined');
    assert.equal(result.dry_run, true);
    assert.equal(result.plan?.length, 1);
});
