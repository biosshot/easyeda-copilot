import { readFile } from 'node:fs/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { EditSchematicOpSchema, EditSchematicRequestSchema } from '@copilot/shared/types/edit-schematic';
import { Bridge } from '../bridge';
import { join } from 'node:path';
import { DOCS_DIR } from '../utils/dirs';
import { textResult } from '../utils/tool-result';
import { managedMutationHandler } from './handler';
import { documentUuidInput } from '../operations/document-target';

export const EDIT_SCHEMATIC_INPUT = z.object({
    ops: z.array(EditSchematicOpSchema()).min(1).max(500).optional()
        .describe('Edits applied in order. Pins are "U4.12" or "U4.REF_SEL"; parts are designators; flags, ports, wires and texts are primitive ids.'),
    dry_run: z.boolean().default(false)
        .describe('Validate and resolve every op, return the plan, change nothing.'),
    file_path: z.string().min(1).optional()
        .describe('Path to a UTF-8 JSON file holding either an ops array or { ops, dry_run }. Provide either file_path or ops.'),
    document_uuid: documentUuidInput('schematic page'),
});

/** Resolve inline or file input to one validated request. */
export async function readEditSchematicRequest(args: Omit<z.infer<typeof EDIT_SCHEMATIC_INPUT>, 'document_uuid'>) {
    if ((args.file_path === undefined) === (args.ops === undefined)) {
        throw new Error('Provide either file_path or ops, not both.');
    }
    if (args.file_path === undefined) return EditSchematicRequestSchema().parse({ ops: args.ops, dry_run: args.dry_run });
    const raw = JSON.parse(await readFile(args.file_path, 'utf8')) as unknown;
    const request = EditSchematicRequestSchema().parse(Array.isArray(raw) ? { ops: raw } : raw);
    return { ...request, dry_run: args.dry_run || request.dry_run };
}

export function registerEditSchematicTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'edit_schematic',
        {
            title: 'Edit Schematic',
            description: `Apply a batch of native edits to the current EasyEDA schematic page in one checkpoint. Set document_uuid (or pin_document) to edit a page other than the active tab. Ops: move, move_by, rotate, delete (parts, wires, flags, ports, texts), wire (orthogonal, no net label), flag (power/ground), port, label (named wire stub on a pin), add (place an LCSC part; wire it in a later batch), no_connect, set_prop (designator, value, DNP, properties), set_net (rename a flag or port net, or name a wire) and page_size. Every op is validated first; any failure restores the checkpoint and names the failed op. dry_run returns the resolved plan only. Runs as a managed operation, waits up to 50 seconds, and always returns operation_id. For op details read: ${join(DOCS_DIR, 'schematic', 'edit-schematic.md')}`,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: EDIT_SCHEMATIC_INPUT,
        },
        managedMutationHandler(bridge, 'edit_schematic', async args => {
            const request = await readEditSchematicRequest(args);
            return textResult(await bridge.requestEasyEda('edit-schematic', request as unknown as Record<string, unknown>));
        }, { addressable: true }),
    );
}
