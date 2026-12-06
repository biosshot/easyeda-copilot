export const NO_BOARD_OUTLINE_MESSAGE = 'PCB has no board outline; run_pcb_router_dsl needs one. '
    + 'Draw one (a temporary outline is enough, see "Board outline" in the PCB routing instructions) and run again.';

export type RoutingInputDeps = {
    getAutoRouteJsonFile(): Promise<File | undefined>;
    recalculateRatlines(): Promise<unknown>;
    delay(ms: number): Promise<unknown>;
    /** true/false when known; undefined when the outline could not be read. */
    hasBoardOutline(): Promise<boolean | undefined>;
};

type OutlineReader = { getAll(net?: string, layer?: EPCB_LayerId): Promise<unknown[]> };

/**
 * Whether the PCB has any board-outline primitive. EasyEDA returns no
 * autoroute JSON for a board without an outline. A read failure gives
 * undefined, so the export still runs and decides.
 */
export async function hasBoardOutline(readers: readonly OutlineReader[], outlineLayer: EPCB_LayerId): Promise<boolean | undefined> {
    try {
        for (const reader of readers) {
            const primitives = await reader.getAll(undefined, outlineLayer);
            if (Array.isArray(primitives) && primitives.length) return true;
        }
        return false;
    } catch {
        return undefined;
    }
}

/** Export EasyEDA's autoroute JSON, retrying with a ratline refresh, and name a missing outline. */
export async function exportRoutingInput(deps: RoutingInputDeps) {
    const outline = await deps.hasBoardOutline().catch(() => undefined);
    // Without an outline the export is still tried once, in case the check is wrong.
    const attempts = outline === false ? 1 : 3;
    let lastError: unknown;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
            const file = await deps.getAutoRouteJsonFile();
            const text = file ? await file.text() : '';
            if (file && text.trim()) return { file, text };
            lastError = new Error('EasyEDA returned empty autoroute JSON file');
        } catch (error) {
            lastError = error;
        }
        if (attempt < attempts - 1) {
            await deps.recalculateRatlines().catch(() => false);
            await deps.delay(150 * (attempt + 1));
        }
    }
    if (outline === false) throw new Error(NO_BOARD_OUTLINE_MESSAGE);
    throw new Error(
        `EasyEDA returned empty autoroute JSON file after ${attempts} attempts${lastError instanceof Error ? `: ${lastError.message}` : ''}`,
    );
}
