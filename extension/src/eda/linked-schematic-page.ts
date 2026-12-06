import { shortDelay } from './editor-timers';

// The tab-switch settles are short; shortDelay keeps them on time while EasyEDA is in the background.
const delay = shortDelay;

/**
 * Run `work` with a schematic page active. Some project-wide schematic calls (the netlist export, the schematic DRC)
 * need a schematic page, so with a PCB tab active the linked schematic's first page is opened for `work` and the
 * original tab is opened again afterwards, whatever the outcome. `work` must bound its own native calls, so a hung
 * call cannot keep the schematic tab open. After an abort (`signal`) the tab is left as it is, like the target-document
 * switch: the queue may already run the next command.
 */
export async function onLinkedSchematicPage<T>(work: () => Promise<T>, options: { settleMs?: number; what: string; logName: string; signal?: AbortSignal }): Promise<T> {
    const settleMs = options.settleMs ?? 400;
    const original = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined);
    let switched = false;
    let restoreFailed = false;
    try {
        if (original?.documentType !== EDMT_EditorDocumentType.SCHEMATIC_PAGE) {
            const board = await eda.dmt_Board.getCurrentBoardInfo().catch(() => undefined);
            const page = board?.schematic?.page?.[0]?.uuid;
            if (!page) throw new Error(`Open a schematic page, or a PCB linked to a schematic, to ${options.what}.`);
            await eda.dmt_EditorControl.openDocument(page);
            switched = true;
            await delay(settleMs);
        }
        return await work();
    } finally {
        if (switched && original?.uuid && options.signal?.aborted) {
            eda.sys_Log?.add?.(`${options.logName}: command stopped; editor left on the schematic instead of returning to ${original.uuid}`);
        } else if (switched && original?.uuid) {
            const now = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined);
            if (now?.uuid !== original.uuid) {
                restoreFailed = !await eda.dmt_EditorControl.openDocument(original.uuid).then(() => true, () => false);
                await delay(settleMs);
            }
        }
        if (restoreFailed) eda.sys_Log?.add?.(`${options.logName}: could not reopen document ${original?.uuid}`);
    }
}
