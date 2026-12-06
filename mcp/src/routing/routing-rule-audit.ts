import type {
    RoutedTrack,
    RoutedVia,
    RoutingCopper,
    RoutingDiagnostic,
    RoutingResult,
    RoutingRuleValues,
} from 'eda-copilot-router';

/** Router diagnostics that mark copper the router itself found rule-violating. */
export const RULE_VIOLATION_DIAGNOSTIC_CODES = [
    'KRT_TRACK_ON_FORBIDDEN_LAYER',
    'KRT_TRACK_WIDTH_BELOW_HARD_MINIMUM',
    'KRT_VIA_BELOW_HARD_MINIMUM',
] as const;

const EPSILON_MM = 1e-6;
const MESSAGE_GROUP_LIMIT = 8;

export type RoutingRuleViolation = {
    kind: 'forbidden_layer' | 'track_width' | 'via_size';
    net: string;
    /** Track layer; omitted for vias. */
    layer?: string;
    count: number;
    /** Human-readable requirement, for example "allowed TOP" or "min 0.15 mm". */
    requirement: string;
    /** First offending value, for example "0.1 mm" or "0.4/0.2 mm". */
    actual: string;
    source: 'audit' | 'router';
};

export type RoutingRuleAudit = {
    violations: RoutingRuleViolation[];
};

type AuditInput = Pick<RoutingResult, 'rules' | 'copper' | 'diagnostics'>;

function rulesFor(result: AuditInput, net: string): RoutingRuleValues {
    return result.rules.nets.find(item => item.net === net)?.values ?? result.rules.default;
}

const trackKey = (track: RoutedTrack) => JSON.stringify([track.net, track.layer, track.widthMm, track.points]);
const viaKey = (via: RoutedVia) => JSON.stringify([via.net, via.at, via.diameterMm, via.drillMm]);

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function samplesOf(diagnostic: RoutingDiagnostic) {
    const samples = record(diagnostic.details)?.samples;
    return Array.isArray(samples) ? samples.map(record).filter(item => item !== undefined) : [];
}

const mm = (value: number) => `${Math.round(value * 10_000) / 10_000} mm`;

/**
 * Check routed copper against the effective rules before it is written.
 *
 * The router keeps a 'partial' result even when some of its copper sits on a
 * layer outside the net's allowedLayers or is below the minimum width or via
 * size, and only reports that as a diagnostic. Copper identical to existing
 * board copper is exempt: it was already there and the router retained it.
 */
export function auditRoutedCopper(result: AuditInput, existing?: RoutingCopper | readonly RoutingCopper[]): RoutingRuleAudit {
    const copper = result.copper;
    if (!copper) return { violations: [] };
    const sources = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing as RoutingCopper];
    const retainedTracks = new Set(sources.flatMap(item => item.tracks.map(trackKey)));
    const retainedVias = new Set(sources.flatMap(item => item.vias.map(viaKey)));

    const groups = new Map<string, RoutingRuleViolation>();
    const add = (violation: Omit<RoutingRuleViolation, 'count'>) => {
        const key = `${violation.kind}\u0000${violation.net}\u0000${violation.layer ?? ''}`;
        const current = groups.get(key);
        if (current) current.count += 1;
        else groups.set(key, { ...violation, count: 1 });
    };

    for (const track of copper.tracks) {
        if (retainedTracks.has(trackKey(track))) continue;
        const rules = rulesFor(result, track.net);
        if (rules.allowedLayers && !rules.allowedLayers.includes(track.layer)) {
            add({
                kind: 'forbidden_layer', net: track.net, layer: track.layer,
                requirement: `allowed ${rules.allowedLayers.join(', ') || 'none'}`, actual: track.layer, source: 'audit',
            });
        }
        if (track.widthMm + EPSILON_MM < rules.minTrackWidthMm) {
            add({
                kind: 'track_width', net: track.net, layer: track.layer,
                requirement: `min ${mm(rules.minTrackWidthMm)}`, actual: mm(track.widthMm), source: 'audit',
            });
        }
    }
    for (const via of copper.vias) {
        if (retainedVias.has(viaKey(via))) continue;
        const rules = rulesFor(result, via.net).via;
        if (via.diameterMm + EPSILON_MM < rules.minDiameterMm || via.drillMm + EPSILON_MM < rules.minDrillMm) {
            add({
                kind: 'via_size', net: via.net,
                requirement: `min ${mm(rules.minDiameterMm)}/${mm(rules.minDrillMm)}`,
                actual: `${mm(via.diameterMm)}/${mm(via.drillMm)}`, source: 'audit',
            });
        }
    }

    // The router may apply stricter internal minimums than the exported
    // rules. Trust its own findings, but only while matching copper is still
    // in the result (a backend fallback can replace the flagged board).
    for (const diagnostic of result.diagnostics) {
        if (!(RULE_VIOLATION_DIAGNOSTIC_CODES as readonly string[]).includes(diagnostic.code)) continue;
        for (const sample of samplesOf(diagnostic)) {
            const net = typeof sample.net === 'string' ? sample.net : undefined;
            if (!net) continue;
            if (diagnostic.code === 'KRT_TRACK_ON_FORBIDDEN_LAYER') {
                const layer = typeof sample.actualLayer === 'string' ? sample.actualLayer : undefined;
                const matches = copper.tracks.some(track => track.net === net && track.layer === layer && !retainedTracks.has(trackKey(track)));
                const key = `forbidden_layer\u0000${net}\u0000${layer ?? ''}`;
                if (matches && layer && !groups.has(key)) {
                    const allowed = Array.isArray(sample.allowedLayers) ? sample.allowedLayers.join(', ') : 'see rules';
                    groups.set(key, { kind: 'forbidden_layer', net, layer, count: 1, requirement: `allowed ${allowed}`, actual: layer, source: 'router' });
                }
            } else if (diagnostic.code === 'KRT_TRACK_WIDTH_BELOW_HARD_MINIMUM') {
                const layer = typeof sample.layer === 'string' ? sample.layer : undefined;
                const actual = typeof sample.actualMm === 'number' ? sample.actualMm : undefined;
                const minimum = typeof sample.minimumMm === 'number' ? sample.minimumMm : undefined;
                const matches = actual !== undefined && copper.tracks.some(track => (
                    track.net === net && track.layer === layer
                    && Math.abs(track.widthMm - actual) <= EPSILON_MM && !retainedTracks.has(trackKey(track))
                ));
                const key = `track_width\u0000${net}\u0000${layer ?? ''}`;
                if (matches && !groups.has(key)) {
                    groups.set(key, {
                        kind: 'track_width', net, ...(layer ? { layer } : {}), count: 1,
                        requirement: minimum === undefined ? 'router minimum' : `min ${mm(minimum)}`, actual: mm(actual!), source: 'router',
                    });
                }
            } else {
                const diameter = typeof sample.actualDiameterMm === 'number' ? sample.actualDiameterMm : undefined;
                const drill = typeof sample.actualDrillMm === 'number' ? sample.actualDrillMm : undefined;
                const matches = diameter !== undefined && drill !== undefined && copper.vias.some(via => (
                    via.net === net && Math.abs(via.diameterMm - diameter) <= EPSILON_MM
                    && Math.abs(via.drillMm - drill) <= EPSILON_MM && !retainedVias.has(viaKey(via))
                ));
                const key = `via_size\u0000${net}\u0000`;
                if (matches && !groups.has(key)) {
                    const minDiameter = typeof sample.minimumDiameterMm === 'number' ? mm(sample.minimumDiameterMm) : '?';
                    const minDrill = typeof sample.minimumDrillMm === 'number' ? mm(sample.minimumDrillMm) : '?';
                    groups.set(key, {
                        kind: 'via_size', net, count: 1, requirement: `min ${minDiameter}/${minDrill}`,
                        actual: `${mm(diameter!)}/${mm(drill!)}`, source: 'router',
                    });
                }
            }
        }
    }
    return { violations: [...groups.values()] };
}

const KIND_LABEL: Record<RoutingRuleViolation['kind'], string> = {
    forbidden_layer: 'track on a forbidden layer',
    track_width: 'track below minimum width',
    via_size: 'via below minimum size',
};

/** Refusal text: what is wrong, where to look, and how to apply anyway. */
export function ruleViolationMessage(audit: RoutingRuleAudit, artifactsDirectory: string) {
    const lines = audit.violations.slice(0, MESSAGE_GROUP_LIMIT).map(item => (
        `- ${item.net}${item.layer ? ` on ${item.layer}` : ''}: ${item.count} ${KIND_LABEL[item.kind]} (${item.actual}; ${item.requirement})`
    ));
    const omitted = audit.violations.length - lines.length;
    return [
        `Routing result not applied: ${audit.violations.length} rule violation group(s) in the routed copper.`,
        ...lines,
        ...(omitted > 0 ? [`- and ${omitted} more group(s)`] : []),
        `The board is unchanged. Router output: ${artifactsDirectory}. Fix the DSL rules or scope, or pass apply_rule_violations: true to apply this copper anyway.`,
    ].join('\n');
}
