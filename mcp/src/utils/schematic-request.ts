import type { SceneRect } from '@copilot/shared/types/schematic-scene';

export interface GetSchematicArgs {
    get_full_schematic?: boolean;
    include_geometry?: boolean;
    region?: SceneRect;
    netlist?: boolean;
    compare_to?: string;
    save?: boolean;
    allow_pins?: string[];
    allow_parts?: string[];
}

export type SchematicRequest =
    | { kind: 'netlist'; event: 'get-schematic' | 'get-multi-page-schematic'; body: { geometry_fallback: true } }
    | { kind: 'scene'; event: 'get-schematic-scene'; body: { region?: SceneRect } }
    | { kind: 'project-netlist'; event: 'get-project-netlist'; body?: undefined };

/** Pick the extension event for get_schematic. Geometry covers the current page only; netlist the whole project. */
export function schematicRequest({ get_full_schematic = false, include_geometry = false, region, ...rest }: GetSchematicArgs): SchematicRequest {
    if (rest.netlist) {
        if (include_geometry || region || get_full_schematic) {
            throw new Error('netlist reads the whole project; it does not combine with include_geometry, region or get_full_schematic.');
        }
        return { kind: 'project-netlist', event: 'get-project-netlist' };
    }
    const netlistOnly = (['compare_to', 'save', 'allow_pins', 'allow_parts'] as const).filter(key => rest[key] !== undefined && rest[key] !== false);
    if (netlistOnly.length) throw new Error(`${netlistOnly.join(', ')} needs netlist: true.`);
    if (region && !include_geometry) throw new Error('region needs include_geometry: true.');
    if (!include_geometry) {
        // A read may take pin nets from geometry when the netlist export fails; the extension then adds warnings.
        return { kind: 'netlist', event: get_full_schematic ? 'get-multi-page-schematic' : 'get-schematic', body: { geometry_fallback: true } };
    }
    if (get_full_schematic) {
        throw new Error('include_geometry reads the current page only; call get_schematic per page with document_uuid instead of get_full_schematic.');
    }
    if (region) {
        const normalized = {
            x0: Math.min(region.x0, region.x1), y0: Math.min(region.y0, region.y1),
            x1: Math.max(region.x0, region.x1), y1: Math.max(region.y0, region.y1),
        };
        return { kind: 'scene', event: 'get-schematic-scene', body: { region: normalized } };
    }
    return { kind: 'scene', event: 'get-schematic-scene', body: {} };
}
