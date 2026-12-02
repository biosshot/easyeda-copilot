import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import * as z from 'zod/v4';
import { Bridge } from "../../bridge";
import { textResult } from "../../utils/tool-result";
import { SKILL_DOC_PATH } from "../../utils/dirs";
import { registerPcbLayoutTools } from "./pcb-layout";
import { registerPcbPreviewTools } from "./pcb-preview";
import { registerPcbRoutingTools } from "./pcb-routing";
import { registerPcbValidationTools } from "./pcb-validation";
import { toolHandler } from '../handler';
import { registerPcbAnalysisTools } from './pcb-analysis';

export function registerPcbTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'get_pcb_stack_layers',
        {
            title: 'Get PCB Stack Layers',
            description: 'Return the current PCB copper layer count and active signal routing layers. Open the target PCB document first and inspect this before writing router DSL layer constraints.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({}),
        },
        toolHandler(bridge, async () => {
            const result = await bridge.requestEasyEda('get-pcb-stack-layers');
            return textResult(result);
        }),
    );

    server.registerTool(
        'import_pcb_changes',
        {
            title: 'Import PCB Changes',
            description: `Import schematic changes into the currently opened PCB document. Without auto_apply, EasyEDA's import dialog waits for the user: stop and ask them to confirm it. Follow the returned message; applied reflects only component count/designator changes. If schematic_uuid is omitted, EasyEDA uses the schematic linked to the same board. Open the target PCB document first. For PCB docs, read the local docs folder: ${SKILL_DOC_PATH}`,
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({
                schematic_uuid: z.string().min(1).optional().describe('Optional schematic UUID to import changes from.'),
                auto_apply: z.boolean().optional().describe('Apply pending schematic changes without a human click by confirming EasyEDA import dialog. Use only when user authorised sync; import can be irreversible.'),
            }),
        },
        toolHandler(bridge, async ({ schematic_uuid, auto_apply }) => {
            const result = await bridge.requestEasyEda('import-pcb-changes', {
                schematicUuid: schematic_uuid,
                autoApply: auto_apply,
            });
            return textResult(result);
        }),
    );

    registerPcbLayoutTools(server, bridge);
    registerPcbValidationTools(server, bridge);
    registerPcbPreviewTools(server, bridge);
    registerPcbRoutingTools(server, bridge);
    registerPcbAnalysisTools(server, bridge);
}
