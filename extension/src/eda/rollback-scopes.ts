import type { RollbackScope } from '@copilot/shared/rollback';

/**
 * Beautify deletes every wire, the listed components (plus auxiliary symbols and
 * Copilot block boxes, whose IDs are added as they are deleted) and re-creates them.
 */
export function beautifyRollbackScope(expectedDesignators: Iterable<string>) {
    return {
        ownsNewRecords: true,
        types: ['WIRE', 'LINE'],
        ids: new Set<string>(),
        // The guard compares base designators (multi-part suffixes removed).
        designators: [...expectedDesignators],
    } satisfies RollbackScope & { ids: Set<string> };
}

/**
 * PCB routing changes copper (tracks, arcs, vias, pours and their fills), DRC
 * rules, nets and the layer stack. These source record type names are not
 * verified against a live PCB source yet. A wrong guess fails closed: the
 * rollback is refused (and reported) rather than overwriting the board, and an
 * unparseable PCB source is refused the same way.
 */
export const PCB_ROUTING_ROLLBACK_SCOPE: RollbackScope = {
    ownsNewRecords: true,
    types: ['LINE', 'ARC', 'VIA', 'POUR', 'POURED', 'FILL', 'REGION', 'RULE', 'RULE_TEMPLATE', 'RULE_SELECTOR', 'NET', 'LAYER', 'LAYER_PHYS'],
};

/** Annotation only rewrites the Designator of the listed component primitives. */
export function annotationRollbackScope(primitiveIds: Iterable<string>): RollbackScope {
    return { ownsNewRecords: false, ids: new Set(primitiveIds) };
}
