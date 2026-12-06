import type { ExplainCircuit } from '@copilot/shared/types/circuit';

export type ComponentSizeQuery = { designators?: string[] | null; includeAll?: boolean | null };
export type ComponentSizeGaps = {
    unresolved: Array<{ designator: string; footprint_uuid?: string }>;
    notFound: string[];
};

export const UNRESOLVED_SIZE_HINT = 'footprint could not be fetched (private/team library or offline); '
    + 'open the PCB and use inspect_component, whose bbox gives the placed size';
export const NO_FOOTPRINT_HINT = 'footprint_uuid none: the schematic part has no footprint assigned; '
    + 'assign one, or size the placed part with inspect_component on the PCB';

/**
 * Components the size report silently left out. The backend selects like this (all components, or the
 * requested designators case-insensitively) and drops every component whose footprint fails to resolve.
 */
export function componentSizeGaps(circuit: ExplainCircuit, query: ComponentSizeQuery, report: unknown): ComponentSizeGaps {
    const components = circuit?.components ?? [];
    const requested = query.includeAll || !query.designators?.length ? undefined : query.designators;
    const wanted = requested ? new Set(requested.map(designator => designator.toUpperCase())) : undefined;
    const selected = wanted ? components.filter(component => wanted.has(component.designator.toUpperCase())) : components;
    const known = new Set(components.map(component => component.designator.toUpperCase()));
    const reported = (report as { components?: unknown } | undefined)?.components;
    // Without a component list (another backend version) nothing can be compared; claim no gaps rather than all.
    const sized = Array.isArray(reported)
        ? new Set(reported.map(component => String((component as { designator?: unknown })?.designator ?? '').toUpperCase()))
        : undefined;
    return {
        unresolved: !sized ? [] : selected.filter(component => !sized.has(component.designator.toUpperCase())).map(component => ({
            designator: component.designator,
            ...(component.footprint_uuid ? { footprint_uuid: component.footprint_uuid } : {}),
        })),
        notFound: [...new Set((requested ?? []).filter(designator => !known.has(designator.toUpperCase())))],
    };
}

/** Text lines appended to the size report; empty when every requested component was sized. */
export function formatComponentSizeGaps(gaps: ComponentSizeGaps): string[] {
    return [
        ...gaps.unresolved.map(item => `unresolved: ${item.designator} (footprint_uuid ${item.footprint_uuid ?? 'none'})`),
        ...gaps.notFound.map(designator => `not_in_schematic: ${designator}`),
        ...(gaps.unresolved.some(item => item.footprint_uuid) ? [`unresolved_hint: ${UNRESOLVED_SIZE_HINT}`] : []),
        ...(gaps.unresolved.some(item => !item.footprint_uuid) ? [`unresolved_hint: ${NO_FOOTPRINT_HINT}`] : []),
    ];
}
