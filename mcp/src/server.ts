import { McpServer } from '@modelcontextprotocol/sdk/server/mcp';
import type { Bridge } from './bridge/index';
import { registerPcbTools } from './tools/pcb/index';
import { registerCheckpointTools } from './tools/checkpoint';
import { registerCircuitTools } from './tools/circuit';
import { registerSchematicGroupTools } from './tools/schematic-groups';
import { registerDesignatorTools } from './tools/designators';
import { registerEditSchematicTools } from './tools/edit-schematic';
import { registerEditPcbTools } from './tools/edit-pcb';
import { registerDocsTools } from './tools/docs';
import { registerDrcTools } from './tools/drc';
import { registerEasyEdaInstancesTools } from './tools/easyeda-instances';
import { registerDocumentPinTools } from './tools/document-pin';
import { registerOperationTools } from './tools/operations';
import { registerProjectTools } from './tools/projects';
import { registerExecuteJsTools } from './tools/execute-js';
import { registerPageLockTools } from './tools/page-locks';
import { DOCS_DIR, MCP_VERSION, SKILL_DOC_PATH } from './utils/dirs';

const SKILL_DOC_URI = 'easyeda-copilot-mcp://local-docs/SKILL.md';

function localSkillDocText() {
    return [
        'EasyEDA Copilot MCP documentation is cached locally.',
        `Skill file: ${SKILL_DOC_PATH}`,
        `Docs directory: ${DOCS_DIR}`,
        'Read SKILL.md first. It points to the rest of the local docs.'
    ].filter(Boolean).join('\n');
}

export function createServer(bridge: Bridge) {
    const server = new McpServer({
        name: 'easyeda-copilot',
        version: MCP_VERSION,
    });

    server.registerResource(
        'easyeda_copilot_mcp_skill',
        SKILL_DOC_URI,
        {
            title: 'EasyEDA Copilot MCP Skill',
            description: 'Path to the locally cached EasyEDA Copilot MCP SKILL.md.',
            mimeType: 'text/plain',
        },
        async (uri) => ({
            contents: [{
                uri: uri.toString(),
                mimeType: 'text/plain',
                text: localSkillDocText(),
            }],
        }),
    );

    server.registerPrompt(
        'easyeda_copilot_mcp_skill',
        {
            title: 'EasyEDA Copilot MCP Skill',
            description: 'Use the locally cached EasyEDA Copilot MCP SKILL.md.',
        },
        async () => ({
            description: 'Local EasyEDA Copilot MCP skill documentation.',
            messages: [{
                role: 'user',
                content: {
                    type: 'text',
                    text: localSkillDocText(),
                },
            }],
        }),
    );

    registerPcbTools(server, bridge);
    registerCheckpointTools(server, bridge);
    registerCircuitTools(server, bridge);
    registerSchematicGroupTools(server, bridge);
    registerDesignatorTools(server, bridge);
    registerEditSchematicTools(server, bridge);
    registerEditPcbTools(server, bridge);
    registerDocsTools(server, bridge);
    registerDrcTools(server, bridge);
    registerEasyEdaInstancesTools(server, bridge);
    registerDocumentPinTools(server, bridge);
    registerOperationTools(server, bridge);
    registerProjectTools(server, bridge);
    registerExecuteJsTools(server, bridge);
    registerPageLockTools(server, bridge);

    return server;
}
