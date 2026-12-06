import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import * as z from 'zod/v4';
import type { Bridge } from '../bridge';
import { PAGE_LEASE_DEFAULT_TTL_MS, PAGE_LEASE_MAX_REASON_LENGTH, PAGE_LEASE_MAX_TTL_MS } from '../bridge/page-leases';
import { captureTarget } from '../operations/target';
import { textResult } from '../utils/tool-result';
import { toolHandler } from './handler';

const DocumentUuidSchema = z.string().trim().min(1).max(200).optional()
    .describe('Document UUID from get_current_project_info. Defaults to the active document of the selected EasyEDA instance.');

/** The selected instance (or the only connected one) plus the named or active document. */
async function leaseTarget(bridge: Bridge, documentUuid?: string) {
    if (!documentUuid) return captureTarget(bridge);
    const selectedId = bridge.getSelectedEasyEdaInstanceId?.();
    const selected = await bridge.getSelectedEasyEdaInstance();
    if (selectedId && !selected) throw new Error('The selected EasyEDA instance is disconnected. Reconnect or explicitly select another instance.');
    const instances = selected ? [selected] : await bridge.listEasyEdaInstances();
    if (instances.length !== 1) throw new Error('Select one EasyEDA instance before locking a page.');
    return { instanceId: instances[0].instanceId, documentUuid };
}

function leaseApi(bridge: Bridge) {
    const { lockPage, unlockPage, listPageLocks } = bridge;
    if (!lockPage || !unlockPage || !listPageLocks) throw new Error('Page leases are not supported by this bridge.');
    return { lockPage: lockPage.bind(bridge), unlockPage: unlockPage.bind(bridge), listPageLocks: listPageLocks.bind(bridge) };
}

export function registerPageLockTools(server: McpServer, bridge: Bridge) {
    server.registerTool(
        'lock_page',
        {
            title: 'Lock EasyEDA Page',
            description: 'Take a lease on one document (schematic page or PCB) so other agents sharing this EasyEDA cannot change it. '
                + 'Their reads still work; their edits, execute_js and checkpoint restores on it are refused with error "page_locked". '
                + 'Calling again renews your lease. It ends on unlock_page, when this MCP process disconnects, or after ttl_s. '
                + 'Leases are cooperative and live in the shared bridge owner; they are lost if that owner process exits.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                document_uuid: DocumentUuidSchema,
                ttl_s: z.number().int().min(1).max(PAGE_LEASE_MAX_TTL_MS / 1000).default(PAGE_LEASE_DEFAULT_TTL_MS / 1000)
                    .describe('Lease length in seconds (default 600, max 3600). Renew by calling lock_page again.'),
                reason: z.string().trim().min(1).max(PAGE_LEASE_MAX_REASON_LENGTH)
                    .describe('Short note shown to other agents, e.g. "rewiring the clock section".'),
            }),
        },
        toolHandler(bridge, async ({ document_uuid, ttl_s, reason }) => {
            const api = leaseApi(bridge);
            const target = await leaseTarget(bridge, document_uuid);
            const clientName = server.server.getClientVersion?.()?.name;
            const lease = await api.lockPage({
                instanceId: target.instanceId,
                documentUuid: target.documentUuid!,
                ttlMs: (ttl_s ?? PAGE_LEASE_DEFAULT_TTL_MS / 1000) * 1000,
                reason,
                ...(clientName ? { clientName } : {}),
            });
            return textResult({ locked: true, lease });
        }),
    );

    server.registerTool(
        'unlock_page',
        {
            title: 'Unlock EasyEDA Page',
            description: 'Release your lease on a document. Releasing a document you do not lease returns released: false; another agent\'s lease is reported as "page_locked" and kept.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({ document_uuid: DocumentUuidSchema }),
        },
        toolHandler(bridge, async ({ document_uuid }) => {
            const api = leaseApi(bridge);
            const target = await leaseTarget(bridge, document_uuid);
            const result = await api.unlockPage({ instanceId: target.instanceId, documentUuid: target.documentUuid! });
            return textResult({ ...result, instance_id: target.instanceId, document_uuid: target.documentUuid });
        }),
    );

    server.registerTool(
        'list_page_locks',
        {
            title: 'List EasyEDA Page Locks',
            description: 'List active page leases held by all agents sharing this EasyEDA bridge, with holder, reason and expiry. "mine" marks leases held by this MCP process.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({}),
        },
        toolHandler(bridge, async () => textResult({ locks: await leaseApi(bridge).listPageLocks() })),
    );
}
