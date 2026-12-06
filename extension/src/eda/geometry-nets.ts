/**
 * Pin nets of one schematic page from its geometry, for when the project netlist export fails.
 *
 * Wires join when they share a vertex or a vertex of one lies on a segment of the other (a T junction). A pin or a
 * net symbol (flag, port) belongs to a wire when it sits on one of the wire's vertices: EasyEDA does not connect a pin
 * that lies inside a segment, and it splits a wire at a drawn T, so a real junction has a vertex. A zero-length wire is one
 * vertex, so the dot EasyEDA leaves under a flag joins the flag and the pin it sits on. Nothing joins without a
 * wire: a flag drawn onto a pin with no wire under it, or two touching pins, stay apart. Wires with the same name
 * (flag, port, or wire net label) are one net, as on a real page; other-page joins are by name only.
 */

/** Same tolerance as the groups wire graph. */
const EPSILON = 1e-4;

type Point = [number, number];

export interface GeometryNetInput {
    /** Pins of parts, as "R1.2" at a point. */
    pins: { ref: string; x: number; y: number }[];
    /** Wire polylines as point lists; `net` is a wire net label when the wire has one. */
    wires: { points: Point[]; net?: string }[];
    /** Named connection points of flags and ports (their origin and their pins). */
    symbols: { net: string; x: number; y: number }[];
}

export interface GeometryNets {
    /** Pin ref -> net; a pin on no wire is absent. */
    pins: Map<string, string>;
    warnings: string[];
}

const key = ([x, y]: Point) => `${Math.round(x / EPSILON)},${Math.round(y / EPSILON)}`;

function onSegment([px, py]: Point, [ax, ay]: Point, [bx, by]: Point) {
    const dx = bx - ax, dy = by - ay;
    return px >= Math.min(ax, bx) - EPSILON && px <= Math.max(ax, bx) + EPSILON
        && py >= Math.min(ay, by) - EPSILON && py <= Math.max(ay, by) + EPSILON
        && Math.abs((px - ax) * dy - (py - ay) * dx) <= EPSILON * Math.hypot(dx, dy);
}

/** Nets by wire island. Unnamed islands are `${prefix}1`, `${prefix}2`, ... in wire order. */
export function geometryPinNets(input: GeometryNetInput, prefix = '$geo'): GeometryNets {
    const wires = input.wires.filter(wire => wire.points.length > 0);
    const parent = wires.map((_, i) => i);
    const find = (i: number): number => parent[i] === i ? i : (parent[i] = find(parent[i]));
    const join = (a: number, b: number) => { parent[find(a)] = find(b); };

    const atVertex = new Map<string, number>();
    wires.forEach((wire, i) => {
        for (const point of wire.points) {
            const k = key(point);
            const other = atVertex.get(k);
            if (other === undefined) atVertex.set(k, i);
            else join(i, other);
        }
    });
    wires.forEach((wire, i) => wire.points.forEach(point => wires.forEach((other, j) => {
        if (j === i || find(i) === find(j)) return;
        for (let s = 1; s < other.points.length; s++) {
            if (onSegment(point, other.points[s - 1], other.points[s])) { join(i, j); return; }
        }
    })));

    const names = new Map<number, Set<string>>();
    const name = (island: number, net: string | undefined) => {
        const trimmed = net?.trim();
        if (!trimmed) return;
        const set = names.get(island) ?? new Set<string>();
        set.add(trimmed);
        names.set(island, set);
    };
    wires.forEach((wire, i) => name(find(i), wire.net));
    for (const symbol of input.symbols) {
        const wire = atVertex.get(key([symbol.x, symbol.y]));
        if (wire !== undefined) name(find(wire), symbol.net);
    }

    const warnings: string[] = [];
    const netOf = new Map<number, string>();
    let unnamed = 0;
    wires.forEach((_, i) => {
        const island = find(i);
        if (netOf.has(island)) return;
        const found = [...names.get(island) ?? []].sort();
        if (found.length > 1) warnings.push(`wires joined by geometry carry the names ${found.join(', ')}; ${found[0]} is used`);
        netOf.set(island, found[0] ?? `${prefix}${++unnamed}`);
    });

    const pins = new Map<string, string>();
    for (const pin of input.pins) {
        const wire = atVertex.get(key([pin.x, pin.y]));
        if (wire !== undefined) pins.set(pin.ref, netOf.get(find(wire))!);
    }
    return { pins, warnings };
}
