import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import { Bridge } from '../bridge';
import { textResult } from '../utils/tool-result';
import { managedMutationHandler } from './handler';

export function registerReplaceComponentTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'replace_component_device',
        {
            title: 'Replace Placed Component Device',
            description: 'Replace the device (symbol + footprint) of one or more already-placed schematic components while preserving position, rotation, mirror, designator and unique id. Connection wires are moved when the new symbol shifts a pin by a small amount. The replacement is refused, leaving the old component untouched, if the pin counts differ, if no pin correspondence can be found, or if a pin lands outside tolerance. The PCB is not touched: a device swap changes the footprint, so run import_pcb_changes afterwards and confirm the dialog, then re-check PCB poses, pad nets and DRC.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({
                designators: z.array(z.string().min(1)).min(1).describe(
                    'Designators of placed components on the current schematic page, e.g. ["RJ1","RJ2"]. A multi-part base designator also matches its sections (U1 matches U1.1).',
                ),
                device: z.object({
                    libraryUuid: z.string().min(1).describe('Device library uuid.'),
                    uuid: z.string().min(1).describe('Device uuid inside that library.'),
                }).optional().describe('Explicit device reference. Takes precedence over partNumber.'),
                partNumber: z.string().min(1).optional().describe(
                    'LCSC part number such as C25168873, or an exact manufacturer part number. Resolved through the library search and rejected if the match is missing or ambiguous.',
                ),
            }),
        },
        managedMutationHandler(bridge, 'replace_component_device', async ({ designators, device, partNumber }) => textResult(
            await bridge.requestEasyEda('replace-component', { designators, device, partNumber }),
        )),
    );
}
