import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import * as z from 'zod/v4';
import { PcbLayerNameSchema, pcbLayerId } from "@copilot/shared/types/pcb/shared";
import type { PcbGeometryDump } from "@copilot/shared/types/pcb/geometry";
import type { RawPcb } from "@copilot/shared/types/pcb/raw";
import { savePcbPreview } from "../../pcb-preview";
import { Bridge } from "../../bridge";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DOCS_DIR, TEMP_DIR } from "../../utils/dirs";
import { textResult } from "../../utils/tool-result";
import { ExplainPCB } from "@copilot/shared/types/pcb/explain";
import { pcbDocumentUuidInput } from '../../operations/document-target';
import { pcbDocumentToolHandler } from '../handler';

export const NO_OUTLINE_NOTE = 'No board outline: framed on all copper and parts; zoom bbox rel is relative to that extent.';

export function registerPcbPreviewTools(server: McpServer, bridge: Bridge) {

    const BboxMmSchema = z.object({
        x: z.number().describe('X coordinate in millimeters.'),
        y: z.number().describe('Y coordinate in millimeters.'),
        width: z.number().positive().describe('Width in millimeters.'),
        height: z.number().positive().describe('Height in millimeters.'),
        unit: z.literal('mm').optional().default('mm').describe('Unit type.'),
    });

    const BboxRelSchema = z.object({
        x: z.number().min(0).max(1).describe('Relative X (0..1) of the board bounding box.'),
        y: z.number().min(0).max(1).describe('Relative Y (0..1) of the board bounding box.'),
        width: z.number().min(0).max(1).describe('Relative width (0..1) of the board bounding box.'),
        height: z.number().min(0).max(1).describe('Relative height (0..1) of the board bounding box.'),
        unit: z.literal('rel').describe('Relative unit marker.'),
    });

    const BboxSchema = z.union([BboxMmSchema, BboxRelSchema]);

    const ZoomTargetSchema = z.discriminatedUnion('mode', [
        z.object({ mode: z.literal('full') }),
        z.object({ mode: z.literal('net'), net: z.string().min(1).describe('Net name to zoom to.') }),
        z.object({ mode: z.literal('component'), designator: z.string().min(1).describe('Component designator to zoom to, e.g. U1.') }),
        z.object({ mode: z.literal('bbox'), bbox: BboxSchema.describe('Bounding box in mm or relative units.') }),
    ]);

    server.registerTool(
        'preview_pcb',
        {
            title: 'Preview PCB',
            description: 'Render a PNG preview of the open PCB from PCB primitives using the Copilot renderer. Requires EasyEDA 3+. Supports layer filtering and custom highlight colors. Returns image_path and notes. A PCB without a board outline is framed on all copper and parts. This preview does not verify actual filled copper. Pass document_uuid (a PCB UUID) or open the PCB first.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                layers: z.array(PcbLayerNameSchema().or(z.literal('all'))).default(['all']).describe('Layers to render, e.g. ["TOP"], ["BOTTOM"], ["TOP","BOTTOM"], or ["all"]. Use uppercase layer names; only "all" is lowercase.'),
                highlight_net: z.string().optional().describe('Optional net name to highlight.'),
                highlight_component: z.string().optional().describe('Optional component designator to highlight.'),
                highlight_net_colors: z.record(z.string(), z.string()).optional().describe('Optional net-to-color map, e.g. {"BAT+":"#ff0000","GND":"#00ff00"}.'),
                highlight_component_colors: z.record(z.string(), z.string()).optional().describe('Optional designator-to-color map, e.g. {"U1":"#ff0000"}.'),
                zoom: ZoomTargetSchema.default({ mode: 'full' }).describe('Zoom target: full board, a net, a component, or a bbox.'),
                padding_mm: z.number().min(0).max(100).default(2).describe('Padding around the rendered area in millimeters.'),
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async (input) => {
            await mkdir(TEMP_DIR, { recursive: true });
            const fileName = join(TEMP_DIR, 'pcbprev-' + crypto.randomUUID().slice(0, 6));
            // Native layer switching depends on window focus. Keep rendering locally
            // until EasyEDA can reliably capture requested layers in the background.
            const data = await bridge.requestEasyEda('get-pcb-raw') as RawPcb;
            const { pngPath } = await savePcbPreview(data, {
                layers: input.layers,
                highlightNets: input.highlight_net ? [input.highlight_net] : [],
                highlightComponents: input.highlight_component ? [input.highlight_component] : [],
                highlightNetColors: input.highlight_net_colors || {},
                highlightComponentColors: input.highlight_component_colors || {},
                zoom: input.zoom,
                paddingMm: input.padding_mm,
                show: {},
                widthPx: 1024,
            }, fileName);
            return textResult({ image_path: pngPath, notes: [
                'Copilot preview includes native poured-fill geometry when readable. It does not rebuild pours or certify fill freshness/completeness. Custom highlight colors are supported.',
                ...(data.board ? [] : [NO_OUTLINE_NOTE]),
            ] });
        }),
    );

    server.registerTool(
        'inspect_net',
        {
            title: 'Inspect PCB Net',
            description: 'Inspect a net on the open PCB. Returns one net summary: net, found, pads (net membership), layer, length (sum of line and arc lengths), vias (count), width (min/max, or null without tracks), segments (line and arc count), optional bbox of tracks/vias, polygons (source outlines), and drc (violation_count, truncated, violations, plus started_by_earlier_call and warning as in check_pcb_drc; or status "running"/"aborted" with a hint when the shared native DRC run has not finished, see check_pcb_drc). MULTI denotes through vias. Read connection failures in native drc.violations; no connections are inferred from geometry. Includes unrouted and via-only nets. Pass document_uuid (a PCB UUID) or open the PCB first.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                net: z.string().min(1).describe('Net name to inspect.'),
                drc_limit: z.number().int().min(1).max(200).default(24).describe('Maximum returned native DRC details for this net, after net filtering. violation_count uses the full matching result.'),
                drc_wait_s: z.number().min(0).max(120).default(45).describe('Seconds to wait for the native DRC run before returning the geometry with drc.status "running" ("aborted" once the run has gone 120 s).'),
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async ({ net, drc_limit, drc_wait_s }) => {
            const result = await bridge.requestEasyEda('inspect-net', { net, drc_limit, drc_wait_ms: drc_wait_s * 1000 });
            return textResult(result);
        }),
    );

    server.registerTool(
        'inspect_component',
        {
            title: 'Inspect PCB Component',
            description: 'Return a PCB component by designator: x/y (origin, not the bbox centre), rotate (degrees, as the editor reports it), layer, primitive_id, pads (net membership), bbox (mm, axis-aligned and including silkscreen, so a 45-degree part reads larger), pad_positions (pad, x, y, net, layer, rotation) and the nearest neighboring components within the given radius. Pass document_uuid (a PCB UUID) or open the PCB first.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                designator: z.string().min(1).describe('Component designator to inspect, e.g. R1.'),
                radius: z.number().min(0.1).max(100).default(10).describe('Search radius in millimeters for nearest components.'),
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async ({ designator, radius }) => {
            const result = await bridge.requestEasyEda('inspect-component', { designator, radius });
            return textResult(result);
        }),
    );

    server.registerTool(
        'get_current_pcb',
        {
            title: 'Get EasyEDA PCB',
            description: `Read a PCB overview from native primitives through the connected MCP interface; not an atomic revision snapshot. Pass document_uuid (a PCB UUID) or open the PCB first. Coordinates are mm in the native PCB frame, not the normalized routing frame. Components carry rotate and primitive_id; use inspect_component for the bbox and pad positions of one part. For edits, resolve exact primitive IDs and reread their native poses. wires contains copper statistics grouped by net; pads lists net membership; polygons are source outlines, not rebuilt fill geometry. Use native DRC for connectivity. Responses over 8 KiB are saved to a file. include_geometry: true instead writes a per-primitive dump (tracks, non-copper lines, arcs, vias, parts with pads and holes, pours, poured fills, regions, board outline, other polylines; no text, images or dimensions; ids, mm, native layer ids) to a JSON file and returns saved_to with counts; bbox, layers and nets narrow it. Format: ${join(DOCS_DIR, 'execution', 'shapely-geometry.md')}`,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                include_geometry: z.boolean().default(false)
                    .describe('Write the per-primitive geometry dump to a JSON file and return its path and counts instead of the overview.'),
                bbox: z.object({
                    x: z.number().describe('Lower-left X in mm.'),
                    y: z.number().describe('Lower-left Y in mm.'),
                    width: z.number().positive().describe('Width in mm.'),
                    height: z.number().positive().describe('Height in mm.'),
                }).strict().optional().describe('With include_geometry: keep primitives that reach this window (native frame, Y up). Parts are read only when their origin is within 10 mm of it (warnings count the pads of unread parts that reach it); the board outline is always kept.'),
                layers: z.array(z.union([z.string().min(1), z.number().int().positive()])).min(1).max(100).optional()
                    .describe('With include_geometry: layer names ("TOP", "INNER_2", "TOP_SILKSCREEN"...) or native ids to keep. Multi-layer pads and vias stay with any copper layer.'),
                nets: z.array(z.string().min(1)).min(1).max(1000).optional()
                    .describe('With include_geometry: nets to keep. Parts are kept when one of their pads is on these nets; regions and the outline are always kept.'),
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async ({ include_geometry, bbox, layers, nets }: {
            include_geometry?: boolean; bbox?: { x: number; y: number; width: number; height: number }; layers?: Array<string | number>; nets?: string[];
        }) => {
            if (!include_geometry) {
                if (bbox || layers || nets) throw new Error('bbox, layers and nets need include_geometry: true.');
                return textResult(await bridge.requestEasyEda('get-pcb') as ExplainPCB);
            }
            const layerIds = layers?.map(layer => {
                const id = pcbLayerId(layer);
                if (id === undefined) throw new Error(`Unknown layer ${JSON.stringify(layer)}: use a name such as "TOP", "INNER_2" or "TOP_SILKSCREEN", or a native layer id.`);
                return id;
            });
            const request = { ...(bbox ? { bbox } : {}), ...(layerIds ? { layers: [...new Set(layerIds)] } : {}), ...(nets ? { nets } : {}) };
            const dump = await bridge.requestEasyEda('get-pcb-geometry', request) as PcbGeometryDump;
            const directory = join(TEMP_DIR, 'pcb-geometry');
            const saved_to = join(directory, `${randomUUID()}.json`);
            await mkdir(directory, { recursive: true });
            await writeFile(saved_to, JSON.stringify(dump), { flag: 'wx' });
            return textResult({
                saved_to, format: dump.format, units: dump.units, fill_ring_is_stroke_centerline: dump.fill_ring_is_stroke_centerline,
                filter: dump.filter, layers: dump.layers, counts: dump.counts,
                ...(dump.warnings?.length ? { warnings: dump.warnings } : {}),
            });
        }),
    );

}
