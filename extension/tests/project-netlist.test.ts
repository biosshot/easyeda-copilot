import assert from 'node:assert/strict';
import test from 'node:test';
import { requiredMcpDocumentContext } from '../src/eda/mcp-document-context.ts';

const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
    EDMT_EditorDocumentType: { SCHEMATIC_PAGE: 1, PCB: 3 },
    ESYS_NetlistType: { ALLEGRO: 'Allegro', EASYEDA_PRO: 'EasyEDA' },
});
globals.eda = { sys_Environment: { getEditorCurrentVersion: () => '3.2.206' } };

const NETLIST = JSON.stringify({ components: {
    k1: { props: { Designator: 'R1', Value: '10k' }, pinInfoMap: { 1: { number: '1', net: 'NET_A' }, 2: { number: '2', net: '' } } },
} });

/** Tabs: a PCB (3) and its schematic page (1). The export only works with the schematic page active. */
function installEda(start: 'pcb' | 'page', options: { exportFails?: boolean; exportHangs?: boolean } = {}) {
    const docs: Record<string, { uuid: string; documentType: number }> = {
        pcb: { uuid: 'pcb-1', documentType: 3 }, page: { uuid: 'page-1', documentType: 1 },
    };
    let active = docs[start];
    const log: string[] = [];
    globals.eda = {
        dmt_SelectControl: { getCurrentDocumentInfo: async () => active },
        dmt_Board: { getCurrentBoardInfo: async () => ({ schematic: { page: [{ uuid: 'page-1' }] } }) },
        dmt_EditorControl: {
            openDocument: async (uuid: string) => { log.push(`open ${uuid}`); active = uuid === 'pcb-1' ? docs.pcb : docs.page; return true; },
        },
        sch_ManufactureData: {
            getNetlistFile: async (_name: unknown, type: string) => {
                log.push(`export ${type} on ${active.uuid}`);
                if (options.exportFails) throw new Error('export failed');
                if (options.exportHangs) return new Promise(() => undefined);
                return active.documentType === 1 ? { text: async () => NETLIST } : undefined;
            },
        },
    };
    return { log, active: () => active.uuid };
}

test('the project netlist is read with a schematic page active and the PCB tab is restored', async () => {
    assert.equal(requiredMcpDocumentContext('get-project-netlist', {}), 'schematic-or-linked-pcb');
    const { readProjectNetlist } = await import('../src/eda/project-netlist');
    const eda = installEda('pcb');
    const netlist = await readProjectNetlist({ settleMs: 0 });
    assert.deepEqual(netlist.parts.R1, { value: '10k', pins: { 1: 'NET_A', 2: null } });
    assert.deepEqual(eda.log, ['open page-1', 'export EasyEDA on page-1', 'open pcb-1']);
    assert.equal(eda.active(), 'pcb-1');
});

test('on a schematic page the export runs in place; a failed export still restores the tab', async () => {
    const { readProjectNetlist } = await import('../src/eda/project-netlist');
    const onPage = installEda('page');
    await readProjectNetlist({ settleMs: 0 });
    assert.deepEqual(onPage.log, ['export EasyEDA on page-1']);
    const failing = installEda('pcb', { exportFails: true });
    await assert.rejects(readProjectNetlist({ settleMs: 0 }), /Failed export netlist \(getNetlistFile\(EasyEDA\): export failed\)/);
    assert.equal(failing.active(), 'pcb-1');
});

test('a hung export gives up and still restores the PCB tab', async () => {
    const { readProjectNetlist } = await import('../src/eda/project-netlist');
    const hanging = installEda('pcb', { exportHangs: true });
    await assert.rejects(readProjectNetlist({ settleMs: 0, timeoutMs: 20 }), /no netlist within/);
    assert.deepEqual(hanging.log, ['open page-1', 'export EasyEDA on page-1', 'open pcb-1']);
    assert.equal(hanging.active(), 'pcb-1');
});

test('the tab-switch settles end on time when the editor throttles timers', async () => {
    const { readProjectNetlist } = await import('../src/eda/project-netlist');
    installEda('pcb');
    const realSetTimeout = globalThis.setTimeout;
    // A background EasyEDA window stretches short timers to about a second.
    globalThis.setTimeout = ((callback: () => void, ms = 0) => realSetTimeout(callback, Math.max(1, ms) * 20)) as typeof setTimeout;
    const started = Date.now();
    try {
        await readProjectNetlist({ settleMs: 50 });
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }
    // Two 50 ms settles (switch to the page, switch back); throttled timers would take about 2 s.
    assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});
