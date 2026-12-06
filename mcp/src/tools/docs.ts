import { McpServer } from "@modelcontextprotocol/sdk/server/mcp";
import * as z from 'zod/v4';
import { Bridge } from "../bridge";
import { textResult } from "../utils/tool-result";
import { documentToolHandler, toolHandler } from './handler';
import { documentUuidInput, findProjectDocument, withAddressedDocument } from '../operations/document-target';

export const OpenDocumentInputSchema = z.object({
    document_uuid: z.string().trim().min(1).optional().describe('Document UUID from get_current_project_info.'),
    project_uuid: z.string().trim().min(1).optional().describe('Project UUID from get_all_projects or create_doc.'),
}).refine(
    input => Number(input.document_uuid !== undefined) + Number(input.project_uuid !== undefined) === 1,
    { message: 'Provide exactly one of document_uuid or project_uuid.' },
);

export const CreateDocInputSchema = z.object({
    doc: z.union([
        z.object({
            doc_type: z.literal('board'),
            schematic_uuid: z.string().min(1).optional().describe('Optional schematic UUID to link to the new board.'),
            pcb_uuid: z.string().min(1).optional().describe('Optional PCB UUID to link to the new board.'),
        }),
        z.object({
            doc_type: z.literal('schematic'),
            board_name: z.string().min(1).optional().describe('Optional parent board name.'),
        }),
        z.object({
            doc_type: z.literal('schematic_page'),
            schematic_uuid: z.string().min(1).describe('Parent schematic UUID.'),
        }),
        z.object({
            doc_type: z.literal('pcb'),
            board_name: z.string().min(1).optional().describe('Optional parent board name.'),
        }),
        z.object({
            doc_type: z.literal('project'),
            project_friendly_name: z.string().trim().min(1).describe('Human-readable EasyEDA project name.'),
            project_name: z.string().trim().regex(/^[A-Za-z0-9-]+$/).optional()
                .describe('Optional unique identifier containing only ASCII letters, digits, and hyphens.'),
            team_uuid: z.string().trim().min(1).optional().describe('Optional team UUID. Omit for a personal project.'),
            folder_uuid: z.string().trim().min(1).optional().describe('Optional destination folder UUID.'),
            description: z.string().trim().optional().describe('Optional project description.'),
        }),
    ]),
});

export async function openDocument(bridge: Bridge, input: z.infer<typeof OpenDocumentInputSchema>) {
    return input.project_uuid
        ? bridge.requestEasyEda('open-project', { projectUuid: input.project_uuid })
        : bridge.requestEasyEda('open-document', { documentUuid: input.document_uuid });
}

export async function saveDoc(bridge: Bridge) {
    return bridge.requestEasyEda('save-document');
}

type DocQuery = { uuid: string } | { board_name: string };

/**
 * Rename, then check the project tree. EasyEDA answers true to renaming a schematic page that was
 * never saved but keeps the old name: save that page once (EasyEDA opens it briefly) and rename again.
 * The tree also lags a rename that did take, so it is polled before either verdict.
 */
export async function renameDoc(
    bridge: Bridge,
    { name, doc }: { name: string; doc: DocQuery },
    poll: { tries: number; delayMs: number } = { tries: 5, delayMs: 400 },
) {
    const result = await bridge.requestEasyEda('modify-name', { name, ...doc }) as Record<string, unknown> | undefined;
    if (!('uuid' in doc) || result?.new_sch_page_name === undefined) return result;
    const renamed = async () => {
        for (let i = 0; i < poll.tries; i++) {
            if (i) await new Promise(resolve => setTimeout(resolve, poll.delayMs));
            if (findProjectDocument(await bridge.requestEasyEda('get-current-project-info'), doc.uuid)?.name === name) return true;
        }
        return false;
    };
    if (await renamed()) return { ...result, verified: true };
    await withAddressedDocument(doc.uuid, () => bridge.requestEasyEda('save-document'));
    let retry = await bridge.requestEasyEda('modify-name', { name, ...doc }) as Record<string, unknown> | undefined;
    let verified = await renamed();
    // After an EasyEDA restart, page renames returned false even after a save, until the parent
    // schematic was renamed once. Renaming it to its own name clears that, then the page rename is retried.
    let refreshed = false;
    if (!verified) {
        const parent = parentSchematic(await bridge.requestEasyEda('get-current-project-info'), doc.uuid);
        if (parent) {
            await bridge.requestEasyEda('modify-name', { name: parent.name, uuid: parent.uuid });
            refreshed = true;
            retry = await bridge.requestEasyEda('modify-name', { name, ...doc }) as Record<string, unknown> | undefined;
            verified = await renamed();
        }
    }
    const refused = !verified && retry?.success === false;
    return {
        ...retry, verified, saved_first: true,
        ...(refreshed ? { refreshed_schematic: true } : {}),
        ...(refused ? { native_refused: true } : {}),
        ...(verified ? {} : { warning: refused ? RENAME_REFUSED : RENAME_NOT_APPLIED }),
    };
}

// EasyEDA has refused every rename of a page it had just created for a while (minutes), through every fallback
// here, and later accepted the same call. What ends that is unknown, so no retry loop can wait it out.
const RENAME_REFUSED = 'EasyEDA refused to rename the page (its rename call returned false, also after a save and a '
    + 'schematic refresh). EasyEDA can refuse to rename a page it just created for a while and accept the same rename '
    + 'later; call modify_name again later or rename it in the project tree. Until then the page keeps its old name '
    + 'and can still be addressed by its uuid (document_uuid)';
const RENAME_NOT_APPLIED = 'EasyEDA accepted the rename but the project tree still shows the old name (tried a save '
    + 'and a schematic refresh); rename it in the project tree';

/** The schematic whose `page` list holds this page, with its current name. */
function parentSchematic(projectInfo: unknown, pageUuid: string): { uuid: string; name: string } | undefined {
    const seen = new Set<unknown>();
    const visit = (value: unknown): { uuid: string; name: string } | undefined => {
        if (!value || typeof value !== 'object' || seen.has(value)) return undefined;
        seen.add(value);
        const record = value as Record<string, unknown>;
        if (Array.isArray(record.page) && record.page.some(p => (p as Record<string, unknown>)?.uuid === pageUuid)
            && typeof record.uuid === 'string' && typeof record.name === 'string') {
            return { uuid: record.uuid, name: record.name };
        }
        for (const child of Array.isArray(value) ? value : Object.values(record)) {
            const found = visit(child);
            if (found) return found;
        }
        return undefined;
    };
    return visit(projectInfo);
}

export async function createDoc(bridge: Bridge, { doc }: z.infer<typeof CreateDocInputSchema>) {
    switch (doc.doc_type) {
        case 'schematic':
            return bridge.requestEasyEda('create-schematic', { boardName: doc.board_name });
        case 'schematic_page':
            return bridge.requestEasyEda('create-schematic-page', { schematicUuid: doc.schematic_uuid });
        case 'board':
            return bridge.requestEasyEda('create-board', {
                schematicUuid: doc.schematic_uuid,
                pcbUuid: doc.pcb_uuid,
            });
        case 'pcb':
            return bridge.requestEasyEda('create-pcb', { boardName: doc.board_name });
        case 'project':
            return bridge.requestEasyEda('create-project', {
                projectFriendlyName: doc.project_friendly_name,
                projectName: doc.project_name,
                teamUuid: doc.team_uuid,
                folderUuid: doc.folder_uuid,
                description: doc.description,
            });
    }
}

export function registerDocsTools(server: McpServer, bridge: Bridge) {

    server.registerTool(
        'open_document',
        {
            title: 'Open EasyEDA Project or Document',
            description: 'Open either a project or a document by UUID. Before switching projects, every open EasyEDA schematic, PCB, and panel tab is saved; the switch is aborted if any save fails.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: OpenDocumentInputSchema,
        },
        toolHandler(bridge, async input => textResult(await openDocument(bridge, input))),
    );

    server.registerTool(
        'save_doc',
        {
            title: 'Save EasyEDA Document',
            description: 'Save the active EasyEDA schematic page, PCB, or panel document, or the one given by document_uuid.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({ document_uuid: documentUuidInput('document to save') }),
        },
        documentToolHandler(bridge, async () => textResult(await saveDoc(bridge))),
    );

    server.registerTool(
        'sync_current_document',
        {
            title: 'Sync Current EasyEDA Document',
            description: 'Force EasyEDA to synchronize the current schematic or PCB document by saving it, closing the current editor tab, waiting briefly, and reopening the same document.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                settle_ms: z.number().min(0).max(10000).default(500).describe('Delay in milliseconds between close and reopen.'),
            }),
        },
        toolHandler(bridge, async ({ settle_ms }) => {
            const result = await bridge.requestEasyEda('sync-current-document', {
                settleMs: settle_ms,
            });
            return textResult(result);
        }),
    );

    const DOC_QUERY = z.object({
        uuid: z.string().min(1).describe('Schematic, Schematic page or PCB UUID.'),
    }).or(z.object({
        board_name: z.string().min(1)
    }))

    server.registerTool(
        'modify_name',
        {
            title: 'Rename EasyEDA: Schematic, Schematic page, PCB',
            description: 'Modify the name of an EasyEDA Schematic, Schematic page, PCB. A schematic page rename is checked against the project tree (`verified`); a never-saved page is saved once first. EasyEDA can refuse to rename a page it just created for a while (`native_refused: true`): call again later or rename it in the project tree.',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({
                doc: DOC_QUERY,
                name: z.string().min(1).describe('New short name. Use UPPERCASE or PascalCase'),
            }),
        },
        toolHandler(bridge, async ({ name, doc }) => textResult(await renameDoc(bridge, { name, doc }))),
    );

    server.registerTool(
        'create_doc',
        {
            title: 'Create EasyEDA Project or Document',
            description: 'Create a project, or create a document in the current EasyEDA project. Project creation uses an experimental EasyEDA beta API and does not open the new project.',
            annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
            inputSchema: CreateDocInputSchema,
        },
        toolHandler(bridge, async input => textResult(await createDoc(bridge, input))),
    );

    server.registerTool(
        'delete_doc',
        {
            title: 'Delete EasyEDA Doc',
            description: 'Delete a doc from the current EasyEDA project. This is destructive!',
            annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
            inputSchema: z.object({
                doc: DOC_QUERY,
            }),
        },
        toolHandler(bridge, async ({ doc }) => {
            const result = await bridge.requestEasyEda('delete-doc', { ...doc });
            return textResult(result);
        }),
    );


    server.registerTool(
        'get_current_project_info',
        {
            title: 'Get Current EasyEDA Project Info',
            description: 'Read the current EasyEDA project tree and document metadata through the connected extension. BOARD items show the linked schematic and PCB document; use this before PCB assembly.',
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
            inputSchema: z.object({}),
        },
        toolHandler(bridge, async () => {
            const result = await bridge.requestEasyEda('get-current-project-info');
            return textResult(result);
        }),
    );
}
