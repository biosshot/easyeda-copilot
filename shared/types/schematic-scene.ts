/**
 * SchematicScene v1: geometry of one schematic page, returned by `get_schematic`
 * with `include_geometry: true` and consumed by the schematic lint.
 *
 * Units: EasyEDA schematic API units (10 mil), Y up, exactly as the
 * `sch_Primitive*` getters return them. Coordinates are rounded to 0.01.
 * Rect: `{ x0, y0, x1, y1 }` with `x0 <= x1` and `y0 <= y1`.
 *
 * This is a fixed contract shared with the lint (see SCENE_SCHEMA.md). Do not
 * change it; new fields must be optional.
 */
export interface SceneRect { x0: number; y0: number; x1: number; y1: number }

export interface ScenePin {
  number: string;            // pin number as in the symbol
  name: string;              // pin name ('' if none)
  x: number; y: number;      // absolute pin connection point
  net?: string;              // resolved net name when known
  noConnect?: boolean;       // native no-connect flag set
  side?: 'left' | 'right' | 'top' | 'bottom'; // direction the pin leaves the body, if known
}

export interface ScenePart {
  id: string;                // primitive id
  designator: string;        // e.g. "U4" or "U4.2" for a multi-part section
  value?: string;
  deviceName?: string;
  x: number; y: number;      // component origin
  rotation: number;          // degrees, as stored
  mirror: boolean;
  bbox: SceneRect;           // symbol body + pins (not texts)
  pins: ScenePin[];
}

export interface SceneWire {
  id: string;
  net?: string;
  points: [number, number][]; // polyline; one wire primitive may hold several polylines -> emit one SceneWire per polyline, same id + suffix "#k"
}

export interface SceneNetSymbol {
  id: string;
  kind: 'power' | 'ground' | 'netport' | 'netlabel' | 'offpage' | 'other';
  net: string;
  x: number; y: number;
  rotation: number;
  bbox?: SceneRect;
}

export interface SceneText {
  id: string;
  ownerId?: string;          // part id for designator/value/attribute texts
  kind: 'designator' | 'value' | 'attribute' | 'free' | 'other';
  text: string;
  bbox: SceneRect;           // best estimate; set approx=true when estimated from font size x length
  approx?: boolean;
}

export interface SchematicScene {
  version: 1;
  documentUuid?: string;
  region?: SceneRect;        // present when the scene was clipped to a region
  sheet?: { bbox: SceneRect; titleBlock?: SceneRect; size?: string };
  parts: ScenePart[];
  wires: SceneWire[];
  netSymbols: SceneNetSymbol[];
  texts: SceneText[];
  junctions?: { x: number; y: number }[];
  warnings?: string[];       // anything that could not be read
}
