import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import * as z from 'zod/v4';
import { Bridge } from "../../bridge";
import { textResult } from "../../utils/tool-result";
import { SKILL_DOC_PATH } from "../../utils/dirs";
import { registerPcbLayoutTools } from "./pcb-layout";
import { registerPcbPreviewTools } from "./pcb-preview";
import { registerPcbRoutingTools } from "./pcb-routing";
import { registerPcbValidationTools } from "./pcb-validation";
import { pcbDocumentUuidInput } from '../../operations/document-target';
import { pcbDocumentToolHandler, toolHandler } from '../handler';
import { registerPcbAnalysisTools } from './pcb-analysis';

function isDryRunReply(value: unknown): boolean {
    const status = (value as { status?: unknown } | null)?.status;
    return status === 'dry_run' || status === 'no_dialog' || status === 'no_rows';
}

export function registerPcbTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'get_pcb_stack_layers',
        {
            title: 'Get PCB Stack Layers',
            description: 'Return the current PCB copper layer count and active signal routing layers. Pass document_uuid (a PCB UUID) or open the PCB first, and inspect this before writing router DSL layer constraints. Layers carry inactive_transparency; warnings flags a display setting that hides vias and holes (inactive layers fully transparent) and gives the execute_js fix.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                document_uuid: pcbDocumentUuidInput(),
            }),
        },
        pcbDocumentToolHandler(bridge, async () => {
            const result = await bridge.requestEasyEda('get-pcb-stack-layers');
            return textResult(result);
        }),
    );

    server.registerTool(
        'import_pcb_changes',
        {
            title: 'Import PCB Changes',
            description: `Import schematic changes into the currently opened PCB document. If schematic_uuid is omitted, EasyEDA uses the schematic linked to the same board. Open the target PCB document first. Without dry_run or auto_apply, EasyEDA's import dialog waits for the user: stop and ask them to confirm it. Follow the returned message; applied reflects only component count/designator changes, and alreadyInSync means no dialog appeared and nothing changed. auto_apply: true clicks Apply Changes itself; use it only when the user authorised the sync, and continue only if applyClicked and dialogClosed are true. With dry_run: true the extension opens the dialog, reads its change rows (group|action|object|before|after|ticked; the group is the part's designator, e.g. C1|Add Component|C1|-|C1|true), closes it with Cancel and imports no change row: it returns count, changes, groups, rules_ticked (null when the box was not found; that refuses too) and a verdict (would_apply or refused, with reasons) checked against allow (regular expressions every row must match) and expect_count. status no_dialog means EasyEDA opened no dialog (nothing to import, or the import failed), not zero rows. dialog_left_open means Cancel did not close it: cancel it in EasyEDA. Opening the dialog can still change the PCB (EasyEDA fills empty component Unique IDs, unsaved): source_changed reports a difference seen between the sources read before and after; restore a checkpoint saved before the dry run to undo it. For PCB docs, read the local docs folder: ${SKILL_DOC_PATH}`,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            // Strict: a misspelt dry_run must be refused, not dropped, or the call opens the dialog for a real import.
            inputSchema: z.object({
                schematic_uuid: z.string().min(1).optional().describe('Optional schematic UUID to import changes from.'),
                dry_run: z.boolean().optional().describe('List the changes the import would make, then cancel the dialog. No change row is imported; EasyEDA may still fill empty component Unique IDs (see source_changed).'),
                allow: z.array(z.string().min(1)).max(100).optional().describe('With dry_run: regular expressions; the verdict is refused when a change row matches none of them. Rows read "group|action|object|before|after|ticked", e.g. "R1|Update Property|R1:Value|10k|4.7k|true"; match the action and object, e.g. "\\|Add Component\\|", not the last field.'),
                expect_count: z.number().int().min(0).optional().describe('With dry_run: the verdict is refused unless there are exactly this many change rows.'),
                auto_apply: z.boolean().optional().describe('Apply pending schematic changes without a human click by confirming EasyEDA import dialog. Use only when user authorised sync; import can be irreversible. Not with dry_run.'),
            }).strict(),
        },
        toolHandler(bridge, async ({ schematic_uuid, dry_run, allow, expect_count, auto_apply }) => {
            if (dry_run === true && auto_apply === true) {
                throw new Error('dry_run and auto_apply cannot be combined: a dry run never imports. Run the dry run first, then call again with auto_apply only.');
            }
            if (dry_run !== true && (allow !== undefined || expect_count !== undefined)) {
                throw new Error('allow and expect_count only check a dry run: pass dry_run: true. They are not checked when the import is applied.');
            }
            for (const pattern of allow ?? []) {
                try { new RegExp(pattern); } catch (error) {
                    throw new Error(`allow pattern ${JSON.stringify(pattern)} is not a valid regular expression: ${(error as Error).message}`);
                }
            }
            const result = await bridge.requestEasyEda('import-pcb-changes', {
                schematicUuid: schematic_uuid,
                ...(dry_run === true ? { dryRun: true, allow, expectCount: expect_count }
                    : auto_apply !== undefined ? { autoApply: auto_apply } : {}),
            });
            if (dry_run === true && !isDryRunReply(result)) {
                // An extension without dry-run support ignored the flag and opened the dialog for a real import.
                return textResult({
                    status: 'unsupported',
                    extension_reply: result,
                    notes: ['This EasyEDA extension does not support dry_run: it opened the Import Changes dialog instead. Click Cancel in EasyEDA, then update the extension.'],
                });
            }
            return textResult(result);
        }),
    );

    registerPcbLayoutTools(server, bridge);
    registerPcbValidationTools(server, bridge);
    registerPcbPreviewTools(server, bridge);
    registerPcbRoutingTools(server, bridge);
    registerPcbAnalysisTools(server, bridge);
}
