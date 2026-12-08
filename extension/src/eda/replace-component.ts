import { ComponentReplacer } from './replacer';
import { getSchematic } from './schematic';

/**
 * Replace the device/footprint of one or more *already placed* schematic
 * components, preserving position, rotation, mirror, designator and unique id.
 *
 * The heavy lifting is done by the same `ComponentReplacer` used by circuit
 * assembly, so the same safety rules apply: the replacement is refused if the
 * pin counts differ, if no pin correspondence can be established, or if any pin
 * lands outside the accepted tolerance. A refused replacement leaves the old
 * component untouched.
 *
 * The PCB is deliberately NOT touched. A device swap changes the footprint, so
 * the schematic and PCB are only reconciled by the normal import step, which
 * must be reviewed by a human.
 */

export interface ReplaceDeviceRef {
    uuid: string;
    libraryUuid: string;
}

export interface ReplaceComponentRequest {
    designators: string[];
    device?: ReplaceDeviceRef;
    partNumber?: string;
}

export interface ReplaceComponentOutcome {
    designator: string;
    replaced: boolean;
    cause?: string;
}

export interface ReplaceComponentResult {
    results: ReplaceComponentOutcome[];
    device: ReplaceDeviceRef | null;
    resolvedFrom?: string;
    requiresPcbImport: boolean;
    note: string;
}

const LCSC_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';

function norm(value: unknown) {
    return String(value ?? '').trim().toUpperCase();
}

/**
 * Resolve a device reference from an explicit uuid pair, an LCSC part number, or
 * an exact manufacturer part number. Ambiguous or missing matches throw rather
 * than guessing.
 */
async function resolveDevice(request: ReplaceComponentRequest): Promise<{ device: ReplaceDeviceRef, resolvedFrom?: string }> {
    if (request.device?.uuid && request.device?.libraryUuid) {
        return { device: request.device, resolvedFrom: 'device' };
    }

    const query = (request.partNumber ?? '').trim();
    if (!query) {
        throw new Error('Supply either device { libraryUuid, uuid } or partNumber.');
    }

    const found = await eda.lib_Device.search(query).catch(() => undefined);
    const devices = (found ?? []).filter((d: any) => d && d.uuid);

    const byPart = devices.filter((d: any) =>
        norm(d.otherProperty?.['Supplier Part']) === norm(query));
    const byMpn = devices.filter((d: any) =>
        norm(d.manufacturerId) === norm(query) || norm(d.name) === norm(query));

    const matches = byPart.length ? byPart : byMpn;
    if (!matches.length) {
        throw new Error(`No library device matched "${query}".`);
    }
    if (matches.length > 1) {
        const list = matches.map((d: any) => `${d.manufacturerId ?? d.name} (${d.otherProperty?.['Supplier Part'] ?? 'no LCSC'})`).join(', ');
        throw new Error(`"${query}" is ambiguous: ${list}. Supply device { libraryUuid, uuid } instead.`);
    }

    const match: any = matches[0];
    return {
        device: {
            uuid: match.uuid,
            libraryUuid: match.libraryUuid ?? LCSC_LIBRARY_UUID,
        },
        resolvedFrom: match.otherProperty?.['Supplier Part'] ?? match.manufacturerId ?? match.name,
    };
}

export async function replaceComponentDevice(
    request: ReplaceComponentRequest,
    signal?: { throwIfAborted?: () => void },
): Promise<ReplaceComponentResult> {
    const designators = (request.designators ?? []).map((d) => String(d).trim()).filter(Boolean);
    if (!designators.length) {
        throw new Error('Supply at least one designator.');
    }

    const { device, resolvedFrom } = await resolveDevice(request);

    const primitiveIds = await eda.sch_PrimitiveComponent.getAllPrimitiveId().catch(() => [] as string[]);
    const primitives = await eda.sch_PrimitiveComponent.getAll().catch(() => [] as any[]);

    const results: ReplaceComponentOutcome[] = [];

    for (const wanted of designators) {
        signal?.throwIfAborted?.();

        const target = primitives.find((p: any) => {
            const designator = p.getState_Designator?.();
            if (!designator) return false;
            // match exact, or the base designator of a multi-part section (U1.1 -> U1)
            return designator === wanted || designator.split('.')[0] === wanted;
        });

        if (!target) {
            results.push({ designator: wanted, replaced: false, cause: 'Designator not found on the current schematic page.' });
            continue;
        }

        if (!primitiveIds.includes(target.primitiveId)) {
            primitiveIds.push(target.primitiveId);
        }

        // Part pins are intentionally omitted: ComponentReplacer then validates by
        // pin number and pad coordinates, which is the conservative path for a
        // same-pin-count substitute. Signal-name matching needs the new symbol to
        // be instantiated first, which the replacer already does internally.
        const component = {
            part_uuid: device,
            pins: [],
        } as unknown as Parameters<typeof ComponentReplacer>[2];

        let replacer: Awaited<ReturnType<typeof ComponentReplacer>>;
        try {
            replacer = await ComponentReplacer(target.primitiveId, target, component);
        } catch (error) {
            results.push({ designator: wanted, replaced: false, cause: (error as Error).message });
            continue;
        }

        const { isAllow, cause } = replacer.isAllow();
        if (!isAllow) {
            await replacer.cancel().catch(() => undefined);
            results.push({ designator: wanted, replaced: false, cause: cause ?? 'Replacement refused.' });
            continue;
        }

        try {
            await replacer.replace();
            results.push({ designator: wanted, replaced: true });
        } catch (error) {
            results.push({ designator: wanted, replaced: false, cause: (error as Error).message });
        }
    }

    // Leave the schematic in a sane state for the caller to read back.
    await getSchematic(primitiveIds, { disableExtractPos: true }).catch(() => undefined);

    const replaced = results.filter((r) => r.replaced).length;
    return {
        results,
        device,
        resolvedFrom,
        requiresPcbImport: replaced > 0,
        note: replaced > 0
            ? 'Schematic devices replaced. The PCB still carries the old footprints: run import_pcb_changes and confirm the dialog. Placement is preserved for the schematic only, so re-check PCB component poses, pad nets and DRC afterwards.'
            : 'No component was replaced. Nothing changed on the schematic or the PCB.',
    };
}
