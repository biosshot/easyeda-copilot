import type {
    DrcBbox, DrcRow, InspectPcbNet, SimplifiedDrcCategory, SimplifiedDrcViolation,
} from '@copilot/shared/types/pcb/explain';

/** Native DRC `pos` is in 10-mil units: x 0.254 gives mm in the PCB API frame (same Y sign as get_current_pcb). */
export const DRC_POS_MM_PER_UNIT = 0.254;
const MAX_DEPTH = 16;

type RawNode = Record<string, unknown>;
/** One native finding with the names of the nodes above it, below its category. */
export type DrcEntry = { category: string; path: string[]; item: RawNode };
export type DrcViewOptions = { bbox?: DrcBbox };

function formatDrcMessage(str: string | undefined, param: Record<string, unknown> | undefined) {
    if (!str || !param) return str ?? '';
    return str.replace(/\{(\w+)\}/g, (_, key) => param[key] === undefined ? `{${key}}` : String(param[key]));
}

const scalar = (value: unknown) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
    ? value : undefined;
const round3 = (value: number) => Math.round(value * 1000) / 1000;

export function drcPositionMm(item: RawNode): [number, number] | undefined {
    const pos = item.pos as { x?: unknown; y?: unknown } | undefined;
    if (typeof pos?.x !== 'number' || typeof pos?.y !== 'number' || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return undefined;
    return [round3(pos.x * DRC_POS_MM_PER_UNIT), round3(pos.y * DRC_POS_MM_PER_UNIT)];
}

function explanationValue(item: RawNode, key: string) {
    const explanation = item.explanation as RawNode | undefined;
    return scalar((explanation?.param as RawNode | undefined)?.[key]) ?? scalar((explanation?.errData as RawNode | undefined)?.[key]);
}

export function simplifyItem(item: RawNode): SimplifiedDrcViolation {
    const explanation = item.explanation as RawNode | undefined;
    const param = explanation?.param as Record<string, unknown> | undefined;
    const obj1 = item.obj1 as Record<string, string> | undefined;
    const obj2 = item.obj2 as Record<string, string> | undefined;
    const pos = drcPositionMm(item);
    const objType = scalar(item.errorObjType);
    const minDistance = explanationValue(item, 'minDistance');
    const shouldBe = explanationValue(item, 'shouldBe');

    return {
        errorType: item.errorType as string,
        obj1: obj1?.suffix,
        obj2: obj2?.suffix,
        message: formatDrcMessage(explanation?.str as string | undefined, param),
        primitive_ids: Array.isArray(item.objs) ? item.objs.filter((id): id is string => typeof id === 'string') : undefined,
        rule_name: typeof item.ruleName === 'string' ? item.ruleName : undefined,
        layer: typeof item.layer === 'string' ? item.layer : undefined,
        ...(pos ? { pos } : {}),
        ...(objType !== undefined ? { obj_type: objType } : {}),
        ...(minDistance !== undefined ? { min_distance: minDistance } : {}),
        ...(shouldBe !== undefined ? { should_be: shouldBe } : {}),
    };
}

/** Throws unless EasyEDA returned the detailed (array) form; a malformed result must never read as clean. */
export function assertDetailedDrc(result: unknown): asserts result is unknown[] {
    if (!Array.isArray(result)) throw new Error('Native PCB DRC did not return detailed results');
}

/**
 * Every finding in a native result. Categories are usually category > group > item, but a node
 * with a `list` is walked at any depth, so deeper nesting is not lost.
 */
export function walkDrc(result: unknown[]): DrcEntry[] {
    const entries: DrcEntry[] = [];
    const visit = (node: unknown, category: string, path: string[], depth: number) => {
        if (!node || typeof node !== 'object' || depth > MAX_DEPTH) return;
        const record = node as RawNode;
        if (Array.isArray(record.list)) {
            const name = typeof record.name === 'string' ? record.name : '';
            for (const child of record.list) visit(child, category, [...path, name], depth + 1);
            return;
        }
        if (record.errorType !== undefined) entries.push({ category, path, item: record });
    };
    for (const node of result) {
        const record = (node && typeof node === 'object' ? node : {}) as RawNode;
        const category = typeof record.name === 'string' ? record.name : String(record.errorType ?? '');
        if (Array.isArray(record.list)) for (const child of record.list) visit(child, category, [], 1);
        else visit(record, category, [], 1);
    }
    return entries;
}

function inBbox(pos: [number, number] | undefined, bbox: DrcBbox) {
    if (!pos) return false;
    return pos[0] >= bbox.x && pos[0] <= bbox.x + bbox.width && pos[1] >= bbox.y && pos[1] <= bbox.y + bbox.height;
}

/** Findings left after the optional bbox filter. Rows without a position are dropped by a bbox. */
export function filterDrc(entries: DrcEntry[], options: DrcViewOptions = {}) {
    const { bbox } = options;
    return bbox ? entries.filter(entry => inBbox(drcPositionMm(entry.item), bbox)) : entries;
}

/** Grouped compact view. Counts describe the filtered set; the detail budget is shared across groups per category. */
export function summarizeDrc(result: unknown[], limit: number, options: DrcViewOptions = {}): SimplifiedDrcCategory[] {
    const categories = new Map<string, Map<string, RawNode[]>>();
    for (const entry of filterDrc(walkDrc(result), options)) {
        const groups = categories.get(entry.category) ?? new Map<string, RawNode[]>();
        const name = entry.path.length ? entry.path.join(' / ') : entry.category;
        groups.set(name, [...(groups.get(name) ?? []), entry.item]);
        categories.set(entry.category, groups);
    }
    return [...categories].map(([name, groupMap]) => {
        const groups = [...groupMap].map(([groupName, list]) => ({ name: groupName, list }));
        const perGroup = Math.max(1, Math.floor(limit / Math.max(1, groups.length)));
        return {
            name,
            violation_count: groups.reduce((sum, group) => sum + group.list.length, 0),
            ...(groups.some(group => group.list.length > perGroup) ? { truncated: true as const } : {}),
            list: groups.map(group => ({
                name: group.name,
                violation_count: group.list.length,
                ...(group.list.length > perGroup ? { truncated: true as const } : {}),
                list: group.list.slice(0, perGroup).map(item => {
                    const { errorType, ...violation } = simplifyItem(item);
                    return violation;
                }),
            })),
        };
    });
}

/** Every filtered finding as one compact tuple (see DRC_ROW_COLUMNS), for files and diffs between runs. */
export function drcRows(result: unknown[], options: DrcViewOptions = {}): DrcRow[] {
    return filterDrc(walkDrc(result), options).map(({ item }) => {
        const v = simplifyItem(item);
        return [
            String(v.errorType ?? ''), v.obj_type ?? '', v.obj1 ?? '', v.obj2 ?? '',
            v.pos?.[0] ?? null, v.pos?.[1] ?? null, v.layer ?? '',
            v.min_distance ?? '', v.should_be ?? '', (v.primitive_ids ?? []).join(','),
        ];
    });
}

/** Findings for one net, filtered before limiting details. */
export function netDrc(result: unknown[], net: string, limit: number): Extract<InspectPcbNet['drc'], { violations: unknown }> {
    const token = `(${net})`;
    const mentionsNet = (suffix?: string) => suffix === token || suffix?.startsWith(token + ':') || suffix?.startsWith(token + ' ');
    const violations: SimplifiedDrcViolation[] = [];
    for (const entry of walkDrc(result)) {
        const violation = simplifyItem(entry.item);
        if (!entry.path.includes(net) && !mentionsNet(violation.obj1) && !mentionsNet(violation.obj2)) continue;
        violations.push(violation);
    }
    const count = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 24;
    return {
        violation_count: violations.length,
        ...(violations.length > count ? { truncated: true as const } : {}),
        violations: violations.slice(0, count),
    };
}

export async function nativePcbDrc(): Promise<unknown[]> {
    const result = await eda.pcb_Drc.check(true, false, true);
    assertDetailedDrc(result);
    return result;
}

export async function checkPcbDrc(limit: number, options: DrcViewOptions = {}): Promise<SimplifiedDrcCategory[]> {
    return summarizeDrc(await nativePcbDrc(), limit, options);
}

/** Parse a request's bbox; anything malformed is an error rather than a silent full-board result. */
export function readDrcBbox(value: unknown): DrcBbox | undefined {
    if (value === undefined || value === null) return undefined;
    const box = value as Record<string, unknown>;
    const numbers = ['x', 'y', 'width', 'height'].map(key => box?.[key]);
    if (!numbers.every(n => typeof n === 'number' && Number.isFinite(n)) || (numbers[2] as number) <= 0 || (numbers[3] as number) <= 0) {
        throw new Error('bbox needs finite x, y and positive width, height in mm');
    }
    const [x, y, width, height] = numbers as number[];
    return { x, y, width, height };
}
