/**
 * Project netlist digest built from EasyEDA's own netlist export (`getNetlistFile(undefined, 'EasyEDA')`).
 *
 * The export is JSON: `{ components: { <key>: { props: { Designator, ... }, pinInfoMap: { <n>: { number, name, net } } } } }`.
 * A pin on no net has `net: ''`. Every such pin is its own net, so the digest keeps it as `null`, never as a shared
 * empty name.
 */

export interface NetlistPart {
    name?: string;
    value?: string;
    supplier_part?: string;
    manufacturer_part?: string;
    footprint?: string;
    device?: string;
    unique_id?: string;
    /** Pin number -> net name; null for a pin on no net. */
    pins: Record<string, string | null>;
}

export interface ProjectNetlist {
    version: 1;
    /** Parts by designator. Units of a multi-part designator are merged. */
    parts: Record<string, NetlistPart>;
    warnings?: string[];
}

/** Part fields compared by a netlist diff, with the EasyEDA property each one is read from (first match wins). */
export const NETLIST_PART_FIELDS: Record<Exclude<keyof NetlistPart, 'pins'>, string[]> = {
    name: ['Name'],
    value: ['Value'],
    supplier_part: ['Supplier Part'],
    manufacturer_part: ['Manufacturer Part'],
    footprint: ['FootprintName', 'Footprint'],
    device: ['DeviceName', 'Device'],
    unique_id: ['Unique ID'],
};

const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined;

/** Digest of an EasyEDA-format netlist (parsed JSON or its text). Throws when the shape is not that format. */
export function digestEasyedaNetlist(raw: unknown): ProjectNetlist {
    const json = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
    const components = record(record(json)?.components);
    if (!components) throw new Error('not an EasyEDA netlist: no components object');
    const parts: Record<string, NetlistPart> = {};
    const warnings: string[] = [];
    let unnamed = 0;
    for (const component of Object.values(components)) {
        const props = record(record(component)?.props) ?? {};
        const designator = text(props.Designator)?.trim();
        if (!designator) { unnamed++; continue; }
        const part = parts[designator] ??= { pins: {} };
        for (const [field, keys] of Object.entries(NETLIST_PART_FIELDS) as Array<[keyof typeof NETLIST_PART_FIELDS, string[]]>) {
            const value = keys.map(key => text(props[key])).find(v => v !== undefined && v !== '');
            if (value !== undefined && part[field] === undefined) part[field] = value;
        }
        for (const [key, info] of Object.entries(record(record(component)?.pinInfoMap) ?? {})) {
            const pin = record(info);
            const number = text(pin?.number) ?? key;
            const net = text(pin?.net)?.trim() || null;
            if (number in part.pins && part.pins[number] !== net) {
                warnings.push(`${designator}.${number} is listed twice with nets ${part.pins[number] ?? '(none)'} and ${net ?? '(none)'}; kept the first`);
                continue;
            }
            part.pins[number] = net;
        }
    }
    if (unnamed) warnings.push(`${unnamed} component(s) without a designator skipped`);
    return { version: 1, parts, ...(warnings.length ? { warnings } : {}) };
}

/** "R1.2" -> net for every pin of the digest; '' for a pin on no net. */
export function pinNetsOf(netlist: ProjectNetlist) {
    const pins = new Map<string, string>();
    for (const [designator, part] of Object.entries(netlist.parts)) {
        for (const [number, net] of Object.entries(part.pins)) pins.set(`${designator}.${number}`, net ?? '');
    }
    return pins;
}
