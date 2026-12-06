import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { EditPcbOpSchema, EditPcbRequestSchema } from '@copilot/shared/types/edit-pcb';
import { Bridge } from '../bridge';
import { join } from 'node:path';
import { DOCS_DIR } from '../utils/dirs';
import { textResult } from '../utils/tool-result';
import { managedMutationHandler } from './handler';
import { pcbDocumentUuidInput } from '../operations/document-target';

export const EDIT_PCB_INPUT = z.object({
    ops: z.array(EditPcbOpSchema()).min(1).max(500).optional()
        .describe('Edits applied in order, in mm in the native PCB frame (Y up), as get_current_pcb reports. Tracks, arcs, vias and polylines are primitive ids; parts are designators or primitive ids.'),
    dry_run: z.boolean().default(false)
        .describe('Validate and resolve every op, return the plan, change nothing.'),
    file_path: z.string().min(1).optional()
        .describe('Path to a UTF-8 JSON file holding either an ops array or { ops, dry_run }. Provide either file_path or ops.'),
    document_uuid: pcbDocumentUuidInput('edit'),
});

/** Resolve inline or file input to one validated request. */
export async function readEditPcbRequest(args: Omit<z.infer<typeof EDIT_PCB_INPUT>, 'document_uuid'>) {
    if ((args.file_path === undefined) === (args.ops === undefined)) {
        throw new Error('Provide either file_path or ops, not both.');
    }
    if (args.file_path === undefined) return EditPcbRequestSchema().parse({ ops: args.ops, dry_run: args.dry_run });
    const raw = JSON.parse(await readFile(args.file_path, 'utf8')) as unknown;
    const request = EditPcbRequestSchema().parse(Array.isArray(raw) ? { ops: raw } : raw);
    return { ...request, dry_run: args.dry_run || request.dry_run };
}

export function registerEditPcbTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'edit_pcb',
        {
            title: 'Edit PCB',
            description: `Apply a batch of native edits to the open EasyEDA PCB in one checkpoint. All lengths and coordinates are mm in the native PCB frame (Y up), the frame get_current_pcb reports. Ops: track (copper), via, polyline (silkscreen, outline, document and other non-copper layers), delete (tracks, arcs, vias, polylines by id), set_track, set_via, set_polyline and place (move, turn or flip a part; returns its pads). Every write is read back; merged or split tracks are reported as created, changed and deleted ids. Every op is validated first; any failure rolls back the checkpoint and names the failed op. Pours are not refilled. dry_run returns the resolved plan only. Pass document_uuid (a PCB UUID) or open the PCB first; the pin_document pin is not used. Runs as a managed operation, waits up to 50 seconds, and always returns operation_id. For op details read: ${join(DOCS_DIR, 'pcb-layout', 'edit-pcb.md')}`,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: EDIT_PCB_INPUT,
        },
        managedMutationHandler(bridge, 'edit_pcb', async args => {
            const request = await readEditPcbRequest(args);
            return textResult(await bridge.requestEasyEda('edit-pcb', request as unknown as Record<string, unknown>));
        }, { addressable: true, usePin: false }),
    );
}
