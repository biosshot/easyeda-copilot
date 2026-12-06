import assert from 'node:assert/strict';
import {
    CreateDocInputSchema,
    OpenDocumentInputSchema,
    createDoc,
    openDocument,
    registerDocsTools,
    renameDoc,
    saveDoc,
} from '../dist/tools/docs.js';
import { getAllProjects, registerProjectTools } from '../dist/tools/projects.js';

const requests = [];
const bridge = {
    async requestEasyEda(event, body = {}) {
        requests.push({ event, body });
        return { event, body };
    },
};

const registeredTools = [];
const server = {
    registerTool(name) {
        registeredTools.push(name);
    },
};
registerDocsTools(server, bridge);
registerProjectTools(server, bridge);
assert.equal(registeredTools.includes('create_project'), false);
assert.equal(registeredTools.includes('open_project'), false);
assert.equal(registeredTools.includes('create_doc'), true);
assert.equal(registeredTools.includes('open_document'), true);
assert.equal(registeredTools.includes('save_doc'), true);
assert.equal(registeredTools.includes('get_all_projects'), true);

assert.equal(OpenDocumentInputSchema.safeParse({}).success, false);
assert.equal(OpenDocumentInputSchema.safeParse({
    document_uuid: 'document-1',
    project_uuid: 'project-1',
}).success, false);
assert.equal(OpenDocumentInputSchema.safeParse({ project_uuid: 'project-1' }).success, true);
assert.equal(CreateDocInputSchema.safeParse({
    doc: { doc_type: 'project', project_friendly_name: '   ' },
}).success, false);
assert.equal(CreateDocInputSchema.safeParse({
    doc: {
        doc_type: 'project',
        project_friendly_name: 'Controller',
        team_uuid: '   ',
    },
}).success, false);
assert.equal(CreateDocInputSchema.safeParse({
    doc: {
        doc_type: 'project',
        project_friendly_name: 'Controller',
        project_name: 'controller_1',
    },
}).success, false);

await createDoc(bridge, {
    doc: {
        doc_type: 'project',
        project_friendly_name: 'Controller',
        project_name: 'controller-1',
        team_uuid: 'team-1',
        folder_uuid: 'folder-1',
        description: 'Controller board',
    },
});
await openDocument(bridge, { document_uuid: 'document-uuid' });
await openDocument(bridge, { project_uuid: 'project-uuid' });
await saveDoc(bridge);
await getAllProjects(bridge);

assert.deepEqual(requests, [
    {
        event: 'create-project',
        body: {
            projectFriendlyName: 'Controller',
            projectName: 'controller-1',
            teamUuid: 'team-1',
            folderUuid: 'folder-1',
            description: 'Controller board',
        },
    },
    {
        event: 'open-document',
        body: { documentUuid: 'document-uuid' },
    },
    {
        event: 'open-project',
        body: { projectUuid: 'project-uuid' },
    },
    {
        event: 'save-document',
        body: {},
    },
    {
        event: 'get-all-projects',
        body: {},
    },
]);

const failingBridge = {
    requestEasyEda() {
        return Promise.reject(new Error('EasyEDA failure'));
    },
};

await assert.rejects(
    openDocument(failingBridge, { project_uuid: 'project-uuid' }),
    /EasyEDA failure/,
);
await assert.rejects(saveDoc(failingBridge), /EasyEDA failure/);

console.log('Project/document tool checks passed.');

// modify_name: a never-saved page keeps its name until saved once; renameDoc saves it (addressed) and retries.
{
    let pageName = 'Sheet_3';
    let saved = false;
    const calls = [];
    const pageBridge = {
        async requestEasyEda(event, body = {}) {
            calls.push({ event, body });
            if (event === 'modify-name') { if (saved) pageName = body.name; return { success: true, new_sch_page_name: body.name }; }
            if (event === 'save-document') { saved = true; return { saved: true }; }
            if (event === 'get-current-project-info') return { project_data: [{ uuid: 's1', page: [{ uuid: 'p1', name: pageName }] }] };
            throw new Error(event);
        },
    };
    const renamed = await renameDoc(pageBridge, { name: 'TEST', doc: { uuid: 'p1' } }, { tries: 1, delayMs: 0 });
    assert.equal(renamed.verified, true);
    assert.equal(renamed.saved_first, true);
    assert.equal(pageName, 'TEST');
    assert.deepEqual(calls.map(c => c.event), ['modify-name', 'get-current-project-info', 'save-document', 'modify-name', 'get-current-project-info']);
    // (The save runs inside withAddressedDocument('p1'); the real Bridge turns that into the target field.)
    const again = await renameDoc(pageBridge, { name: 'TEST2', doc: { uuid: 'p1' } }, { tries: 1, delayMs: 0 });
    assert.equal(again.verified, true);
    assert.equal(again.saved_first, undefined);
}
