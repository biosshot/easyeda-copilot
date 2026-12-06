import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import type { Bridge } from '../bridge';
import { findProjectDocument } from '../operations/document-target';
import { textResult } from '../utils/tool-result';
import { toolHandler } from './handler';

export function registerDocumentPinTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'pin_document',
        {
            title: 'Pin EasyEDA Document',
            description: 'Pin one document for this MCP process. Schematic tools and execute_js then act on it without document_uuid, '
                + 'even when another agent or the user switches editor tabs; EasyEDA opens it per command and returns to the previous tab. '
                + 'An explicit document_uuid still wins. Pass null to unpin. Selecting another EasyEDA instance clears the pin. '
                + 'PCB tools ignore the pin and act on the active tab unless they are given document_uuid; open_document is not affected.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                document_uuid: z.string().trim().min(1).max(256).nullable()
                    .describe('Schematic page, PCB or panel UUID from get_current_project_info, or null to unpin.'),
            }),
        },
        toolHandler(bridge, async ({ document_uuid }: { document_uuid: string | null }) => {
            if (!bridge.pinDocument) throw new Error('This bridge does not support document pins.');
            if (document_uuid === null) {
                const previous = bridge.getPinnedDocumentUuid?.();
                bridge.pinDocument(null);
                return textResult({ pinned_document_uuid: null, ...(previous ? { unpinned: previous } : {}) });
            }
            // Validate against the open project without switching tabs.
            const project = await bridge.requestEasyEda('get-current-project-info');
            const document = findProjectDocument(project, document_uuid);
            if (!document) {
                throw new Error(`Document ${document_uuid} is not in the open EasyEDA project. Use a UUID from get_current_project_info.`);
            }
            bridge.pinDocument(document_uuid);
            return textResult({
                pinned_document_uuid: document_uuid,
                ...(typeof document.name === 'string' ? { name: document.name } : {}),
            });
        }),
    );
}
