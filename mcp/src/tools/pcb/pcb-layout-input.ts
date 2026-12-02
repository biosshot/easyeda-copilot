import * as z from 'zod/v4';
import { readFile } from 'node:fs/promises';
import type { ExplainCircuit } from '@copilot/shared/types/circuit';
import type { Bridge } from '../../bridge';

const PointSchema = z.object({ x: z.number(), y: z.number() }).strict();

const ExistingPlacementSchema = z.object({
    // EasyEDA position in mm of placement (0, 0), the outline's bounding-box center. Older extensions omit it.
    origin: PointSchema.optional(),
    board: z.object({
        polygon: z.array(PointSchema).min(3),
    }).strict(),
    components: z.array(z.object({
        designator: z.string().min(1),
        x: z.number(), y: z.number(), rotate: z.number(),
        layer: z.enum(['top', 'bottom']),
    }).strict()),
}).strict();

export type PlacementOrigin = z.infer<typeof PointSchema>;

function placementForCircuit(value: unknown, circuit: ExplainCircuit) {
    if (value === undefined || value === null) return undefined;
    const placement = ExistingPlacementSchema.parse(value);
    const circuitDesignators = new Map(circuit.components.map(component => [
        component.designator.trim().toUpperCase(), component.designator,
    ]));
    const seen = new Set<string>();
    const components = placement.components.flatMap(component => {
        const key = component.designator.trim().toUpperCase();
        const designator = circuitDesignators.get(key);
        if (!designator) return [];
        if (seen.has(key)) throw new Error(`Ambiguous EasyEDA PCB designator: ${designator}`);
        seen.add(key);
        return [{ ...component, designator }];
    });
    return { origin: placement.origin, existingPlacement: { board: placement.board, components } };
}

/** Shared snapshot order and normalization for placement and intent validation. */
export async function readPcbLayoutInput(bridge: Bridge, file: string) {
    // Capture placement before schematic extraction changes the active EasyEDA document.
    const [code, rawExistingPlacement] = await Promise.all([
        readFile(file, 'utf8'),
        bridge.requestEasyEda('get-pcb-existing-placement'),
    ]);
    const circuit = await bridge.requestEasyEda(
        'get-multi-page-schematic', { extractFootprintUuid: true },
    ) as ExplainCircuit;
    const placement = placementForCircuit(rawExistingPlacement, circuit);
    return {
        // The backend only accepts board and components; the origin stays with the layout for assembly.
        input: { code, circuit, ...(placement ? { existingPlacement: placement.existingPlacement } : {}) },
        origin: placement?.origin ?? { x: 0, y: 0 },
    };
}
