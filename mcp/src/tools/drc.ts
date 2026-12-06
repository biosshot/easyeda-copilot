import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import * as z from 'zod/v4';
import { PcbDrcBundleSchema } from '@copilot/shared/types/pcb/drc.js';
import { Bridge } from "../bridge";
import { summarizeEasyEdaDrcBundle } from '../routing/easyeda-drc-adapter';
import { textResult } from "../utils/tool-result";
import { writeDrcRowsFile } from '../utils/drc-rows-file';
import { documentUuidInput, pcbDocumentUuidInput } from '../operations/document-target';
import { documentToolHandler, pcbDocumentToolHandler } from './handler';

/** Matches the extension's hang threshold: a run still going after 120 s is reported as aborted. */
const DRC_MAX_WAIT_S = 120;

export function registerDrcTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'get_pcb_drc_rules',
        {
            title: 'Get PCB DRC Rules',
            description: 'Return a compact routing-relevant view of the current EasyEDA PCB DRC rules: global limits, net classes, differential pairs, equal-length groups, and explicit net overrides. Pass document_uuid (a PCB UUID) or open the PCB first.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async () => {
            const bundle = PcbDrcBundleSchema().parse(await bridge.requestEasyEda('get-pcb-drc-rules'));
            return textResult(summarizeEasyEdaDrcBundle(bundle));
        }),
    );

    server.registerTool(
        'check_pcb_drc',
        {
            title: 'Check PCB DRC',
            description: 'Run native EasyEDA PCB DRC on the open PCB. Returns {status, started_at, ...}. '
                + 'status "done" adds categories: compact grouped violations with full counts, truncated: true only when details are omitted, object labels, messages, primitive_ids, rule_name, layer, pos ([x, y] in mm, get_current_pcb frame), obj_type and min_distance/should_be when supplied by EasyEDA. '
                + 'One check runs per PCB: a call while it runs joins it instead of starting another. status "running" means wait_s passed; call again to collect the same run (started_by_earlier_call marks a result started before this call). Do not edit copper while a check runs. '
                + 'status "aborted" means EasyEDA DRC hung after an editor exception: make this PCB the active tab (open_document), call sync_current_document (it saves, closes and reopens the active tab), then retry. '
                + 'bbox filters by pos; all_rows_file writes every finding to a file. Resolve primitive_ids through the PCB API before editing. Does not rebuild pours. '
                + 'Results can be stale: connection counts taken right after creating vias or copper may lag, so re-run after sync_current_document before acting on them. '
                + 'A No Connection row names a ratline end; look for the same net in another area. '
                + 'Copper Region(Filled) errors after new vias mean stale fills: rebuild every pour the vias cross, inner layers included. The detail budget is shared across groups per category, with at least one item per nonempty group. Pass document_uuid (a PCB UUID) or open the PCB first.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                limit: z.number().min(1).max(200).default(24).describe('Maximum number of violations to return per category, split across rule groups.'),
                bbox: z.object({
                    x: z.number().describe('Left edge in mm, get_current_pcb frame.'),
                    y: z.number().describe('Lower Y edge in mm, get_current_pcb frame.'),
                    width: z.number().positive().describe('Width in mm.'),
                    height: z.number().positive().describe('Height in mm.'),
                }).optional().describe('Keep only findings whose pos lies in this window; counts and truncation describe the filtered set. Findings without a position are dropped.'),
                wait_s: z.number().min(1).max(DRC_MAX_WAIT_S).default(45).describe(`Seconds to wait for the native check (max ${DRC_MAX_WAIT_S}). If it is still going, status is "running": call again to collect the same run. A run going for ${DRC_MAX_WAIT_S} s or more is reported as "aborted" instead, so the maximum wait on a slow check ends in "aborted".`),
                all_rows_file: z.boolean().default(false).describe('Also write every (filtered) finding as one compact row to a JSON file and return its path. Use it to diff runs.'),
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async ({ limit, bbox, all_rows_file, wait_s }) => {
            const result = await bridge.requestEasyEda('check-pcb-drc', {
                limit, wait_ms: wait_s * 1000, ...(bbox ? { bbox } : {}), ...(all_rows_file ? { rows: true } : {}),
            }) as { status?: string; rows?: unknown[] };
            if (result.status !== 'done' || !all_rows_file) return textResult(result);
            const { rows, ...rest } = result;
            return textResult({ ...rest, all_rows_file: await writeDrcRowsFile(rows ?? []) });
        }),
    );

    server.registerTool(
        'check_schematic_drc',
        {
            title: 'Check Schematic DRC',
            description: 'Run native EasyEDA schematic DRC (strict, without opening its panel). Returns {status: "pass" | "warnings" | "errors" | "unknown", counts, note}. '
                + 'counts is per native type as EasyEDA reports it, e.g. {fatalError: 2, warn: 5}; types without findings are omitted. '
                + 'The check covers the whole project, whichever page is used; with a linked PCB tab active it runs on the schematic and returns to the PCB. '
                + 'EasyEDA supplies counts only, no messages or positions: open its DRC panel for the list. '
                + 'details holds any result row that is not a count, up to limit. status "unknown" means some rows could not be read as findings of a type (unread_rows): it is never a pass, read details. '
                + 'A pass does not prove every flag or port is connected; also check get_schematic({ include_geometry: true }) warnings and unconnected pins. '
                + 'Pass document_uuid (a schematic page or linked PCB UUID) or pin_document to run it from a document other than the active tab.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                limit: z.number().int().min(1).max(200).default(24).describe('Maximum number of non-count result rows returned in details.'),
                document_uuid: documentUuidInput('schematic page or linked PCB'),
            }),
        },
        documentToolHandler(bridge, async ({ limit }) => textResult(await bridge.requestEasyEda('check-schematic-drc', { limit }))),
    );
}
