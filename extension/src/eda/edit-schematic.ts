import { formatRollbackReadBack, type RollbackOutcome, type RollbackScope } from '@copilot/shared/rollback';
import type { EditSchematicOp, EditSchematicResult } from '@copilot/shared/types/edit-schematic';
import { getPartUuid } from '@copilot/shared/types/lcsc';
import { withTimeout } from '../timeout';
import { RollbackRefusedError } from './rollback-guard';
import { DRAWING_SHEETS } from './schematic-page-geometry';
import { shortDelay } from './editor-timers';
import { readPartUuidFromPrimitive, resolvedPartUuid } from './component-part-ref';

/**
 * `edit-schematic`: validate a batch of native edits against the current page, then apply it
 * under one checkpoint. Any failure restores that checkpoint by its explicit id.
 * Identity (which primitive, which pin) is resolved up front; coordinates are read when an op runs,
 * so `move U4` followed by `wire U4.12` uses the moved pin.
 */

type Point = [number, number];
type Kind = 'part' | 'flag' | 'port' | 'sheet' | 'other';
/** The runtime surface used here; typings lag the runtime (R7 setters), so stay structural. */
type NativeComponent = {
    getState_PrimitiveId(): string;
    getState_ComponentType?(): string;
    getState_Designator?(): string | undefined;
    getState_X(): number;
    getState_Y(): number;
    getState_Rotation?(): number;
    getState_Mirror?(): boolean;
    getState_Net?(): string | undefined;
    getState_Name?(): string | undefined;
    getState_AddIntoBom?(): boolean | undefined;
    getState_AddIntoPcb?(): boolean | undefined;
    getState_OtherProperty?(): Record<string, string | number | boolean> | undefined;
    getState_Manufacturer?(): string | undefined;
    getState_ManufacturerId?(): string | undefined;
    getState_Supplier?(): string | undefined;
    getState_SupplierId?(): string | undefined;
    setState_OtherProperty?(value: Record<string, string | number | boolean>): unknown;
    toAsync?(): NativeComponent;
    done?(): Promise<unknown>;
};
type NativePin = {
    getState_PinNumber?(): unknown;
    getState_PinName?(): unknown;
    getState_X(): number;
    getState_Y(): number;
    getState_NoConnected?(): boolean;
    setState_NoConnected?(value: boolean): unknown;
    toAsync?(): NativePin;
    done?(): Promise<unknown>;
};
type ModifyProperty = {
    x?: number; y?: number; designator?: string; name?: string; addIntoBom?: boolean; addIntoPcb?: boolean;
    manufacturer?: string; manufacturerId?: string; supplier?: string; supplierId?: string;
    otherProperty?: Record<string, string | number | boolean>;
};
type StateProp = 'manufacturer' | 'manufacturerId' | 'supplier' | 'supplierId';
type NativeCreated = { getState_PrimitiveId?(): string } | undefined;
type NativeDeleteApi = { delete(id: string): Promise<boolean>; getAllPrimitiveId(): Promise<string[]>; get?(id: string): Promise<unknown> };
type Entry = { id: string; kind: Kind; type: string; designator: string; base: string; obj: NativeComponent };
type PinHit = { unitId: string; number: string; name: string; x: number; y: number; nc?: boolean; obj: NativePin };
type FlagKind = 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround';
type PortDirection = 'IN' | 'OUT' | 'BI';

export type EditSchematicDeps = {
    checkpointer: {
        save(minor: boolean, name?: string): Promise<string | null>;
        restore(id?: string, allAgree?: boolean): Promise<boolean>;
        /** Guarded automatic rollback: refuses when records outside `scope` changed since the checkpoint. */
        rollback?(id: string, scope: RollbackScope): Promise<RollbackOutcome>;
    };
    signal?: AbortSignal;
    /** Re-checked before every op (target document still active). */
    guard?: () => Promise<void>;
    /** Pause before re-trying deletes that did not stick. */
    settleMs?: number;
    nativeTimeoutMs?: number;
};

type Ctx = {
    alias: Map<string, string>;
    created: Record<string, string | string[]>;
    placed?: NonNullable<EditSchematicResult['placed']>;
    rotations?: NonNullable<EditSchematicResult['rotations']>;
    deleted: string[];
    warnings: string[];
};

type Step = { index: number; op: string; describe: string; run: (ctx: Ctx) => Promise<void> };

const KIND_BY_TYPE: Record<string, Kind> = { part: 'part', netflag: 'flag', netport: 'port', sheet: 'sheet' };
const FLAG_KIND: Record<string, FlagKind> = {
    power: 'Power', ground: 'Ground', analog_ground: 'AnalogGround', protect_ground: 'ProtectGround',
};
/**
 * Part properties that EasyEDA keeps in component state, not in otherProperty: writing them through
 * otherProperty works, but the read-back must use the state getter.
 */
const STATE_PROPS: Record<string, StateProp> = {
    'manufacturer': 'manufacturer', 'manufacturer part': 'manufacturerId',
    'supplier': 'supplier', 'supplier part': 'supplierId',
};
const STATE_GETTERS: Record<StateProp, keyof NativeComponent> = {
    manufacturer: 'getState_Manufacturer', manufacturerId: 'getState_ManufacturerId',
    supplier: 'getState_Supplier', supplierId: 'getState_SupplierId',
};
const DIRS: Record<string, Point> = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] };

const clean = (v: number) => {
    const r = Math.round(v * 100) / 100;
    return Object.is(r, -0) ? 0 : r;
};
const pt = (p: Point): Point => [clean(p[0]), clean(p[1])];
const fmt = (p: Point) => `(${p[0]},${p[1]})`;
const same = (a: Point, b: Point) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
/** A vertex of a flat [x1, y1, x2, y2, ...] line lies on p (0.01 tolerance: rotated pins drift by ~1e-13). */
const touches = (line: number[], p: Point) => {
    for (let i = 0; i + 1 < line.length; i += 2) {
        if (Math.abs(line[i] - p[0]) < 0.01 && Math.abs(line[i + 1] - p[1]) < 0.01) return true;
    }
    return false;
};
/** A zero-length wire: every vertex of the flat line on its first point (0.01 tolerance). */
const isDot = (line: number[]) => line.length >= 4 && line.every((v, i) => Math.abs(v - line[i % 2]) < 0.01);
/** p lies on the orthogonal polyline `path` (on a segment or a corner), 0.01 tolerance. */
const onPath = (path: Point[], p: Point) => path.some((a, i) => {
    const b = path[i + 1] ?? a;
    const within = (v: number, u: number, w: number) => v >= Math.min(u, w) - 0.01 && v <= Math.max(u, w) + 0.01;
    return within(p[0], a[0], b[0]) && within(p[1], a[1], b[1])
        && (Math.abs(a[0] - b[0]) < 0.01 || Math.abs(a[1] - b[1]) < 0.01);
});
/** Pins other than the two ends that a wire along `path` would touch: each is a short. */
export function pinsOnPath<T extends { x: number; y: number }>(path: Point[], pins: T[]): T[] {
    const [a, b] = [path[0], path[path.length - 1]];
    const end = (p: T) => (Math.abs(p.x - a[0]) < 0.01 && Math.abs(p.y - a[1]) < 0.01)
        || (Math.abs(p.x - b[0]) < 0.01 && Math.abs(p.y - b[1]) < 0.01);
    return pins.filter(p => !end(p) && onPath(path, [p.x, p.y]));
}
/**
 * Default label stub. EasyEDA puts the net text's left edge at the wire's midpoint and runs it to the right
 * (measured: a wire from 710 to 780 puts the text at 745, 820..840 at 830). On a stub to the left of a pin the text
 * therefore needs half the stub: length >= 2 x (text width ~4.6/char + 5 gap), rounded up to 5.
 */
export function labelStubLength(net: string, dir: 'up' | 'down' | 'left' | 'right') {
    return dir === 'left' ? Math.max(20, Math.ceil((2 * (4.6 * net.length + 5)) / 5) * 5) : 20;
}
/** Rotation normalised to 0..359. */
const normRotation = (r: number) => ((Math.round(r) % 360) + 360) % 360;
const isQuarter = (r: number) => r === 90 || r === 270;
/** 90 <-> 270; 0 and 180 are their own partner. */
export const rotationPartner = (r: number) => isQuarter(r) ? (r + 180) % 360 : r;
/** Rotation as getState_Rotation (and get_schematic) report it; undefined when this build has no getter. */
const readRotation = (obj?: { getState_Rotation?(): number }) =>
    typeof obj?.getState_Rotation === 'function' ? normRotation(Number(obj.getState_Rotation())) : undefined;
/** A coordinate already on the 0.01 grid snaps to it exactly; anything else is left alone. */
const snap = (v: number) => Math.abs(v - clean(v)) < 1e-6 ? clean(v) : v;
const offGrid = (v: number) => Math.abs(v - Math.round(v * 100) / 100) > 1e-6;
// Retry settles are short; shortDelay keeps them on time while EasyEDA is in the background.
const delay = shortDelay;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** "U1.2" (multi-part unit) -> "U1"; other designators unchanged. */
export function baseDesignator(designator: string) {
    const d = designator.trim();
    const dot = d.lastIndexOf('.');
    return dot > 0 && /^\d+$/.test(d.slice(dot + 1)) ? d.slice(0, dot) : d;
}

/** Rotate a direction clockwise by `rotation` degrees (EasyEDA schematic rotation, Y up). */
export function rotateCw([x, y]: Point, rotation: number): Point {
    let v: Point = [x, y];
    for (let i = 0; i < (((rotation / 90) % 4) + 4) % 4; i++) v = [v[1], -v[0]];
    return [v[0] + 0, v[1] + 0];
}

/** Points of an orthogonal polyline: corners inserted, duplicates and collinear middles removed. */
export function orthogonalPath(points: Point[], prefer: 'h-first' | 'v-first' = 'h-first'): Point[] {
    const out: Point[] = [];
    const push = (p: Point) => { if (!out.length || !same(out[out.length - 1], p)) out.push(p); };
    points.forEach((p, i) => {
        if (i > 0) {
            const a = out[out.length - 1];
            if (a[0] !== p[0] && a[1] !== p[1]) push(prefer === 'h-first' ? [p[0], a[1]] : [a[0], p[1]]);
        }
        push(p);
    });
    for (let i = out.length - 2; i > 0; i--) {
        const [a, b, c] = [out[i - 1], out[i], out[i + 1]];
        if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) out.splice(i, 1);
    }
    return out;
}

/** Flag kind of an existing net flag: its name first, then its net. */
export function inferFlagKind(name: string, net: string): FlagKind | undefined {
    for (const text of [name, net]) {
        const t = text.toUpperCase();
        if (/PGND|PROTECT/.test(t)) return 'ProtectGround';
        if (/AGND|ANALOG/.test(t)) return 'AnalogGround';
        if (/GND|GROUND/.test(t)) return 'Ground';
        if (/POWER|VCC|VDD|^\+|V\d/.test(t)) return 'Power';
    }
    return undefined;
}

export function inferPortDirection(name: string): PortDirection | undefined {
    const match = /netport[-_ ]?(IN|OUT|BI)\b/i.exec(name);
    return match ? match[1].toUpperCase() as PortDirection : undefined;
}

class Page {
    components: Entry[] = [];
    private wires?: Map<string, number[]>;
    private texts?: Map<string, string>;
    private pins = new Map<string, NativePin[]>();
    constructor(private call: (label: string, p: unknown) => Promise<unknown>) {}

    async load() {
        const all = (await this.call('sch_PrimitiveComponent.getAll', eda.sch_PrimitiveComponent.getAll()) ?? []) as NativeComponent[];
        this.components = all.map(obj => {
            const type = String(obj.getState_ComponentType?.() ?? '');
            const designator = String(obj.getState_Designator?.() ?? '');
            return {
                id: String(obj.getState_PrimitiveId()), kind: KIND_BY_TYPE[type] ?? 'other', type,
                designator, base: baseDesignator(designator), obj,
            };
        });
    }

    async wireLines(fresh = false) {
        type Wire = { getState_PrimitiveId(): string; getState_Line?(): unknown[] };
        if (fresh) this.wires = undefined;
        this.wires ??= new Map((((await this.call('sch_PrimitiveWire.getAll', eda.sch_PrimitiveWire.getAll())) ?? []) as Wire[])
            .map(w => [String(w.getState_PrimitiveId()), (w.getState_Line?.() ?? []).flat(Infinity) as number[]]));
        return this.wires;
    }

    async textContents() {
        type Text = { getState_PrimitiveId(): string; getState_Content?(): string };
        this.texts ??= new Map((((await this.call('sch_PrimitiveText.getAll', eda.sch_PrimitiveText.getAll())) ?? []) as Text[])
            .map(t => [String(t.getState_PrimitiveId()), String(t.getState_Content?.() ?? '')]));
        return this.texts;
    }

    async pinsOf(unitId: string, fresh = false) {
        if (fresh || !this.pins.has(unitId)) {
            const pins = await this.call('getAllPinsByPrimitiveId', eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(unitId)) ?? [];
            this.pins.set(unitId, pins as NativePin[]);
        }
        return this.pins.get(unitId)!;
    }

    private pinPose = new Map<string, string>();
    /** Every part pin on the page now, labelled "R3.2"; pins re-read only for parts added or moved since. */
    async partPins() {
        const all = (await this.call('sch_PrimitiveComponent.getAll', eda.sch_PrimitiveComponent.getAll()) ?? []) as NativeComponent[];
        const out: Array<PinHit & { label: string }> = [];
        await Promise.all(all.filter(obj => String(obj.getState_ComponentType?.() ?? '') === 'part').map(async obj => {
            const id = String(obj.getState_PrimitiveId());
            const pose = [obj.getState_X?.(), obj.getState_Y?.(), obj.getState_Rotation?.(), obj.getState_Mirror?.()].join(',');
            const fresh = this.pinPose.get(id) !== pose;
            this.pinPose.set(id, pose);
            const designator = String(obj.getState_Designator?.() ?? id);
            for (const pin of await this.pinsOf(id, fresh)) {
                const hit = readPin(id, pin);
                out.push({ ...hit, label: `${designator}.${hit.number}` });
            }
        }));
        return out;
    }

    /** Parts whose designator, or base designator, equals `name`. */
    partsNamed(name: string) {
        const parts = this.components.filter(c => c.kind === 'part');
        const exact = parts.filter(c => c.designator === name);
        return exact.length ? exact : parts.filter(c => c.base === name);
    }

    byId(id: string) {
        return this.components.find(c => c.id === id);
    }
}

function readPin(unitId: string, pin: NativePin): PinHit {
    return {
        unitId,
        number: String(pin.getState_PinNumber?.() ?? ''),
        name: String(pin.getState_PinName?.() ?? ''),
        x: clean(Number(pin.getState_X())),
        y: clean(Number(pin.getState_Y())),
        nc: typeof pin.getState_NoConnected === 'function' ? Boolean(pin.getState_NoConnected()) : undefined,
        obj: pin,
    };
}

export async function editSchematic(
    body: Record<string, unknown>,
    deps: EditSchematicDeps,
): Promise<EditSchematicResult> {
    const { signal } = deps;
    const nativeTimeoutMs = deps.nativeTimeoutMs ?? 20_000;
    const settleMs = deps.settleMs ?? 150;
    // Native calls fail by returning undefined/false as often as by throwing; callers check results.
    /** Primitive ids this batch changed or deleted: its own records for a guarded rollback. */
    const touched = new Set<string>();
    const call = (label: string, p: unknown): Promise<unknown> => withTimeout(Promise.resolve(p), nativeTimeoutMs, `Timed out in ${label}`);

    if (!Array.isArray(body.ops) || !body.ops.length) throw new Error('edit-schematic needs a non-empty ops array.');
    const ops = body.ops as EditSchematicOp[];
    const dryRun = body.dry_run === true;

    const page = new Page(call);
    await page.load();
    signal?.throwIfAborted();

    // ---- validation state (simulated batch effects) ----
    const errors: string[] = [];
    const planWarnings: string[] = [];
    const deletedIds = new Set<string>();
    const shifted = new Map<string, Point | 'unknown'>();
    const ncState = new Map<string, boolean>();
    const designators = new Map<string, Set<string>>();
    for (const c of page.components) if (c.kind === 'part') {
        if (!designators.has(c.base)) designators.set(c.base, new Set());
        designators.get(c.base)!.add(c.id);
    }

    const live = (id: string, what: string) => {
        if (deletedIds.has(id)) throw new Error(`${what} was deleted by an earlier op`);
    };

    const resolvePin = async (ref: string): Promise<PinHit> => {
        const dot = ref.indexOf('.');
        if (dot <= 0 || dot === ref.length - 1) throw new Error(`bad pin reference "${ref}" (use "U4.12" or "U4.REF_SEL")`);
        const des = ref.slice(0, dot);
        const key = ref.slice(dot + 1);
        let units = page.partsNamed(des);
        if (!units.length) {
            const byId = page.byId(des);
            if (byId && byId.kind === 'part') units = [byId];
        }
        if (!units.length) throw new Error(`part ${des} not found on this page`);
        const pins: PinHit[] = [];
        for (const unit of units) for (const pin of await page.pinsOf(unit.id)) pins.push(readPin(unit.id, pin));
        let hits = pins.filter(p => p.number === key);
        if (!hits.length) hits = pins.filter(p => p.name === key);
        if (!hits.length) hits = pins.filter(p => p.name.toUpperCase() === key.toUpperCase());
        if (!hits.length) throw new Error(`pin ${ref} not found (${units.length > 1 ? `${units.length} units, ` : ''}${pins.length} pins)`);
        if (hits.length > 1) {
            // Some symbols give two physical pins one number: no reference can tell them apart, only their position.
            if (hits.every(h => h.number === hits[0].number)) {
                throw new Error(`pin ${ref}: ${hits.length} pins share number ${hits[0].number} (at ${hits.map(h => fmt([h.x, h.y])).join(', ')}); `
                    + 'address the one you mean by position: [x, y] for a wire end, at: [x, y] for a flag or port');
            }
            throw new Error(`pin ${ref} is ambiguous: matches pins ${hits.map(h => h.number).join(', ')}; use a pin number`);
        }
        live(hits[0].unitId, `part ${des}`);
        return hits[0];
    };

    const pinKey = (hit: PinHit) => `${hit.unitId}:${hit.number}`;
    const isNc = (hit: PinHit) => ncState.get(pinKey(hit)) ?? hit.nc ?? false;
    const plannedPoint = (hit: PinHit): string => {
        const s = shifted.get(hit.unitId);
        if (s === 'unknown') return '(after rotate)';
        return fmt(pt(s ? [hit.x + s[0], hit.y + s[1]] : [hit.x, hit.y]));
    };

    /** Pin coordinates at apply time (re-read: earlier ops may have moved the part). */
    const pinNow = async (ctx: Ctx, hit: PinHit): Promise<PinHit> => {
        const unitId = ctx.alias.get(hit.unitId) ?? hit.unitId;
        const pins = (await page.pinsOf(unitId, true)).map(p => readPin(unitId, p));
        const found = pins.find(p => p.number === hit.number);
        if (!found) throw new Error(`pin ${hit.number} of ${unitId} disappeared`);
        return found;
    };

    const resolveSingle = (target: string, op: string, allow: Kind[]): Entry => {
        const named = page.partsNamed(target);
        if (named.length > 1) {
            throw new Error(`${target} matches ${named.length} units (${named.map(n => n.id).join(', ')}); use a primitive id`);
        }
        const entry = named[0] ?? page.byId(target);
        if (!entry) throw new Error(`target ${target} not found (designator or net flag/port id expected)`);
        if (!allow.includes(entry.kind)) throw new Error(`${op} does not support ${entry.type || entry.kind} ${target}`);
        live(entry.id, `target ${target}`);
        return entry;
    };

    /**
     * A wire id as get_schematic include_geometry gives it: `id`, or `id#k` for one run of a wire that holds several.
     * Native calls act on the whole wire, so `#k` is dropped with a plan warning. Undefined when it is no wire.
     */
    const wireId = async (index: number, target: string) => {
        const lines = await page.wireLines();
        if (lines.has(target)) return target;
        const base = /^(.+)#\d+$/.exec(target)?.[1];
        if (!base || !lines.has(base)) return undefined;
        planWarnings.push(`op ${index}: ${target} is one run of wire ${base}; the op acts on the whole wire, all its runs`);
        return base;
    };

    /** Wire ends on these pins, read fresh at apply time (earlier ops may have added or deleted wires). */
    const wireEndsAt = async (pins: PinHit[]) => {
        const lines = await page.wireLines(true);
        let count = 0;
        for (const line of lines.values()) for (let i = 0; i + 1 < line.length; i += 2) {
            if (pins.some(p => same([p.x, p.y], [clean(line[i]), clean(line[i + 1])]))) count++;
        }
        return count;
    };

    /** Modify, read back, retry once: back-to-back native modifies can return truthy and drop the write. */
    const modifyVerified = async (id: string, property: ModifyProperty, label: string, otherKeys: string[] = []) => {
        touched.add(id);
        const mismatch = (obj: NativeComponent | undefined) => {
            if (!obj) return 'part missing after modify';
            const bad: string[] = [];
            const near = (a: unknown, b: number) => Math.abs(Number(a) - b) <= 0.01;
            if (property.x !== undefined && !near(obj.getState_X(), property.x)) bad.push('x');
            if (property.y !== undefined && !near(obj.getState_Y(), property.y)) bad.push('y');
            const designator = obj.getState_Designator?.();
            if (property.designator !== undefined && designator !== undefined && baseDesignator(designator) !== property.designator) bad.push('designator');
            const name = obj.getState_Name?.();
            if (property.name !== undefined && name !== undefined && name !== property.name) bad.push('name');
            const bom = obj.getState_AddIntoBom?.();
            if (property.addIntoBom !== undefined && typeof bom === 'boolean' && bom !== property.addIntoBom) bad.push('addIntoBom');
            const pcb = obj.getState_AddIntoPcb?.();
            if (property.addIntoPcb !== undefined && typeof pcb === 'boolean' && pcb !== property.addIntoPcb) bad.push('addIntoPcb');
            for (const [key, getter] of Object.entries(STATE_GETTERS) as Array<[StateProp, keyof NativeComponent]>) {
                const read = obj[getter] as (() => string | undefined) | undefined;
                if (property[key] !== undefined && typeof read === 'function' && String(read.call(obj) ?? '') !== property[key]) bad.push(key);
            }
            const other = obj.getState_OtherProperty?.();
            if (property.otherProperty && other) {
                for (const key of otherKeys) if (String(other[key]) !== String(property.otherProperty[key])) bad.push(key);
            }
            return bad.join(', ');
        };
        for (let attempt = 0; ; attempt++) {
            const result = await call('sch_PrimitiveComponent.modify', eda.sch_PrimitiveComponent.modify(id, property as never));
            if (!result) throw new Error(`modify refused ${label}`);
            const bad = mismatch(await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(id)) as NativeComponent | undefined);
            if (!bad) return;
            if (attempt >= 1) throw new Error(`${label}: ${bad} did not persist`);
            await delay(settleMs);
        }
    };

    /**
     * Turn a part so that getState_Rotation reads `wanted` (the value get_schematic shows). The value is never assumed:
     * write, read back, and correct once. `written` means create() already wrote `wanted`; EasyEDA 3.2's create turns
     * the other way (create 90 reads back 270), so a wrong read-back after create is fixed by modify(wanted). Should a
     * modify itself read back the 90/270 partner, the partner is written once. The turn must not move the origin.
     */
    const applyRotation = async (id: string, wanted: number, label: string,
        opts: { mirror?: boolean; written?: boolean; origin?: Point } = {}) => {
        touched.add(id);
        const get = async () => await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(id)) as NativeComponent | undefined;
        const warnings: string[] = [];
        let obj = await get();
        if (!obj) throw new Error(`${label} not found`);
        const origin: Point = opts.origin ?? [Number(obj.getState_X()), Number(obj.getState_Y())];
        let read = readRotation(obj);
        const mirrorOk = (o: NativeComponent) => opts.mirror === undefined || typeof o.getState_Mirror !== 'function'
            || Boolean(o.getState_Mirror()) === opts.mirror;
        if (!opts.written && read === wanted && mirrorOk(obj)) return { rotation: read, writes: 0, warnings };
        let writes = 0;
        const write = async (property: Record<string, unknown>) => {
            const result = await call('sch_PrimitiveComponent.modify', eda.sch_PrimitiveComponent.modify(id, property as never));
            if (!result) throw new Error(`modify refused rotating ${label}`);
            writes++;
            const now = await get();
            if (!now) throw new Error(`${label} missing after modify`);
            return now;
        };
        let value = wanted;
        // create() can turn the other way from modify() (EasyEDA 3.2 creates at 90 what modify and the read-back
        // call 270). modify() reads back what it wrote, so a create that reads back wrong is corrected by writing
        // `wanted` itself, not its partner. Only a modify that reads back swapped gets the partner.
        let lastWasModify = !opts.written;
        if (!opts.written) {
            // Rotation already right: only the mirror changes, so a swapping build is not turned 180 and back.
            obj = await write({ ...(read === wanted ? {} : { rotation: value }), ...(opts.mirror !== undefined ? { mirror: opts.mirror } : {}) });
        }
        for (let tries = 0; ; tries++) {
            read = readRotation(obj);
            if (read === undefined) {
                warnings.push(`${label}: this build has no getState_Rotation, so rotation ${wanted} was not read back`);
                break;
            }
            if (read === wanted) break;
            if (tries >= 2) throw new Error(`${label}: rotation reads ${read} after writing ${value}, wanted ${wanted}`);
            if (lastWasModify && isQuarter(wanted) && read === rotationPartner(wanted) && value === wanted) value = rotationPartner(wanted);
            else if (lastWasModify) await delay(settleMs); // a dropped write: the same value once more
            obj = await write({ rotation: value });
            lastWasModify = true;
        }
        // A mirror write can be dropped like any other: read it back and write it once more.
        if (opts.mirror !== undefined && !mirrorOk(obj)) {
            await delay(settleMs);
            obj = await write({ mirror: opts.mirror });
            if (!mirrorOk(obj)) throw new Error(`${label}: mirror reads ${Boolean(obj.getState_Mirror?.())} after writing ${opts.mirror}`);
            read = readRotation(obj);
            if (read !== undefined && read !== wanted) throw new Error(`${label}: rotation reads ${read} after the mirror write, wanted ${wanted}`);
        }
        const target: Point = [snap(origin[0]), snap(origin[1])];
        if (writes && (Number(obj.getState_X()) !== target[0] || Number(obj.getState_Y()) !== target[1])) {
            await modifyVerified(id, { x: target[0], y: target[1] }, `position of ${label} after the turn`);
        }
        if (writes) {
            const pins = (await page.pinsOf(id, true)).map(p => ({ n: String(p.getState_PinNumber?.() ?? ''), x: Number(p.getState_X()), y: Number(p.getState_Y()) }));
            const off = pins.filter(p => offGrid(p.x) || offGrid(p.y));
            if (off.length) {
                warnings.push(`${label} pins off the 0.01 grid after the turn: ${off.slice(0, 5).map(p => `${p.n}(${p.x},${p.y})`).join(', ')}`
                    + `${off.length > 5 ? ` and ${off.length - 5} more` : ''}; wires may not meet them`);
            }
        }
        return { rotation: read ?? wanted, writes, warnings };
    };

    /** `warn` hears about segments EasyEDA merged into a wire that existed before. */
    const createWire = async (path: Point[], warn?: (text: string) => void) => {
        const before = warn ? new Set((await page.wireLines(true)).keys()) : undefined;
        const ids: string[] = [];
        for (let i = 0; i + 1 < path.length; i++) {
            const [a, b] = [pt(path[i]), pt(path[i + 1])];
            // One segment per call: multi-segment create can throw "create failed!". No net argument.
            const wire = await call('sch_PrimitiveWire.create', eda.sch_PrimitiveWire.create([a[0], a[1], b[0], b[1]]));
            const id = (wire as NativeCreated)?.getState_PrimitiveId?.();
            if (!id) throw new Error(`wire segment ${fmt(a)}-${fmt(b)} was not created`);
            // EasyEDA merges a segment into the wire it continues and returns that wire's id again.
            if (!ids.includes(String(id))) ids.push(String(id));
        }
        const merged = ids.filter(id => before?.has(id));
        if (merged.length) warn!(`merged into existing wire ${merged.join(', ')}; that id now covers the older run too, so deleting it removes both`);
        return ids;
    };

    /** Name a wire (a net label), read back, retry once: native modify can drop the write silently. */
    const nameWire = async (id: string, net: string) => {
        type Wire = { getState_Net?(): string | undefined };
        touched.add(id);
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt) await delay(settleMs);
            const result = await call('sch_PrimitiveWire.modify', eda.sch_PrimitiveWire.modify(id, { net }));
            if (!result) throw new Error(`modify refused naming wire ${id} ${net}`);
            const wire = await call('sch_PrimitiveWire.get', eda.sch_PrimitiveWire.get(id)) as Wire | undefined;
            if (wire?.getState_Net?.() === net) return;
        }
        throw new Error(`net name ${net} on wire ${id} did not persist`);
    };

    /** Full library device for an LCSC number (the 16-hex id of a placed part hangs create). */
    const devices = new Map<string, unknown>();
    const lcscDevice = async (lcsc: string) => {
        if (!devices.has(lcsc)) {
            type Item = { supplierId?: string; lcsc?: string };
            const list = ((await call('lib_Device.getByLcscIds', eda.lib_Device.getByLcscIds([lcsc]))) ?? []) as Item[];
            const exact = list.filter(d => d.supplierId === lcsc || d.lcsc === lcsc);
            const device = exact[0] ?? (list.length === 1 ? list[0] : undefined);
            if (!device) throw new Error(`LCSC ${lcsc} not found in the system library`);
            devices.set(lcsc, device);
        }
        return devices.get(lcsc);
    };

    /** `library_uuid: "lcsc"` (the alias component_search uses) makes create hang; map it to the system library uuid. */
    let systemLibrary: Promise<string | undefined> | undefined;
    const libraryUuidOf = async (libraryUuid: string) => {
        if (!/^(lcsc|system)$/i.test(libraryUuid.trim())) return libraryUuid;
        systemLibrary ??= (async () => {
            const list = (eda as { lib_LibrariesList?: { getSystemLibraryUuid?(): Promise<string | undefined> } }).lib_LibrariesList;
            if (typeof list?.getSystemLibraryUuid !== 'function') return undefined;
            return await call('lib_LibrariesList.getSystemLibraryUuid', list.getSystemLibraryUuid()) as string | undefined;
        })();
        const uuid = await systemLibrary;
        if (!uuid) throw new Error(`device library_uuid "${libraryUuid}" could not be resolved to the system library; use lcsc: "Cxxxx" or the system library uuid`);
        return uuid;
    };

    /**
     * Which device a unit is, for the shared-designator check: the 32-hex library uuid and the supplier part (LCSC
     * number), where known. A placed part's getState_Component().uuid is a short page-level id that never equals the
     * library uuid, so a placed part is known by its supplier part and by a stored part reference instead.
     */
    type DeviceId = { uuid?: string; supplier?: string };
    const sameDevice = (a: DeviceId, b: DeviceId) => a.uuid && b.uuid ? a.uuid === b.uuid
        : a.supplier && b.supplier ? a.supplier === b.supplier : undefined;
    const placedDevice = (obj: NativeComponent): DeviceId => {
        const ref = resolvedPartUuid(readPartUuidFromPrimitive(obj as Parameters<typeof readPartUuidFromPrimitive>[0]));
        let supplier: unknown;
        try { supplier = (obj as { getState_SupplierId?: () => unknown }).getState_SupplierId?.(); } catch { supplier = undefined; }
        return {
            ...(ref ? { uuid: getPartUuid(ref).toLowerCase() } : {}),
            ...(typeof supplier === 'string' && supplier.trim() ? { supplier: supplier.trim() } : {}),
        };
    };
    /** Units placed by `add` in this batch, by holder id, for the shared-designator check. */
    const addedUnits = new Map<string, { device: DeviceId; unit: string }>();
    const readSubPart = (obj: NativeComponent | undefined) => {
        try {
            const name = (obj as { getState_SubPartName?: () => unknown } | undefined)?.getState_SubPartName?.();
            return typeof name === 'string' && name ? name : undefined;
        } catch { return undefined; }
    };
    /**
     * Why `unit` of `device` may not join the holders of `designator`, or undefined when it may: every holder must be a
     * unit of the same device (an add in this batch, or a placed part whose device and sub-part read back) and none
     * may be that unit already.
     */
    const unitConflict = (designator: string, holders: Set<string>, device: DeviceId, unit: string) => {
        for (const holder of holders) {
            const added = addedUnits.get(holder);
            const placed = added ? undefined : page.byId(holder);
            const other = added ?? (placed?.kind === 'part' ? {
                device: placedDevice(placed.obj),
                unit: readSubPart(placed.obj) ?? '',
            } : undefined);
            if (!other?.unit) return `${designator} is not a known unit of a multi-unit device`;
            const same = sameDevice(other.device, device);
            if (same === undefined) return `the placed ${designator} has no supplier part or part reference to show it is the same device`;
            if (!same) return `${designator} is another device`;
            if (other.unit === unit) return `unit ${unit} is already placed`;
        }
        return undefined;
    };
    /**
     * The library entry of a device: its sub-part names (undefined when the lookup fails) and supplier part.
     * An empty list means the device has a single unit.
     */
    const deviceEntry = async (device: { libraryUuid?: string; uuid?: string }) => {
        const library = (eda as { lib_Device?: { get?(uuid: string, libraryUuid?: string): Promise<unknown> } }).lib_Device;
        if (typeof library?.get !== 'function' || !device?.uuid) return { names: undefined };
        type Item = { subPartNames?: unknown; supplierId?: unknown; property?: { supplierId?: unknown } };
        const item = await call('lib_Device.get', Promise.resolve().then(() => library.get!(device.uuid!, device.libraryUuid))).catch(() => undefined) as Item | undefined;
        const supplier = [item?.supplierId, item?.property?.supplierId].find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
        return { names: Array.isArray(item?.subPartNames) ? item.subPartNames.map(String) : undefined, supplier: supplier?.trim() };
    };
    /**
     * Sub-part name of `unit` (a name, or ".N"), checked against the device's sub-parts. When the library cannot be
     * read, a full name is taken as given; the create read-back still checks it.
     */
    const unitOf = (names: string[] | undefined, unit: string) => {
        if (names && !names.length) throw new Error(`the library lists no units for this device; drop unit ${unit}`);
        const index = /^\.(\d+)$/.exec(unit);
        if (index) {
            const name = names?.find(n => n.endsWith(unit)) ?? names?.[Number(index[1]) - 1];
            if (!name) {
                throw new Error(names ? `device has no unit ${unit} (units: ${names.join(', ')})`
                    : `the library entry of this device could not be read, so ${unit} cannot be resolved; pass the full sub-part name`);
            }
            return name;
        }
        if (names && !names.includes(unit)) throw new Error(`device has no unit ${unit} (units: ${names.join(', ')})`);
        return unit;
    };

    /** `transient`: the items are this op's own rejected creations, so they are not listed in `deleted`. */
    const deleteVerified = async (ctx: Ctx, items: Array<{ id: string; api: 'component' | 'wire' | 'text' }>, transient = false) => {
        const apis = {
            component: () => eda.sch_PrimitiveComponent,
            wire: () => eda.sch_PrimitiveWire,
            text: () => eda.sch_PrimitiveText,
        };
        const remaining = async () => {
            const present = new Map<string, Set<string>>();
            for (const api of new Set(items.map(i => i.api))) {
                present.set(api, new Set(((await call(`${api}.getAllPrimitiveId`, (apis[api]() as unknown as NativeDeleteApi).getAllPrimitiveId())) as string[] ?? []).map(String)));
            }
            // getAllPrimitiveId can keep listing a deleted id after a quick run of deletes (EasyEDA 3.2), for longer than
            // any re-read waits, while get(id) already answers nothing. A listed id counts only if get still finds it.
            const left: typeof items = [];
            for (const item of items) {
                if (!present.get(item.api)!.has(item.id)) continue;
                const api = apis[item.api]() as unknown as NativeDeleteApi;
                if (typeof api.get !== 'function') { left.push(item); continue; }
                const found = await call(`${item.api}.get`, api.get(item.id)).catch(() => true);
                if (found) left.push(item);
            }
            return left;
        };
        for (const item of items) touched.add(item.id);
        // Deleting a flag or port also deletes the zero-length wire under it.
        const wiresBefore = items.some(i => i.api === 'component') ? new Set((await page.wireLines(true)).keys()) : undefined;
        /** Wires that went with the deleted symbols. Ours now: the rollback guard must not count them as foreign edits. */
        const claimTakenWires = async () => {
            if (!wiresBefore) return [];
            const after = await page.wireLines(true);
            const gone = [...wiresBefore].filter(id => !after.has(id) && !items.some(i => i.id === id));
            for (const id of gone) touched.add(id);
            return gone;
        };
        try {
            for (const item of items) await call(`${item.api}.delete`, (apis[item.api]() as unknown as NativeDeleteApi).delete(item.id));
            let left = await remaining();
            for (let attempt = 0; left.length && attempt < 2; attempt++) {
                await delay(settleMs);
                for (const item of left) await call(`${item.api}.delete`, (apis[item.api]() as unknown as NativeDeleteApi).delete(item.id));
                left = await remaining();
            }
            if (left.length) {
                // A delete that answered true can still be listed for a while (seen once with a wire that read back
                // gone soon after). Re-read without deleting again before calling it a failure.
                const started = Date.now();
                for (const factor of [2, 4, 6]) {
                    if (!left.length) break;
                    await delay(settleMs * factor);
                    left = await remaining();
                }
                if (left.length) {
                    throw new Error(`delete did not persist for ${left.map(i => i.id).join(', ')}: still listed after 3 delete calls `
                        + `and another ${Date.now() - started} ms of re-reads. EasyEDA may still finish the delete late, so re-read the page `
                        + `(get_schematic include_geometry) before retrying`);
                }
            }
        } catch (error) {
            // Symbols deleted before the failure took their wires too; the rollback must see those as this batch's own.
            // A failed read here must not hide the delete error.
            await claimTakenWires().catch(() => undefined);
            throw error;
        }
        if (!transient) ctx.deleted.push(...items.map(i => i.id));
        const gone = await claimTakenWires();
        ctx.deleted.push(...gone);
        return gone;
    };

    /**
     * Whether this batch saw createNetFlag/createNetPort read a 90/270 create back as its partner. Only a guess for
     * the next create's first try; every create is still read back.
     */
    let symbolSwap: boolean | undefined;

    /**
     * Create a flag or port that reads back `wanted` (the get_schematic value). Flags and ports refuse modify, so a
     * replacement that reads back the 90/270 partner is deleted and created once more with the other value.
     * `make(value)` creates the symbol with that create value and returns its id.
     */
    const placeSymbol = async (ctx: Ctx, what: string, wanted: number, make: (value: number) => Promise<string>) => {
        let value = symbolSwap && isQuarter(wanted) ? rotationPartner(wanted) : wanted;
        // Only a 90/270 create can be rejected. The zero-length wire EasyEDA put under a rejected one is this op's own,
        // so it is left out of `deleted`; a wire that was already there and went with it is reported.
        const wiresAtStart = isQuarter(wanted) ? new Set((await page.wireLines(true)).keys()) : new Set<string>();
        let id = await make(value);
        const gone: string[] = [];
        for (let attempt = 0; ; attempt++) {
            const read = readRotation(await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(id)) as NativeComponent | undefined);
            if (read === undefined || read === wanted) {
                if (read !== undefined && isQuarter(wanted)) symbolSwap = value !== wanted;
                return { id, value, rotation: read ?? wanted, gone };
            }
            if (attempt || !isQuarter(wanted) || read !== rotationPartner(wanted)) {
                throw new Error(`${what} reads rotation ${read} after create with ${value}, wanted ${wanted}`);
            }
            touched.add(id);
            const taken = await deleteVerified(ctx, [{ id, api: 'component' }], true);
            const own = new Set(taken.filter(wire => !wiresAtStart.has(wire)));
            if (own.size) ctx.deleted = ctx.deleted.filter(wire => !own.has(wire));
            gone.push(...taken.filter(wire => wiresAtStart.has(wire)));
            value = rotationPartner(value);
            id = await make(value);
        }
    };

    /**
     * Flags and ports refuse modify: create the replacement first, check its read-back rotation, then delete the
     * original. Without a rotation in `pose` the replacement keeps the original's read-back rotation.
     */
    const recreateSymbol = async (ctx: Ctx, index: number, entry: Entry, kind: FlagKind | PortDirection,
        pose: { x?: number; y?: number; dx?: number; dy?: number; rotation?: number; mirror?: boolean; net?: string }) => {
        const id = ctx.alias.get(entry.id) ?? entry.id;
        touched.add(entry.id).add(id);
        const current = await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(id)) as NativeComponent | undefined;
        if (!current) throw new Error(`${entry.kind} ${id} not found`);
        const net = pose.net ?? String(current.getState_Net?.() || current.getState_OtherProperty?.()?.['Global Net Name'] || '');
        const x = clean(pose.x ?? Number(current.getState_X()) + (pose.dx ?? 0));
        const y = clean(pose.y ?? Number(current.getState_Y()) + (pose.dy ?? 0));
        const wanted = pose.rotation ?? readRotation(current) ?? 0;
        const mirror = pose.mirror ?? Boolean(current.getState_Mirror?.());
        const placed = await placeSymbol(ctx, `${entry.kind} ${kind} ${net}`, wanted, async value => {
            const created = entry.kind === 'flag'
                ? await call('createNetFlag', eda.sch_PrimitiveComponent.createNetFlag(kind as FlagKind, net, x, y, value, mirror))
                : await call('createNetPort', eda.sch_PrimitiveComponent.createNetPort(kind as PortDirection, net, x, y, value, mirror));
            const newId = (created as NativeCreated)?.getState_PrimitiveId?.();
            if (!newId) throw new Error(`could not recreate ${entry.kind} ${id} (${kind} ${net})`);
            return String(newId);
        });
        // The original goes only after its replacement is accepted.
        const gone = [...placed.gone, ...await deleteVerified(ctx, [{ id, api: 'component' }])];
        const lines = await page.wireLines(true);
        const onWire = [...lines.values()].some(line => touches(line, [x, y]));
        const oldPoint: Point = [clean(Number(current.getState_X())), clean(Number(current.getState_Y()))];
        const moved = !same([x, y], oldPoint);
        if (moved) {
            // The delete does not always take the zero-length wire under the old symbol. Left on a pin it keeps that pin
            // wired to the point, and it may still carry the old net. Never deleted here: such wires connect flags.
            const dots = [...lines].filter(([, line]) => isDot(line) && touches(line, oldPoint)).map(([wireId]) => wireId);
            if (dots.length) {
                const symbols = (await call('sch_PrimitiveComponent.getAll', eda.sch_PrimitiveComponent.getAll()) ?? []) as NativeComponent[];
                const covered = symbols.some(obj => {
                    const type = String(obj.getState_ComponentType?.() ?? '');
                    return type !== 'part' && type !== 'sheet' && same([clean(Number(obj.getState_X?.())), clean(Number(obj.getState_Y?.()))], oldPoint);
                });
                if (!covered) {
                    ctx.warnings.push(`op ${index}: zero-length wire ${dots.join(', ')} left at the old position ${fmt(oldPoint)}; it may still `
                        + `carry net ${net || '(unnamed)'}. Delete it if the pin there should not be on ${net || 'that net'}.`);
                }
            }
        }
        if (gone.length && !onWire) {
            ctx.warnings.push(`op ${index}: deleting the old ${entry.kind} took its zero-length wire with it, and no wire is under `
                + `the replacement at ${fmt([x, y])}; it is probably not connected. Check DRC; redo it with a stub if so.`);
        } else if (!onWire && moved
            && !(await page.partPins()).some(pin => same([pin.x, pin.y], [x, y]))) {
            // A symbol moved off the end of its stub keeps its net name but no longer connects to anything.
            ctx.warnings.push(`op ${index}: the ${entry.kind} ${net} now sits at ${fmt([x, y])} on no wire end or pin, so it `
                + `connects to nothing; move its wire too, or place it at the wire end.`);
        }
        ctx.alias.set(entry.id, placed.id);
        ctx.created[String(index)] = placed.id;
        (ctx.rotations ??= {})[String(index)] = placed.rotation;
    };

    const symbolKind = (entry: Entry, flagKind?: string, portDirection?: string): FlagKind | PortDirection => {
        // getState_Name reads back the net for flags and ports EasyEDA creates; the library symbol keeps its own
        // name ("Netport-BI", ...) in getState_Component / getState_Symbol, so look there first.
        const obj = entry.obj as NativeComponent & { getState_Component?: () => { name?: string } | undefined; getState_Symbol?: () => { name?: string } | undefined };
        const libName = (read: (() => { name?: string } | undefined) | undefined) => {
            try { return String(read?.call(obj)?.name ?? ''); } catch { return ''; }
        };
        const name = libName(obj.getState_Component) || libName(obj.getState_Symbol) || String(entry.obj.getState_Name?.() ?? '');
        const net = String(entry.obj.getState_Net?.() || entry.obj.getState_OtherProperty?.()?.['Global Net Name'] || '');
        if (!net) throw new Error(`${entry.kind} ${entry.id} has no net name to recreate it with`);
        if (entry.kind === 'flag') {
            const kind = flagKind ? FLAG_KIND[flagKind] : inferFlagKind(name, net);
            if (!kind) throw new Error(`cannot tell the kind of flag ${entry.id} (${name || net}); pass flag_kind`);
            return kind;
        }
        const direction = (portDirection as PortDirection | undefined) ?? inferPortDirection(name);
        if (!direction) throw new Error(`cannot tell the direction of port ${entry.id} (${name || net}); pass port_direction`);
        return direction;
    };

    // ---- compile ops ----
    const steps: Step[] = [];
    for (const [index, op] of ops.entries()) {
        signal?.throwIfAborted();
        const opName = String((op as { op?: unknown })?.op);
        try {
            steps.push(await compile(index, op));
        } catch (error) {
            errors.push(`op ${index} (${opName}): ${message(error)}`);
        }
    }

    async function compile(index: number, op: EditSchematicOp): Promise<Step> {
        const step = (describe: string, run: Step['run']): Step => ({ index, op: op.op, describe, run });
        switch (op.op) {
            case 'move':
            case 'move_by': {
                const entry = resolveSingle(op.target, op.op, ['part', 'flag', 'port']);
                const x0 = Number(entry.obj.getState_X()), y0 = Number(entry.obj.getState_Y());
                const delta: Point = op.op === 'move' ? [op.x - x0, op.y - y0] : [op.dx, op.dy];
                const prev = shifted.get(entry.id);
                shifted.set(entry.id, prev === 'unknown' ? 'unknown' : [delta[0] + (prev?.[0] ?? 0), delta[1] + (prev?.[1] ?? 0)]);
                const extra = op as { flag_kind?: string; port_direction?: string };
                const kind = entry.kind === 'part' ? undefined : symbolKind(entry, extra.flag_kind, extra.port_direction);
                const label = entry.designator || entry.id;
                // An absolute move names its target point, so the plan does not read like an offset.
                const where = op.op === 'move' ? `to ${fmt(pt([op.x, op.y]))}, a shift of ${fmt(pt(delta))}` : `by ${fmt(pt(delta))}`;
                return step(`${op.op} ${label} ${where}${kind ? ` (recreate ${kind})` : ''}`, async ctx => {
                    if (kind) {
                        await recreateSymbol(ctx, index, entry, kind, op.op === 'move' ? { x: op.x, y: op.y } : { dx: op.dx, dy: op.dy });
                        return;
                    }
                    const current = await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(entry.id)) as NativeComponent | undefined;
                    const [cx, cy] = [Number(current?.getState_X?.() ?? x0), Number(current?.getState_Y?.() ?? y0)];
                    const target: Point = op.op === 'move' ? pt([op.x, op.y]) : pt([cx + op.dx, cy + op.dy]);
                    const before = (await page.pinsOf(entry.id, true)).map(p => readPin(entry.id, p));
                    const wired = await wireEndsAt(before);
                    await modifyVerified(entry.id, { x: target[0], y: target[1] }, `moving ${label}`);
                    if (wired) ctx.warnings.push(`op ${index}: ${label} moved; ${wired} wire end(s) stay at the old pin positions`);
                });
            }
            case 'rotate': {
                const entry = resolveSingle(op.target, op.op, ['part', 'flag', 'port']);
                shifted.set(entry.id, 'unknown');
                const extra = op as { flag_kind?: string; port_direction?: string };
                const kind = entry.kind === 'part' ? undefined : symbolKind(entry, extra.flag_kind, extra.port_direction);
                const label = entry.designator || entry.id;
                return step(`rotate ${label} to ${op.rotation}${op.mirror !== undefined ? ` mirror=${op.mirror}` : ''}`, async ctx => {
                    if (kind) {
                        await recreateSymbol(ctx, index, entry, kind, { rotation: op.rotation, mirror: op.mirror });
                        return;
                    }
                    const before = (await page.pinsOf(entry.id, true)).map(p => readPin(entry.id, p));
                    const turned = await applyRotation(entry.id, op.rotation, label, { mirror: op.mirror });
                    ctx.warnings.push(...turned.warnings.map(w => `op ${index}: ${w}`));
                    (ctx.rotations ??= {})[String(index)] = turned.rotation;
                    if (!turned.writes) return;
                    const after = (await page.pinsOf(entry.id, true)).map(p => readPin(entry.id, p));
                    const moved = after.some(a => {
                        const b = before.find(p => p.number === a.number);
                        return !b || !same([a.x, a.y], [b.x, b.y]);
                    });
                    if (!moved && before.length > 1) {
                        ctx.warnings.push(`op ${index}: ${label} pins did not move; modify(rotation) may have been a no-op`);
                    } else if ((await wireEndsAt(before)) > 0) {
                        ctx.warnings.push(`op ${index}: ${label} rotated; wires attached to its pins do not follow`);
                    }
                });
            }
            case 'set_net': {
                const wire = page.byId(op.target) ? undefined : await wireId(index, op.target);
                if (wire) {
                    live(wire, `wire ${op.target}`);
                    return step(`set_net wire ${wire} to ${op.net} (net label)`, async () => {
                        await nameWire(wire, op.net);
                    });
                }
                const entry = resolveSingle(op.target, op.op, ['flag', 'port']);
                const kind = symbolKind(entry, op.flag_kind, op.port_direction);
                const was = String(entry.obj.getState_Net?.() || entry.obj.getState_OtherProperty?.()?.['Global Net Name'] || '');
                // Same net: nothing to do, unless flag_kind / port_direction asks for another kind of symbol.
                const inferred = (() => { try { return symbolKind(entry); } catch { return undefined; } })();
                const hinted = op.flag_kind !== undefined || op.port_direction !== undefined;
                if (was === op.net && (!hinted || kind === inferred)) {
                    planWarnings.push(`op ${index}: ${entry.kind} ${entry.id} is already on ${op.net}; nothing to do`);
                    return step(`set_net ${entry.kind} ${entry.id} already ${op.net}`, async () => undefined);
                }
                // The replacement takes the old symbol's place and read-back rotation; only the net changes.
                return step(`set_net ${entry.kind} ${entry.id} ${was} to ${op.net} (recreate ${kind})`, async ctx => {
                    await recreateSymbol(ctx, index, entry, kind, { net: op.net });
                });
            }
            case 'delete': {
                const items: Array<{ id: string; api: 'component' | 'wire' | 'text'; label: string }> = [];
                for (const target of op.targets) {
                    if (typeof target === 'object') {
                        const texts = [...(await page.textContents())].filter(([, content]) => content === target.text);
                        if (!texts.length) throw new Error(`no text "${target.text}" on this page`);
                        for (const [id] of texts) items.push({ id, api: 'text', label: `text "${target.text}"` });
                        continue;
                    }
                    const named = page.partsNamed(target);
                    if (named.length) {
                        for (const unit of named) items.push({ id: unit.id, api: 'component', label: target });
                        continue;
                    }
                    const entry = page.byId(target);
                    if (entry) {
                        if (entry.kind === 'sheet') throw new Error('the drawing sheet cannot be deleted');
                        items.push({ id: entry.id, api: 'component', label: entry.designator || `${entry.kind} ${entry.id}` });
                        continue;
                    }
                    const wire = await wireId(index, target);
                    if (wire) items.push({ id: wire, api: 'wire', label: `wire ${wire}` });
                    else if ((await page.textContents()).has(target)) items.push({ id: target, api: 'text', label: `text ${target}` });
                    else throw new Error(`target ${target} not found`);
                }
                for (const item of items) live(item.id, item.label);
                const unique = [...new Map(items.map(i => [i.id, i])).values()];
                for (const item of unique) {
                    deletedIds.add(item.id);
                    for (const holders of designators.values()) holders.delete(item.id);
                }
                return step(`delete ${unique.map(i => i.label).join(', ')}`, async ctx => {
                    await deleteVerified(ctx, unique.map(i => ({ id: ctx.alias.get(i.id) ?? i.id, api: i.api })));
                });
            }
            case 'wire': {
                const ends: Array<PinHit | Point> = [];
                for (const end of [op.from, op.to]) {
                    if (typeof end === 'string') {
                        const hit = await resolvePin(end);
                        if (isNc(hit)) throw new Error(`pin ${end} has a no-connect marker; clear it first with no_connect value:false`);
                        ends.push(hit);
                    } else {
                        ends.push(pt(end as Point));
                    }
                }
                const via = (op.via ?? []).map(p => pt(p as Point));
                const show = (e: PinHit | Point, ref: unknown) => Array.isArray(e) ? fmt(e) : `${String(ref)}${plannedPoint(e)}`;
                const prefer = op.prefer ?? 'h-first';
                return step(`wire ${show(ends[0], op.from)} -> ${show(ends[1], op.to)}${via.length ? ` via ${via.map(fmt).join(' ')}` : ''}`, async ctx => {
                    const at = async (e: PinHit | Point): Promise<Point> => {
                        if (Array.isArray(e)) return e;
                        const now = await pinNow(ctx, e);
                        return [now.x, now.y];
                    };
                    const a = await at(ends[0]);
                    const b = await at(ends[1]);
                    let path = orthogonalPath([a, ...via, b], prefer);
                    if (path.length < 2) throw new Error('wire has zero length');
                    // A corner or segment over another pin connects it: the L-route once shorted a resistor
                    // across itself. Try the other corner order, else refuse.
                    const pins = await page.partPins();
                    const hits = pinsOnPath(path, pins);
                    if (hits.length) {
                        const other = prefer === 'h-first' ? 'v-first' : 'h-first';
                        const alt = orthogonalPath([a, ...via, b], other);
                        const names = (list: typeof pins) => list.map(p => `${p.label}${fmt([p.x, p.y])}`).join(', ');
                        if (alt.length >= 2 && !pinsOnPath(alt, pins).length) {
                            ctx.warnings.push(`op ${index}: routed ${other}: the ${prefer} path ran over ${names(hits)}`);
                            path = alt;
                        } else {
                            throw new Error(`wire would run over pin ${names(hits)} and short it; add via points to route around`);
                        }
                    }
                    ctx.created[String(index)] = await createWire(path, text => ctx.warnings.push(`op ${index}: ${text}`));
                });
            }
            case 'flag':
            case 'port': {
                const hit = op.pin ? await resolvePin(op.pin) : undefined;
                if (hit && isNc(hit)) throw new Error(`pin ${op.pin} has a no-connect marker; clear it first with no_connect value:false`);
                const rotation = op.rotation ?? 0;
                const flagKind = op.op === 'flag' ? FLAG_KIND[op.kind] : undefined;
                const direction = op.op === 'port' ? op.direction ?? 'BI' : undefined;
                /** Default stub: the way the symbol points, which follows the create value actually used. */
                const dirFor = (value: number): Point | undefined => op.stub === undefined ? undefined
                    : op.stub_dir ? DIRS[op.stub_dir]
                        : rotateCw(flagKind === 'Power' ? [0, 1] : [0, -1], value);
                const where = hit ? `${op.pin}${plannedPoint(hit)}` : fmt(pt(op.at as Point));
                const what = op.op === 'flag' ? `${flagKind} flag` : `${direction} port`;
                return step(`${what} ${op.net} at ${where} rot ${rotation}${op.stub ? ` stub ${op.stub}` : ''}`, async ctx => {
                    let at: Point = pt(op.at as Point ?? [0, 0]);
                    if (hit) {
                        const now = await pinNow(ctx, hit);
                        at = [now.x, now.y];
                    }
                    const endFor = (value: number): Point => {
                        const dir = dirFor(value);
                        return dir && op.stub ? pt([at[0] + dir[0] * op.stub, at[1] + dir[1] * op.stub]) : at;
                    };
                    const make = (end: Point) => async (value: number) => {
                        const created = op.op === 'flag'
                            ? await call('createNetFlag', eda.sch_PrimitiveComponent.createNetFlag(flagKind!, op.net, end[0], end[1], value, false))
                            : await call('createNetPort', eda.sch_PrimitiveComponent.createNetPort(direction!, op.net, end[0], end[1], value, op.mirror ?? false));
                        const createdId = (created as NativeCreated)?.getState_PrimitiveId?.();
                        if (!createdId) throw new Error(`${what} ${op.net} was not created`);
                        return String(createdId);
                    };
                    const drawStub = (end: Point) => createWire([at, end], text => ctx.warnings.push(`op ${index}: stub ${text}`));
                    let wireIds: string[] = [];
                    let placed: Awaited<ReturnType<typeof placeSymbol>>;
                    if (op.stub && !op.stub_dir && isQuarter(rotation)) {
                        // The stub's direction depends on the create value, known only after the read-back:
                        // place the symbol first, then draw the stub from the pin to it.
                        placed = await placeSymbol(ctx, `${what} ${op.net}`, rotation, value => make(endFor(value))(value));
                        const end = endFor(placed.value);
                        wireIds = await drawStub(end);
                        at = end;
                    } else {
                        const end = endFor(rotation);
                        if (op.stub) wireIds = await drawStub(end);
                        at = end;
                        placed = await placeSymbol(ctx, `${what} ${op.net}`, rotation, make(end));
                    }
                    const id = placed.id;
                    (ctx.rotations ??= {})[String(index)] = placed.rotation;
                    // A symbol on a pin connects only through a wire at that point: the stub, or the zero-length
                    // wire EasyEDA adds under it. Never delete that one.
                    if (hit) {
                        const wired = async () => [...(await page.wireLines(true)).values()].some(line => touches(line, at));
                        if (!await wired() && (await delay(settleMs), !await wired())) {
                            ctx.warnings.push(`op ${index}: no wire under the ${what} ${op.net} at ${fmt(at)}; EasyEDA does not connect `
                                + 'a symbol that only touches a pin. Check DRC; if it is floating, redo it with a stub.');
                        }
                    }
                    ctx.created[String(index)] = wireIds.length ? [String(id), ...wireIds] : String(id);
                });
            }
            case 'label': {
                const hit = await resolvePin(op.pin);
                if (isNc(hit)) throw new Error(`pin ${op.pin} has a no-connect marker; clear it first with no_connect value:false`);
                const stub = op.stub ?? labelStubLength(op.net, op.stub_dir);
                const dir = DIRS[op.stub_dir];
                return step(`label ${op.net} on ${op.pin}${plannedPoint(hit)} stub ${stub} ${op.stub_dir}`, async ctx => {
                    const now = await pinNow(ctx, hit);
                    const a: Point = [now.x, now.y];
                    const ids = await createWire([a, pt([a[0] + dir[0] * stub, a[1] + dir[1] * stub])],
                        text => ctx.warnings.push(`op ${index}: stub ${text}; the label names that whole wire`));
                    await nameWire(ids[0], op.net);
                    ctx.created[String(index)] = ids;
                });
            }
            case 'add': {
                const source = op.lcsc ?? `${op.device!.library_uuid}/${op.device!.uuid}`;
                const device = op.device ? { libraryUuid: await libraryUuidOf(op.device.library_uuid), uuid: op.device.uuid } : await lcscDevice(op.lcsc!);
                const entry = op.unit === undefined ? undefined : await deviceEntry(device as { libraryUuid?: string; uuid?: string });
                const unit = op.unit === undefined ? undefined : unitOf(entry!.names, op.unit);
                const rawUuid = String((device as { uuid?: unknown })?.uuid ?? '').toLowerCase();
                const listedSupplier = (device as { supplierId?: unknown })?.supplierId;
                const deviceId: DeviceId = {
                    ...(/^[0-9a-f]{32}$/.test(rawUuid) ? { uuid: rawUuid } : {}),
                    supplier: op.lcsc ?? (typeof listedSupplier === 'string' && listedSupplier ? listedSupplier : entry?.supplier),
                };
                const holders = designators.get(op.designator);
                if (holders?.size) {
                    const conflict = unit === undefined ? undefined : unitConflict(op.designator, holders, deviceId, unit);
                    if (unit === undefined || conflict) {
                        throw new Error(`designator ${op.designator} is already used${conflict ? ` (${conflict})` : ''}`);
                    }
                    holders.add(`add:${index}`);
                } else designators.set(op.designator, new Set([`add:${index}`]));
                if (unit !== undefined) addedUnits.set(`add:${index}`, { device: deviceId, unit });
                const rotation = op.rotation ?? 0;
                return step(`add ${op.designator}${unit ? ` unit ${unit}` : ''} ${source} at ${fmt(pt([op.x, op.y]))} rot ${rotation}${op.mirror ? ' mirrored' : ''}${op.dnp ? ' DNP' : ''}`, async ctx => {
                    const created = await call('sch_PrimitiveComponent.create', eda.sch_PrimitiveComponent.create(
                        device as never, op.x, op.y, unit, rotation, op.mirror ?? false, !op.dnp, true));
                    const id = (created as NativeCreated)?.getState_PrimitiveId?.();
                    if (!id) throw new Error(`${op.designator} (${source}) was not placed`);
                    ctx.created[String(index)] = String(id);
                    if (unit !== undefined) {
                        // Required: a device that ignores the sub-part name places its only unit, which reads no name.
                        // The object create returns can lag, so read the part again before giving up.
                        let placedUnit = readSubPart(created as NativeComponent);
                        for (let attempt = 0; placedUnit !== unit && attempt < 2; attempt++) {
                            if (attempt) await delay(settleMs);
                            placedUnit = readSubPart(await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(String(id))) as NativeComponent | undefined);
                        }
                        if (placedUnit !== unit) {
                            throw new Error(`${op.designator}: create placed ${placedUnit ? `unit ${placedUnit}` : 'a part that reads no unit'}, wanted ${unit}`);
                        }
                    }
                    await modifyVerified(String(id), { designator: op.designator }, `designator of new part ${op.designator}`);
                    const turned = await applyRotation(String(id), rotation, `new part ${op.designator}`, { written: true, origin: [op.x, op.y] });
                    ctx.warnings.push(...turned.warnings.map(w => `op ${index}: ${w}`));
                    (ctx.rotations ??= {})[String(index)] = turned.rotation;
                    const pins = (await page.pinsOf(String(id), true)).map(p => readPin(String(id), p));
                    // Fresh parts can carry stray no-connect markers, which make later wires fail with "create failed!".
                    for (const pin of pins.filter(p => p.nc)) {
                        const editable = typeof pin.obj.toAsync === 'function' ? pin.obj.toAsync() : pin.obj;
                        if (typeof editable.setState_NoConnected !== 'function') continue;
                        editable.setState_NoConnected(false);
                        await call('pin.done', typeof editable.done === 'function' ? editable.done() : undefined);
                    }
                    (ctx.placed ??= {})[String(index)] = {
                        id: String(id), designator: op.designator, ...(unit !== undefined ? { unit } : {}), rotation: turned.rotation,
                        pins: pins.map(({ number, name, x, y }) => ({ number, name, x, y })),
                    };
                });
            }
            case 'no_connect': {
                const value = op.value ?? true;
                const hits: Array<{ ref: string; hit: PinHit }> = [];
                const refs = op.pins ?? [op.pin!];
                for (const ref of refs) {
                    const hit = await resolvePin(ref);
                    if (typeof hit.obj.setState_NoConnected !== 'function') {
                        throw new Error('this EasyEDA build has no pin setState_NoConnected; no-connect is unsupported');
                    }
                    ncState.set(pinKey(hit), value);
                    hits.push({ ref, hit });
                }
                return step(`no_connect=${value} ${refs.join(' ')}`, async ctx => {
                    for (const { ref, hit } of hits) {
                        touched.add(hit.unitId);
                        const pin = (await pinNow(ctx, hit)).obj;
                        const editable = typeof pin.toAsync === 'function' ? pin.toAsync() : pin;
                        if (typeof editable.setState_NoConnected !== 'function') throw new Error(`pin ${ref} has no setState_NoConnected`);
                        editable.setState_NoConnected(value);
                        await call('pin.done', typeof editable.done === 'function' ? editable.done() : undefined);
                        const check = await pinNow(ctx, hit);
                        if (check.nc !== undefined && check.nc !== value) throw new Error(`no-connect on ${ref} did not persist`);
                    }
                });
            }
            case 'set_prop': {
                const named = page.partsNamed(op.target);
                const units = named.length ? named : [resolveSingle(op.target, op.op, ['part'])];
                for (const unit of units) live(unit.id, `part ${op.target}`);
                const base = units[0].base;
                if (op.designator !== undefined) {
                    const holders = designators.get(op.designator);
                    const own = new Set(units.map(u => u.id));
                    if (holders && [...holders].some(id => !own.has(id))) throw new Error(`designator ${op.designator} is already used`);
                    for (const id of own) designators.get(base)?.delete(id);
                    if (!designators.has(op.designator)) designators.set(op.designator, new Set());
                    units.forEach(u => designators.get(op.designator!)!.add(u.id));
                }
                const changes = [
                    op.designator !== undefined && `designator=${op.designator}`,
                    op.value !== undefined && `value=${op.value}`,
                    op.dnp !== undefined && `dnp=${op.dnp}`,
                    op.add_into_pcb !== undefined && `add_into_pcb=${op.add_into_pcb}`,
                    op.props && `props ${Object.keys(op.props).join(',')}`,
                ].filter(Boolean).join(' ');
                return step(`set_prop ${op.target}${units.length > 1 ? ` (${units.length} units)` : ''}: ${changes}`, async ctx => {
                    for (const unit of units) {
                        const current = await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(unit.id)) as NativeComponent | undefined;
                        if (!current) throw new Error(`part ${unit.id} not found`);
                        const property: ModifyProperty = {};
                        let other: Record<string, string | number | boolean> | undefined;
                        for (const [key, value] of Object.entries(op.props ?? {})) {
                            const state = STATE_PROPS[key.trim().toLowerCase()];
                            if (state) property[state] = String(value);
                            else (other ??= {})[key] = value;
                        }
                        if (op.designator !== undefined) property.designator = op.designator;
                        if (op.value !== undefined) {
                            const name = String(current.getState_Name?.() ?? '');
                            if (/\{\s*Value\s*\}/i.test(name) || name.includes('Value')) {
                                other = { ...(other ?? {}), Value: op.value };
                            } else {
                                if (name.startsWith('=')) ctx.warnings.push(`op ${index}: ${unit.designator} name template "${name}" replaced by "${op.value}"`);
                                property.name = op.value;
                            }
                        }
                        if (op.dnp !== undefined) property.addIntoBom = !op.dnp;
                        if (op.add_into_pcb !== undefined) property.addIntoPcb = op.add_into_pcb;
                        if (other) property.otherProperty = { ...(current.getState_OtherProperty?.() ?? {}), ...other };
                        await modifyVerified(unit.id, property, `properties of ${unit.designator || unit.id}`, Object.keys(other ?? {}));
                    }
                });
            }
            case 'page_size': {
                const sheets = page.components.filter(c => c.kind === 'sheet');
                if (sheets.length !== 1) throw new Error(sheets.length ? 'more than one drawing sheet on this page' : 'no drawing sheet on this page');
                const standard = DRAWING_SHEETS.find(s => s.name === op.size);
                const width = op.width ?? standard?.width;
                const height = op.height ?? standard?.height;
                if (!width || !height) throw new Error(`size ${op.size} needs width and height`);
                const sheet = sheets[0];
                return step(`page_size ${op.size} ${width}x${height}`, async ctx => {
                    const obj = sheet.obj;
                    touched.add(sheet.id);
                    const editable = typeof obj.toAsync === 'function' ? obj.toAsync() : obj;
                    if (typeof editable.setState_OtherProperty !== 'function') throw new Error('sheet has no setState_OtherProperty');
                    editable.setState_OtherProperty({
                        ...(obj.getState_OtherProperty?.() ?? {}), 'Page Size': op.size, Width: String(width), Height: String(height),
                    });
                    await call('sheet.done', typeof editable.done === 'function' ? editable.done() : undefined);
                    // Read the sheet back, not the page info: titleBlockData lags the resize.
                    let size = '';
                    for (let attempt = 0; attempt < 3; attempt++) {
                        if (attempt) await delay(settleMs);
                        const now = await call('sch_PrimitiveComponent.get', eda.sch_PrimitiveComponent.get(sheet.id)) as NativeComponent | undefined;
                        const other = now?.getState_OtherProperty?.();
                        if (!other) return;
                        if (Number(other.Width) === width && Number(other.Height) === height) return;
                        size = `${other.Width}x${other.Height}`;
                    }
                    ctx.warnings.push(`op ${index}: sheet reports ${size} after resize; check the frame`);
                });
            }
            default:
                throw new Error(`unsupported op "${(op as { op?: unknown }).op}"`);
        }
    }

    if (errors.length) {
        const shown = errors.slice(0, 20);
        throw new Error(`edit_schematic validation failed, nothing applied:\n${shown.join('\n')}${errors.length > shown.length ? `\n... ${errors.length - shown.length} more` : ''}`);
    }

    if (dryRun) {
        return { applied: 0, created: {}, deleted: [], warnings: planWarnings, plan: steps.map(s => `${s.index}: ${s.describe}`), dry_run: true };
    }

    signal?.throwIfAborted();
    const checkpointId = await deps.checkpointer.save(false, 'Before edit_schematic');
    signal?.throwIfAborted();
    if (!checkpointId) throw new Error('Failed to create the edit_schematic checkpoint; nothing applied.');

    const ctx: Ctx = { alias: new Map(), created: {}, deleted: [], warnings: [...planWarnings] };
    let current: Step | undefined;
    try {
        for (const step of steps) {
            current = step;
            signal?.throwIfAborted();
            await deps.guard?.();
            signal?.throwIfAborted();
            await step.run(ctx);
            signal?.throwIfAborted();
        }
    } catch (error) {
        // A cancelled command keeps its partial state; the checkpoint id is in list_checkpoints.
        if (signal?.aborted) throw error;
        const where = current ? `op ${current.index} (${current.op}: ${current.describe})` : 'edit';
        if (deps.checkpointer.rollback) {
            // Guarded: new records and the records this batch touched are its own; anything else changed means refuse.
            const outcome = await deps.checkpointer.rollback(checkpointId, { ownsNewRecords: true, ids: touched })
                .catch(rollbackError => ({ rollback: 'failed' as const, checkpointId, reason: message(rollbackError) }));
            if (outcome.rollback === 'refused') throw new RollbackRefusedError(`${where} failed: ${message(error)}`, outcome);
            throw new Error(`${where} failed: ${message(error)}; ${outcome.rollback === 'restored'
                ? `all edits rolled back to checkpoint ${checkpointId}${formatRollbackReadBack(outcome)}`
                : `ROLLBACK FAILED (${outcome.reason}), restore checkpoint ${checkpointId} manually`}`);
        }
        const restored = await deps.checkpointer.restore(checkpointId, true).catch(() => false);
        throw new Error(`${where} failed: ${message(error)}; ${restored
            ? `all edits rolled back to checkpoint ${checkpointId}`
            : `ROLLBACK FAILED, restore checkpoint ${checkpointId} manually`}`);
    }

    return {
        applied: steps.length, created: ctx.created, deleted: ctx.deleted, warnings: ctx.warnings,
        ...(ctx.placed ? { placed: ctx.placed } : {}), ...(ctx.rotations ? { rotations: ctx.rotations } : {}), checkpointId,
    };
}
