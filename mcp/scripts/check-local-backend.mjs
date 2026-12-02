import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocket } from 'ws';

// Optional paths let the same protocol test exercise an isolated npm installation.
const entry = process.argv[2] ?? fileURLToPath(new URL('../dist/index.js', import.meta.url));
const fixtureFile = process.argv[3] ?? fileURLToPath(new URL('../tests/fixtures/api-fixtures.mjs', import.meta.url));
const fixtureUrl = pathToFileURL(resolve(fixtureFile)).href;
const { schematicInput, PART_UUID, FOOTPRINT_UUID, RELAY_UUID, NAMED_UUID } = await import(fixtureUrl);
const directory = await mkdtemp(join(tmpdir(), 'mcp-backend-tools-'));
const preload = join(directory, 'provider.mjs');
await writeFile(preload, 'import { installEasyEdaFixture } from ' + JSON.stringify(fixtureUrl) + '; installEasyEdaFixture();');
const probe = createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const client = new Client({ name: 'local-backend-check', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry],
  // workerpool filters execArgv; NODE_OPTIONS also installs fixtures inside its child processes.
  env: { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href, EASYEDA_COPILOT_MCP_WS_PORT: String(port), EASYEDA_COPILOT_MCP_WS_HOST: '127.0.0.1', EDA_BACKEND_LOG_LEVEL: 'silent' },
  stderr: 'pipe',
});
let stderr = '';
transport.stderr?.on('data', bytes => { stderr += bytes; });
const requests = [];
let currentSchematic = { components: [] };
const pcbSummary = { net: 'TEST', layer: ['TOP'], length: 25.4, vias: 0, width: { min: 0.127, max: 0.254 }, segments: 1 };
const rawPcb = { board: { polygon: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 0, y: 10 }] },
  components: [], pads: [], arcs: [], vias: [], polygons: [],
  tracks: [{ x1: 2, y1: 2, x2: 8, y2: 4, width: 0.25, layer: 'TOP', net: 'TEST' }] };
const pcbSchematic = { components: schematicInput.circuit.add_components.map((component, index) =>
  index === 0 ? { ...component, footprint_uuid: FOOTPRINT_UUID } : component) };
let existingPlacement;
let heldSnapshot;
let releaseSnapshot;
async function editorRequest(event, body) {
  requests.push({ event, body });
  if (event === 'get-command-target') return { documentUuid: 'backend-check-document' };
  if (event === 'get-schematic') return currentSchematic;
  if (event === 'get-other-page-signals') return [];
  if (event === 'get-multi-page-schematic') { await heldSnapshot; return pcbSchematic; }
  if (event === 'get-pcb-existing-placement') return existingPlacement;
  if (event === 'get-pcb') return { components: [], wires: [pcbSummary] };
  if (event === 'get-pcb-raw') return rawPcb;
  if (event === 'inspect-net') return { ...pcbSummary, net: body.net, found: true,
    pads: ['J1.1', 'J2.1'], polygons: [], drc: { violation_count: 0, violations: [] } };
  if (event === 'checkpoint-save') return { checkpointId: 'before-beautify' };
  if (event === 'assemble-circuit') return { sheetSpace: { freePercent: 8 } };
  if (['beautify-current-page', 'assemble-board'].includes(event)) return {};
  throw new Error('Unexpected bridge event: ' + event);
}
const call = async (name, input) => {
  const result = await client.callTool({ name, arguments: input });
  const text = result.content[0].text;
  if (result.isError) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
};
let editor;
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  for (const name of ['library_list', 'component_search', 'preview_component', 'extract_circuit_on_current_page', 'beautify_schematic_on_current_page', 'get_pcb_component_sizes', 'make_pcb_layout', 'assemble_pcb_layout_on_current_pcbdoc', 'wait_operation', 'cancel_operation']) {
    assert.ok(tools.some(tool => tool.name === name), 'Missing MCP tool: ' + name);
  }
  editor = new WebSocket('ws://127.0.0.1:' + port);
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Test editor handshake timed out')), 5000);
    editor.once('error', error => { clearTimeout(timer); reject(error); });
    editor.on('message', async raw => {
      const { event, body: encoded } = JSON.parse(raw.toString());
      if (event === 'connected') {
        editor.send(JSON.stringify({ event: 'easyeda:hello', body: JSON.stringify({ instanceId: 'backend-check', projectName: 'Backend fixtures', ...(process.env.EDA_TEST_API_HOST === 'pro.lceda.cn' ? { edaEdition: 'jlceda' } : {}) }) }));
        editor.send(JSON.stringify({ event: 'ping', body: '{}' }));
      } else if (event === 'pong') {
        clearTimeout(timer);
        resolve();
      } else {
        const body = JSON.parse(encoded);
        try {
          const result = await editorRequest(event, body);
          editor.send(JSON.stringify({ event, body: JSON.stringify({ id: body.id, ok: true, result }) }));
        } catch (error) {
          editor.send(JSON.stringify({ event, body: JSON.stringify({ id: body.id, ok: false, error: error.message }) }));
        }
      }
    });
  });
  await ready;
  assert.equal((await call('list_easyeda_instances', {})).instances[0].edaEdition,
    process.env.EDA_TEST_API_HOST === 'pro.lceda.cn' ? 'jlceda' : 'easyeda');
  assert.ok(tools.some(tool => tool.name === 'get_schematic'));
  assert.ok(!tools.some(tool => tool.name === 'get_current_page_schematic'));
  assert.deepEqual(await call('get_schematic', {}), currentSchematic);
  assert.equal(requests.at(-1).event, 'get-schematic');
  assert.deepEqual(await call('get_schematic', { get_full_schematic: true }), pcbSchematic);
  assert.equal(requests.at(-1).event, 'get-multi-page-schematic');
  assert.deepEqual((await call('get_current_pcb', {})).wires, [pcbSummary], 'Small PCB summary should be inline');
  const inspected = await call('inspect_net', { net: 'TEST', drc_limit: 7 });
  assert.equal(inspected.length, 25.4);
  assert.deepEqual(inspected.drc, { violation_count: 0, violations: [] });
  assert.equal('connected_pads' in inspected, false);
  assert.equal(requests.find(request => request.event === 'inspect-net').body.drc_limit, 7);
  const previewInput = { layers: ['TOP'], highlight_net: 'TEST', highlight_component: 'U1',
    highlight_net_colors: { TEST: '#ff0088' }, highlight_component_colors: { U1: '#ff0000' },
    zoom: { mode: 'bbox', bbox: { x: 0, y: 0, width: 20, height: 10, unit: 'mm' } }, padding_mm: 1 };
  const preview = await call('preview_pcb', previewInput);
  assert.deepEqual([...await readFile(preview.image_path)].slice(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.match(await readFile(preview.image_path.replace(/\.png$/, '.svg'), 'utf8'), /#ff0088/, 'Copilot renderer retains custom colors');
  assert.equal(requests.filter(request => request.event === 'get-pcb-raw').length, 1);
  assert.equal(requests.some(request => request.event === 'preview-pcb'), false, 'Preview must not switch native layers');
  const defaultPreview = await call('preview_pcb', {});
  assert.deepEqual([...await readFile(defaultPreview.image_path)].slice(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(requests.filter(request => request.event === 'get-pcb-raw').length, 2);
  assert.ok(!tools.some(tool => tool.name === 'search_reused_block'), 'Reusable block search is intentionally disabled');
  assert.deepEqual((await call('library_list', {})).libraries.map(library => library.libraryUuid), ['lcsc', 'user']);
  const search = await client.callTool({ name: 'component_search', arguments: { MPN: 'TEST-1K' } });
  const searchedComponent = JSON.parse(search.content[0].text).components[0];
  assert.equal('preview_recommended' in searchedComponent, false, 'Ordinary resistors do not need automatic pin review');
  assert.equal('preview_image_path' in searchedComponent, false);
  const capacitor = await call('component_search', { MPN: 'CAPACITOR' });
  assert.equal(capacitor.components[0].preview_recommended, true, 'Ambiguous capacitors still require review');
  const componentPng = await readFile(capacitor.components[0].preview_image_path);
  assert.deepEqual([...componentPng].slice(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
  const componentSvg = await readFile(capacitor.components[0].preview_image_path.replace(/\.png$/, '.svg'), 'utf8');
  const [, svgWidth, svgHeight] = /<svg[^>]*width="(\d+)" height="(\d+)"/.exec(componentSvg);
  assert.ok(componentPng.readUInt32BE(16) <= Math.min(Number(svgWidth), 1024), 'Component PNG is not enlarged beyond the SVG width');
  assert.ok(componentPng.readUInt32BE(20) <= Math.min(Number(svgHeight), 1200), 'Component PNG is not enlarged beyond the SVG height');
  assert.equal(search.content.some(item => item.type === 'image'), false, 'Search returns a path without attaching an image');
  assert.equal('preview' in JSON.parse(search.content[0].text), false);
  const named = await call('component_search', { MPN: 'NAMED' });
  assert.equal(named.components[0].pins[0].name, 'A');
  assert.equal('preview_recommended' in named.components[0], false);
  assert.equal('preview_image_path' in named.components[0], false);
  const namedPreview = await call('preview_component', { part_uuid: NAMED_UUID });
  const namedSvg = await readFile(namedPreview.image_path.replace(/\.png$/, '.svg'), 'utf8');
  const leftName = /<text x="(\d+)" y="\d+"[^>]*>A<\/text>/.exec(namedSvg);
  const rightName = /<text x="(\d+)" y="\d+"[^>]*>B<\/text>/.exec(namedSvg);
  const pinLines = [...namedSvg.matchAll(/<line x1="(\d+)" y1="\d+" x2="(\d+)" y2="\d+"\/>/g)];
  assert.ok(leftName && rightName && pinLines.length === 2, 'Named pin preview contains both pin leads and names');
  const leadXs = pinLines.flatMap(match => [Number(match[1]), Number(match[2])]);
  assert.ok(Number(leftName[1]) < Math.min(...leadXs), 'Left name stays outside the left pin lead');
  assert.ok(Number(rightName[1]) > Math.max(...leadXs), 'Right name stays outside the right pin lead');
  const failedPreview = await call('component_search', { MPN: 'PREVIEW_FAIL' });
  assert.equal(failedPreview.components[0].preview_recommended, true);
  assert.equal('preview_image_path' in failedPreview.components[0], false);
  assert.match(failedPreview.components[0].preview_error, /no symbol/i);
  const multiple = await client.callTool({ name: 'component_search', arguments: { MPN: 'MULTI' } });
  const multipleComponents = JSON.parse(multiple.content[0].text).components;
  assert.equal(multipleComponents.length, 2);
  assert.equal('preview_recommended' in multipleComponents[0], false, 'Mixed search still skips ordinary resistors');
  assert.equal(multipleComponents[1].preview_recommended, true);
  assert.ok(multipleComponents[1].preview_image_path, 'Ambiguous relay in the same search gets a preview');
  assert.equal(multiple.content.some(item => item.type === 'image'), false);
  const resolved = await client.callTool({ name: 'component_search', arguments: { part_uuid: PART_UUID } });
  assert.equal(JSON.parse(resolved.content[0].text).bestComponent.part_uuid, PART_UUID);
  assert.equal(JSON.parse(resolved.content[0].text).bestComponent.preview_recommended, true);
  assert.ok(JSON.parse(resolved.content[0].text).bestComponent.preview_image_path);
  assert.equal(resolved.content.some(item => item.type === 'image'), false);
  const componentPreview = await client.callTool({ name: 'preview_component', arguments: { part_uuid: RELAY_UUID } });
  const previewMetadata = JSON.parse(componentPreview.content[0].text);
  assert.deepEqual(Object.keys(previewMetadata), ['image_path']);
  assert.deepEqual([...await readFile(previewMetadata.image_path)].slice(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.match(await readFile(previewMetadata.image_path.replace(/\.png$/, '.svg'), 'utf8'), /RELAY.CONTACT/);
  assert.match(await readFile(previewMetadata.image_path.replace(/\.png$/, '.svg'), 'utf8'), />4<\/text>/);
  assert.equal(componentPreview.content.some(item => item.type === 'image'), false);
  const extracted = await call('extract_circuit_on_current_page', schematicInput.circuit);
  assert.ok(extracted.operation_id);
  assert.equal(extracted.sheetSpace.level, 'warning');
  assert.ok(requests.find(r => r.event === 'assemble-circuit').body.circuit.components.length);
  const circuitFile = join(directory, 'circuit.json');
  await writeFile(circuitFile, JSON.stringify(schematicInput.circuit));
  const extractedFromFile = await call('extract_circuit_on_current_page', { file_path: circuitFile });
  assert.deepEqual({ ...extractedFromFile, operation_id: undefined }, { ...extracted, operation_id: undefined });
  await assert.rejects(call('extract_circuit_on_current_page', {
    file_path: circuitFile, ...schematicInput.circuit,
  }), /either file_path or inline/);
  await writeFile(circuitFile, JSON.stringify({ add_components: 'invalid' }));
  const requestCount = requests.length;
  await assert.rejects(call('extract_circuit_on_current_page', { file_path: circuitFile }));
  assert.deepEqual(
    requests.slice(requestCount).map(request => request.event),
    ['get-command-target'],
    'Invalid file may resolve its operation target but must not dispatch document work',
  );
  currentSchematic = { components: schematicInput.circuit.add_components };
  const beautified = await call('beautify_schematic_on_current_page', { blocks: { divider: ['R1', 'R2'] }, draw_block_box: true });
  assert.ok(beautified.operation_id);
  assert.equal(beautified.checkpointId, 'before-beautify');
  const apply = requests.find(r => r.event === 'beautify-current-page');
  assert.equal(apply.body.checkpointId, 'before-beautify');
  assert.equal(apply.body.circuit.assembly_options.draw_blocks, true);
  await assert.rejects(call('extract_circuit_on_current_page', {
    ...schematicInput.circuit, add_reused_blocks: [{ block_uuid: 'disabled', parameters_to_recalc: [], ports: [] }],
  }), /Reusable blocks are not supported/);

  const sizes = await call('get_pcb_component_sizes', { includeAll: true });
  assert.match(sizes, /component_sizes/);
  assert.match(sizes, /selected: 2/);
  assert.match(sizes, /R1/);
  assert.match(sizes, /R2/);
  const file = join(directory, 'placement.js');
  await writeFile(file, [
    'board.rect(30, 20); block("divider", ["R1", "R2"], "generic");',
    'solderJumper("SJ1", { nets: ["A", "B"] });',
    'boardPad("debug", {',
    '  at: anchor("board.bottom"), offset: { x: 0, y: -2 }, layer: "multi", pitch: 1.27, rowPitch: 1.27,',
    '  pads: [[{ name: "GND", net: "GND", shape: "round", diameter: 1,',
    '    hole: { diameter: 0.3, offset: { x: 0.05, y: -0.02 } } }]],',
    '});',
  ].join('\n'));
  const result = await call('make_pcb_layout', { file, wait_ms: 55_000 });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.ok(result.operation_id);
  assert.ok(result.layoutId, JSON.stringify(result));
  assert.deepEqual([...await readFile(result.previewImagePath)].slice(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal((await call('wait_operation', { operation_id: result.operation_id, wait_ms: 1000 })).layoutId, result.layoutId);
  await call('assemble_pcb_layout_on_current_pcbdoc', { layoutId: result.layoutId });
  const board = requests.find(r => r.event === 'assemble-board').body.boardAssemble;
  assert.deepEqual(board.components.map(component => component.designator).sort(), ['R1', 'R2']);
  assert.deepEqual(board.pads.find(pad => pad.name === 'debug.GND').hole, { diameter: 0.3, x: 0.05, y: -0.02 });

  // A 35 x 20 mm outline drawn at (0, 0)-(35, 20) in EasyEDA is captured around its center (17.5, 10).
  const assertShifted = (actual, base, path) => {
    if (Array.isArray(base)) {
      assert.equal(actual.length, base.length, path);
      base.forEach((item, index) => assertShifted(actual[index], item, `${path}[${index}]`));
    } else if (base && typeof base === 'object') {
      assert.deepEqual(Object.keys(actual).sort(), Object.keys(base).sort(), path);
      for (const key of Object.keys(base)) {
        if (key === 'hole') assert.deepEqual(actual.hole, base.hole, `${path}.hole offset is relative`);
        else if (key === 'x' || key === 'y') assert.equal(actual[key], base[key] + (key === 'x' ? 17.5 : 10), `${path}.${key}`);
        else assertShifted(actual[key], base[key], `${path}.${key}`);
      }
    } else assert.equal(actual, base, path);
  };
  const originFile = join(directory, 'origin.js');
  for (const outline of ['preserve({ board: true });', 'board.rect(35, 20);']) {
    await writeFile(originFile, [
      outline, 'block("divider", ["R1", "R2"], "generic"); fixed("R1", { x: -8, y: 3, rotate: 90 });',
      'solderJumper("SJ1", { nets: ["A", "B"] });',
      'boardHole("mount", { at: anchor("board.top_left"), offset: { x: 3, y: 3 }, drill: 1.2 });',
      'boardPad("debug", { at: anchor("board.bottom"), offset: { x: 0, y: -2 }, layer: "multi", pitch: 1.27,',
      '  pads: [[{ name: "GND", net: "GND", shape: "round", diameter: 1, hole: { diameter: 0.3, offset: { x: 0.05, y: -0.02 } } }]] });',
    ].join('\n'));
    const assembled = [];
    // Without an origin (older extensions) the layout is assembled around (0, 0), as before.
    for (const origin of [undefined, { x: 17.5, y: 10 }]) {
      existingPlacement = { ...(origin ? { origin } : {}),
        board: { polygon: [{ x: -17.5, y: 10 }, { x: 17.5, y: 10 }, { x: 17.5, y: -10 }, { x: -17.5, y: -10 }] },
        components: [{ designator: 'R1', x: -12.5, y: -5, rotate: 0, layer: 'top' }, { designator: 'R2', x: 13, y: 5.75, rotate: 180, layer: 'top' }] };
      const layout = await call('make_pcb_layout', { file: originFile, wait_ms: 55_000 });
      assert.ok(layout.layoutId, JSON.stringify(layout));
      await call('assemble_pcb_layout_on_current_pcbdoc', { layoutId: layout.layoutId });
      assembled.push(requests.findLast(r => r.event === 'assemble-board').body.boardAssemble);
    }
    existingPlacement = undefined;
    const [base, moved] = assembled;
    assert.equal('board' in moved, outline.startsWith('board.'), `${outline} writes an outline only for a new board`);
    assert.deepEqual(base.components.map(component => component.designator).sort(), ['R1', 'R2']);
    assert.ok(base.components.some(component => component.designatorText), 'Designator text is assembled');
    assert.ok(base.pads.length >= 3 && base.vias.length === 1, JSON.stringify(base));
    assertShifted(moved, base, outline);
  }

  for (const localLayout of ['', 'localLayout: {R1:{x:0,y:0,rotate:0},R2:{x:5,y:0,rotate:0}},']) {
    const blockFile = join(directory, 'block-preview.js');
    const blockCode = `board.rect(40,30); block("divider", ["R1","R2"], "generic", {
      ${localLayout} fixed: {reference:"R1",x:5,y:3,rotate:90}
    });`;
    await writeFile(blockFile, blockCode + '\nsolver({previewBlock:"divider"});');
    const beforePreview = requests.filter(r => r.event === 'assemble-board').length;
    const preview = await call('make_pcb_layout', { file: blockFile, wait_ms: 55_000 });
    assert.equal(preview.kind, 'block-preview', JSON.stringify(preview));
    assert.equal(preview.layoutId, undefined, 'Block previews must not be stored as board assemblies');
    assert.equal(preview.blockPreview.placementOk, true, JSON.stringify(preview));
    assert.equal(preview.toolReport.status, 'preview');
    assert.deepEqual(preview.blockPreview.blocks, ['divider']);
    const reference = preview.blockPreview.placements.find(p => p.designator === 'R1');
    assert.deepEqual([reference.x, reference.y, reference.rotate], [5, 3, 90]);
    assert.deepEqual([...await readFile(preview.previewImagePath)].slice(0, 8), [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.match(await readFile(preview.previewSvgPath, 'utf8'), /Block preview: divider/);
    assert.equal((await call('wait_operation', { operation_id: preview.operation_id, wait_ms: 1000 })).kind, 'block-preview');
    assert.equal(requests.filter(r => r.event === 'assemble-board').length, beforePreview);
    await writeFile(blockFile, blockCode);
    const fixedLayout = await call('make_pcb_layout', { file: blockFile, wait_ms: 55_000 });
    assert.ok(fixedLayout.layoutId, JSON.stringify(fixedLayout));
  }

  const invalidFile = join(directory, 'invalid.js');
  await writeFile(invalidFile, 'invalid_call();');
  const invalid = await call('make_pcb_layout', { file: invalidFile, wait_ms: 55_000 });
  assert.match(invalid.content, /invalid_call/);
  assert.equal(invalid.layoutId, undefined);

  heldSnapshot = new Promise(resolve => { releaseSnapshot = resolve; });
  const pending = await call('make_pcb_layout', { file, wait_ms: 1000 });
  assert.equal(pending.status, 'running');
  const cancelled = await call('cancel_operation', { operation_id: pending.operation_id });
  assert.equal(cancelled.status, 'cancel_requested');
  releaseSnapshot();
  heldSnapshot = undefined;
  await assert.rejects(call('wait_operation', { operation_id: pending.operation_id, wait_ms: 1000 }), /Operation cancelled/);
  const recovered = await call('make_pcb_layout', { file, wait_ms: 55_000 });
  assert.ok(recovered.layoutId, JSON.stringify(recovered));
} catch (error) {
  if (stderr) console.error(stderr);
  throw error;
} finally {
  releaseSnapshot?.();
  if (editor && editor.readyState !== WebSocket.CLOSED) {
    const closed = once(editor, 'close');
    editor.terminate();
    await closed;
  }
  await client.close();
}
console.log('MCP stdio + WebSocket: MPN/UUID search, schematic, beautify, footprint resolution, native PCB, preview, assembly, wait/cancel and recovery passed.');
