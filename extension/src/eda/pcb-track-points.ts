/**
 * Track vertex clean-up shared by the PCB writers. No editor dependencies, so tests load it directly.
 */

type TrackPoint = { x: number; y: number };

/** EasyEDA stores PCB coordinates rounded to 4 decimals of a mil. */
const PCB_COORDINATE_SCALE = 10_000;
/**
 * Shortest track segment that is drawn. pcb_PrimitiveLine.create throws on a
 * segment that is zero-length after EasyEDA's rounding, so router artefacts
 * shorter than this are merged into their neighbours instead.
 */
export const MIN_SEGMENT_MIL = 0.05;

export function roundPcbMil(value: number) {
    return Math.round(value * PCB_COORDINATE_SCALE) / PCB_COORDINATE_SCALE;
}

/**
 * Round track vertices (mil) as EasyEDA stores them and merge vertices closer
 * than MIN_SEGMENT_MIL. Both ends stay exact so the track still lands on its
 * pads. `dropped` counts input segments that are not drawn.
 */
export function normalizeTrackPoints(points: readonly TrackPoint[]): { points: TrackPoint[]; dropped: number } {
    const segments = Math.max(0, points.length - 1);
    const rounded = points
        .filter(point => Number.isFinite(point.x) && Number.isFinite(point.y))
        .map(point => ({ x: roundPcbMil(point.x), y: roundPcbMil(point.y) }));
    const tooClose = (a: TrackPoint, b: TrackPoint) => Math.hypot(a.x - b.x, a.y - b.y) < MIN_SEGMENT_MIL;
    const kept: TrackPoint[] = [];
    for (const [index, point] of rounded.entries()) {
        if (!kept.length || !tooClose(kept[kept.length - 1], point)) {
            kept.push(point);
            continue;
        }
        if (index === rounded.length - 1 && kept.length > 1) {
            // Keep the exact end point; drop the near-duplicate vertex before it.
            kept[kept.length - 1] = point;
            while (kept.length > 1 && tooClose(kept[kept.length - 2], kept[kept.length - 1])) kept.splice(kept.length - 2, 1);
        }
    }
    if (kept.length < 2) return { points: [], dropped: segments };
    return { points: kept, dropped: segments - (kept.length - 1) };
}
