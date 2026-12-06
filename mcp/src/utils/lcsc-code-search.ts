import type { PartUuid } from '@copilot/shared/types/lcsc';

/** An LCSC part number such as "C25744". */
export const LCSC_CODE = /^C\d+$/i;
const SYSTEM_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';

export type LcscDevice = { uuid: string; libraryUuid: string; name?: string; supplierId?: string };

type SearchResult = { bestComponent?: unknown; components?: unknown[] } & Record<string, unknown>;

export interface LcscCodeSearchDeps<R extends SearchResult> {
    search(input: { part_uuid: PartUuid; library_uuid: string }): Promise<R>;
    /** Resolves the code through the running EasyEDA (lib_Device.getByLcscIds). */
    lookup(code: string): Promise<LcscDevice | null | undefined>;
}

const HINT = 'Keyword search found nothing for this LCSC number. edit_schematic add { "lcsc": "<code>" } resolves LCSC numbers directly.';

const isEmpty = (result: SearchResult) => !result.bestComponent && !(Array.isArray(result.components) && result.components.length);

/**
 * component_search sends an MPN to a keyword search, which can miss an exact LCSC number (it drops products without
 * a symbol or datasheet and reads only its first page). When that search is empty for a C-number, look the code up
 * in the system library through EasyEDA and search again by that device's uuid. Anything else is returned as is.
 */
export async function withLcscCodeFallback<R extends SearchResult>(MPN: string | null | undefined, first: R, deps: LcscCodeSearchDeps<R>) {
    const code = MPN?.trim();
    if (!code || !LCSC_CODE.test(code) || !isEmpty(first)) return first;
    const hint = HINT.replace('<code>', code.toUpperCase());
    let device: LcscDevice | null | undefined;
    try {
        device = await deps.lookup(code.toUpperCase());
    } catch (error) {
        return { ...first, hint, lcsc_lookup_error: error instanceof Error ? error.message : String(error) };
    }
    if (!device?.uuid) return { ...first, hint };
    const part_uuid: PartUuid = device.libraryUuid === SYSTEM_LIBRARY_UUID || !device.libraryUuid
        ? device.uuid : { uuid: device.uuid, libraryUuid: device.libraryUuid };
    const library_uuid = typeof part_uuid === 'string' ? 'lcsc' : part_uuid.libraryUuid;
    // The keyword result was empty, not wrong: a failing second search keeps it, with the hint and the reason.
    let found: R;
    try {
        found = await deps.search({ part_uuid, library_uuid });
    } catch (error) {
        return { ...first, hint, lcsc_lookup_error: error instanceof Error ? error.message : String(error) };
    }
    if (isEmpty(found)) return { ...first, hint };
    return { ...found, match: 'lcsc_code', lcsc: code.toUpperCase() };
}
