import type { ProjectNetlist } from '@copilot/shared/netlist';
import { exportEasyedaNetlist } from './schematic';
import { withTimeout } from '../timeout';
import { onLinkedSchematicPage } from './linked-schematic-page';

/** A whole-project export; the same budget as the geometry scene gives its netlist read. */
const EXPORT_TIMEOUT_MS = 45_000;

/**
 * The project netlist digest from one EasyEDA-format export. getNetlistFile returns nothing unless a schematic page
 * is active, so with a PCB tab active the linked schematic's first page is opened for the export and the original
 * tab is opened again afterwards, whatever the outcome. The export is bounded, so a hung native call cannot keep the
 * schematic tab open.
 */
export async function readProjectNetlist(options: { settleMs?: number; timeoutMs?: number } = {}): Promise<ProjectNetlist> {
    const timeoutMs = options.timeoutMs ?? EXPORT_TIMEOUT_MS;
    return onLinkedSchematicPage(async () => {
        const reasons: string[] = [];
        const netlist = await withTimeout(exportEasyedaNetlist(reasons), timeoutMs, `no netlist within ${timeoutMs / 1000} s`);
        if (!netlist) throw new Error(`Failed export netlist (${reasons.join('; ') || 'no file'})`);
        return netlist;
    }, { settleMs: options.settleMs, what: 'read the project netlist', logName: 'get-project-netlist' });
}
