import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import * as z from 'zod/v4';
import { Bridge } from "../bridge";
import { textResult } from "../utils/tool-result";
import { documentToolHandler, toolHandler } from './handler';
import { documentUuidInput } from '../operations/document-target';

export function registerCheckpointTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'list_checkpoints',
        {
            title: 'List EasyEDA Checkpoints',
            description: 'List saved checkpoints with names, newest first. Defaults to limit 16 and offset 0; use offset to page through older checkpoints.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                limit: z.number().int().min(1).max(512).optional(),
                offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
            }),
        },
        toolHandler(bridge, async ({ limit, offset }) => {
            const result = await bridge.requestEasyEda('checkpoint-list', { limit, offset });
            return textResult(result);
        }),
    );

    server.registerTool(
        'save_checkpoint_for_current_page',
        {
            title: 'Save EasyEDA Checkpoint',
            description: 'Save a checkpoint for the current EasyEDA document. Give it a short descriptive name for recovery; only describe checks as passed after verification. Restore by the returned ID, even when names match.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({
                name: z.string().trim().max(200).optional(),
                document_uuid: documentUuidInput(),
            }),
        },
        documentToolHandler(bridge, async ({ name }) => {
            const result = await bridge.requestEasyEda('checkpoint-save', { name });
            return textResult(result);
        }),
    );

    server.registerTool(
        'restore_checkpoint_for_current_page',
        {
            title: 'Restore EasyEDA Checkpoint',
            description: 'Restore one checkpoint by id in EasyEDA. The document is read back and compared with the checkpoint; restored is true only when they match, otherwise verification.difference counts the differing records by type. On a PCB, region rule fields the restore lost are written back from the region rules saved with the checkpoint (region_rules_reapplied), and restore_mismatch names the differing records. region_rules_warning means EasyEDA can still drop the region rule assignments of the PCB at the next save even though they read back now: check them after saving. This explicit restore overwrites every later change on that page, including other people\'s; use it after an automatic rollback was refused (ROLLBACK_REFUSED) only once those changes may be discarded.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            // Strict: a misspelt key (checkpoint_id) would otherwise be dropped and the newest checkpoint restored.
            inputSchema: z.object({
                id: z.string().optional().describe('Checkpoint id from list_checkpoints. Without it, the newest checkpoint of the page is restored.'),
                document_uuid: documentUuidInput('document the checkpoint belongs to'),
            }).strict(),
        },
        documentToolHandler(bridge, async ({ id }) => {
            const result = await bridge.requestEasyEda('checkpoint-restore', { checkpointId: id });
            return textResult(result);
        }),
    );
}
