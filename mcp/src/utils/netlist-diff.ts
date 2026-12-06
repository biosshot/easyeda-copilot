import { NETLIST_PART_FIELDS, type NetlistPart, type ProjectNetlist } from '@copilot/shared/netlist';

/**
 * Before/after diff of two project netlist digests (get_schematic netlist mode).
 *
 * Connectivity is compared by membership, not by net name: a net is the set of pins on it, a pin on no net is a net of
 * its own, and only pins present on both sides count, so an added or removed part shows up once under parts and
 * does not touch every pin of the nets it joins. A net whose pins stay together is unchanged; its name change is
 * reported unless both names are automatic (`$...`), which EasyEDA renumbers freely. Pins that leave the net most of
 * their old peers went to are reported, grouped by (before net, after net). A pin that goes between no net and a
 * named net is always reported, even when it moves alone.
 */

export interface NetlistPinMove {
    before: string | null;
    after: string | null;
    pins: string[];
    /** Up to five other pins on the before / after net, for context when the names are automatic. */
    was_with: string[];
    now_with: string[];
}

export interface NetlistPropChange {
    designator: string;
    field: string;
    before?: string;
    after?: string;
}

export interface NetlistDiffSection {
    parts_added: Array<{ designator: string; pins: Record<string, string | null> }>;
    parts_removed: string[];
    prop_changes: NetlistPropChange[];
    pins_added: string[];
    pins_removed: string[];
    pin_moves: NetlistPinMove[];
    renamed_nets: Array<{ before: string; after: string; pins: number }>;
}

export interface NetlistDiff extends NetlistDiffSection {
    unchanged: boolean;
    summary: Record<keyof NetlistDiffSection, number> & { allowed: number };
    /** Changes matched by allow_pins / allow_parts. */
    allowed: NetlistDiffSection;
}

export interface NetlistDiffOptions {
    /** Pins ("R1.2") whose changes are expected. */
    allow_pins?: string[];
    /** Designators whose changes (added, removed, props, pins) are expected. */
    allow_parts?: string[];
}

const isAuto = (net: string | null) => net !== null && net.startsWith('$');
const designatorOf = (pin: string) => pin.slice(0, pin.lastIndexOf('.'));
const byName = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

function emptySection(): NetlistDiffSection {
    return { parts_added: [], parts_removed: [], prop_changes: [], pins_added: [], pins_removed: [], pin_moves: [], renamed_nets: [] };
}

function pinNets(netlist: ProjectNetlist) {
    const pins = new Map<string, string | null>();
    for (const [designator, part] of Object.entries(netlist.parts)) {
        for (const [number, net] of Object.entries(part.pins)) pins.set(`${designator}.${number}`, net);
    }
    return pins;
}

/** Validate a digest read from a file: a get_schematic netlist response or the bare digest. */
export function readNetlistDigest(raw: unknown, source = 'netlist'): ProjectNetlist {
    const value = typeof raw === 'object' && raw !== null && 'netlist' in raw ? (raw as { netlist: unknown }).netlist : raw;
    const digest = value as Partial<ProjectNetlist> | null;
    if (!digest || typeof digest !== 'object' || digest.version !== 1 || typeof digest.parts !== 'object' || digest.parts === null) {
        throw new Error(`${source} is not a get_schematic netlist digest (version 1 with parts).`);
    }
    for (const [designator, part] of Object.entries(digest.parts)) {
        if (!part || typeof part !== 'object' || typeof (part as NetlistPart).pins !== 'object' || (part as NetlistPart).pins === null) {
            throw new Error(`${source}: part ${designator} has no pins object.`);
        }
    }
    return digest as ProjectNetlist;
}

export function diffNetlists(before: ProjectNetlist, after: ProjectNetlist, options: NetlistDiffOptions = {}): NetlistDiff {
    const allowPins = new Set(options.allow_pins ?? []);
    const allowParts = new Set(options.allow_parts ?? []);
    const partAllowed = (designator: string) => allowParts.has(designator) || allowParts.has(designator.replace(/\.\d+$/, ''));
    const pinAllowed = (pin: string) => allowPins.has(pin) || partAllowed(designatorOf(pin));
    const found = emptySection();
    const allowed = emptySection();
    const into = (ok: boolean) => ok ? allowed : found;

    const names = [...new Set([...Object.keys(before.parts), ...Object.keys(after.parts)])].sort(byName);
    for (const designator of names) {
        const [b, a] = [before.parts[designator], after.parts[designator]];
        if (!b) {
            into(partAllowed(designator)).parts_added.push({ designator, pins: a.pins });
            continue;
        }
        if (!a) {
            into(partAllowed(designator)).parts_removed.push(designator);
            continue;
        }
        for (const field of Object.keys(NETLIST_PART_FIELDS) as Array<keyof typeof NETLIST_PART_FIELDS>) {
            if (b[field] !== a[field]) into(partAllowed(designator)).prop_changes.push({ designator, field, before: b[field], after: a[field] });
        }
        for (const number of Object.keys(a.pins)) if (!(number in b.pins)) {
            const pin = `${designator}.${number}`;
            into(pinAllowed(pin)).pins_added.push(pin);
        }
        for (const number of Object.keys(b.pins)) if (!(number in a.pins)) {
            const pin = `${designator}.${number}`;
            into(pinAllowed(pin)).pins_removed.push(pin);
        }
    }

    // Connectivity over the pins both sides have. A pin on no net is its own net, keyed by the pin.
    const [bPins, aPins] = [pinNets(before), pinNets(after)];
    const common = [...bPins.keys()].filter(pin => aPins.has(pin)).sort(byName);
    const key = (net: string | null, pin: string) => net === null ? `\u0000${pin}` : net;
    const bKey = new Map(common.map(pin => [pin, key(bPins.get(pin)!, pin)]));
    const aKey = new Map(common.map(pin => [pin, key(aPins.get(pin)!, pin)]));
    const members = (keys: Map<string, string>) => {
        const out = new Map<string, string[]>();
        for (const [pin, k] of keys) (out.get(k) ?? out.set(k, []).get(k)!).push(pin);
        return out;
    };
    const [bNets, aNets] = [members(bKey), members(aKey)];
    /** The net on the other side that most of this net's pins went to; ties go to the same name, then the first. */
    const main = (pins: string[], to: Map<string, string>, own: string) => {
        const counts = new Map<string, number>();
        for (const pin of pins) counts.set(to.get(pin)!, (counts.get(to.get(pin)!) ?? 0) + 1);
        return [...counts].sort((x, y) => y[1] - x[1] || Number(y[0] === own) - Number(x[0] === own) || byName(x[0], y[0]))[0][0];
    };
    const bMain = new Map([...bNets].map(([k, pins]) => [k, main(pins, aKey, k)]));
    const aMain = new Map([...aNets].map(([k, pins]) => [k, main(pins, bKey, k)]));
    const nameOf = (k: string) => k.startsWith('\u0000') ? null : k;
    const sample = (pins: string[] | undefined, self: string[]) => (pins ?? []).filter(p => !self.includes(p)).slice(0, 5);

    // A pin that goes between no net and a named net changed even when no other pin moved with it (a lone pin given a
    // port or label, or two floating pins joined on a named net): membership alone would call that a rename from
    // nothing. A lone pin between no net and an automatic net stays no change: no pin joined or left it.
    const named = (k: string) => { const name = nameOf(k); return name !== null && !isAuto(name); };
    const toOrFromNothing = (b: string, a: string) => (nameOf(b) === null && named(a)) || (named(b) && nameOf(a) === null);
    const moves = new Map<string, { before: string; after: string; pins: string[] }>();
    for (const pin of common) {
        const [b, a] = [bKey.get(pin)!, aKey.get(pin)!];
        if (bMain.get(b) === a && aMain.get(a) === b && !toOrFromNothing(b, a)) continue;
        // Pins on no net are each their own net; group them as one "no net" side.
        const group = `${nameOf(b) === null ? '' : b}\u0001${nameOf(a) === null ? '' : a}`;
        (moves.get(group) ?? moves.set(group, { before: b, after: a, pins: [] }).get(group)!).pins.push(pin);
    }
    for (const { before: b, after: a, pins } of moves.values()) {
        const ok = pins.filter(pinAllowed);
        const bad = pins.filter(pin => !pinAllowed(pin));
        for (const [list, section] of [[bad, found], [ok, allowed]] as const) {
            if (!list.length) continue;
            section.pin_moves.push({
                before: nameOf(b), after: nameOf(a), pins: list,
                was_with: sample(bNets.get(b), pins), now_with: sample(aNets.get(a), pins),
            });
        }
    }
    for (const [b, a] of bMain) {
        if (aMain.get(a) !== b || a === b) continue;
        const [bn, an] = [nameOf(b), nameOf(a)];
        if (bn === null || an === null || (isAuto(bn) && isAuto(an))) continue;
        const pins = bNets.get(b)!;
        into(pins.every(pinAllowed)).renamed_nets.push({ before: bn, after: an, pins: pins.length });
    }

    const count = (section: NetlistDiffSection) => Object.values(section).reduce((sum, list) => sum + list.length, 0);
    const summary = Object.fromEntries(Object.entries(found).map(([k, list]) => [k, list.length])) as NetlistDiff['summary'];
    summary.allowed = count(allowed);
    return { unchanged: count(found) === 0, summary, ...found, allowed };
}
