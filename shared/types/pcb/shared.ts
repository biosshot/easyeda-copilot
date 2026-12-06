import * as z from "zod";

export const PcbLayerNameSchema = () => z.enum([
    "TOP",
    "TOP_SILKSCREEN",
    "TOP_SOLDER_MASK",
    "TOP_PASTE_MASK",
    "TOP_ASSEMBLY",
    "TOP_STIFFENER",
    "BOTTOM",
    "BOTTOM_SILKSCREEN",
    "BOTTOM_SOLDER_MASK",
    "BOTTOM_PASTE_MASK",
    "BOTTOM_ASSEMBLY",
    "BOTTOM_STIFFENER",
    "BOARD_OUTLINE",
    "MULTI",
    "DOCUMENT",
    "MECHANICAL",
    "RATLINE",
    "INNER_1",
    "INNER_2",
    "INNER_3",
    "INNER_4",
    "INNER_5",
    "INNER_6",
    "INNER_7",
    "INNER_8",
    "INNER_9",
    "INNER_10",
    "INNER_11",
    "INNER_12",
    "INNER_13",
    "INNER_14",
    "INNER_15",
    "INNER_16",
    "INNER_17",
    "INNER_18",
    "INNER_19",
    "INNER_20",
    "INNER_21",
    "INNER_22",
    "INNER_23",
    "INNER_24",
    "INNER_25",
    "INNER_26",
    "INNER_27",
    "INNER_28",
    "INNER_29",
    "INNER_30",
    "CUSTOM_1",
    "CUSTOM_2",
    "CUSTOM_3",
    "CUSTOM_4",
    "CUSTOM_5",
    "CUSTOM_6",
    "CUSTOM_7",
    "CUSTOM_8",
    "CUSTOM_9",
    "CUSTOM_10",
    "CUSTOM_11",
    "CUSTOM_12",
    "CUSTOM_13",
    "CUSTOM_14",
    "CUSTOM_15",
    "CUSTOM_16",
    "CUSTOM_17",
    "CUSTOM_18",
    "CUSTOM_19",
    "CUSTOM_20",
    "CUSTOM_21",
    "CUSTOM_22",
    "CUSTOM_23",
    "CUSTOM_24",
    "CUSTOM_25",
    "CUSTOM_26",
    "CUSTOM_27",
    "CUSTOM_28",
    "CUSTOM_29",
    "CUSTOM_30",
    "SUBSTRATE_1",
    "HOLE",
    "COMPONENT_SHAPE",
    "COMPONENT_MARKING",
    "PIN_SOLDERING",
    "PIN_FLOATING",
    "COMPONENT_MODEL",
    "SHELL_3D_OUTLINE",
    "SHELL_3D_TOP",
    "SHELL_3D_BOTTOM",
    "DRILL_DRAWING"
]);

export const PcbPointSchema = () => z.object({
    x: z.number(),
    y: z.number(),
}).strict();

export type PcbLayerName = z.infer<ReturnType<typeof PcbLayerNameSchema>>;
export type PcbPoint = z.infer<ReturnType<typeof PcbPointSchema>>;
/** Native EPCB_LayerId values (pro-api-types 0.2.x), so code without the editor enums can name layers. */
const FIXED_LAYER_IDS: Record<string, number> = {
    TOP: 1, BOTTOM: 2, TOP_SILKSCREEN: 3, BOTTOM_SILKSCREEN: 4, TOP_SOLDER_MASK: 5, BOTTOM_SOLDER_MASK: 6,
    TOP_PASTE_MASK: 7, BOTTOM_PASTE_MASK: 8, TOP_ASSEMBLY: 9, BOTTOM_ASSEMBLY: 10, BOARD_OUTLINE: 11, MULTI: 12,
    DOCUMENT: 13, MECHANICAL: 14, RATLINE: 57, TOP_STIFFENER: 58, BOTTOM_STIFFENER: 59,
};

/** Layer id for a layer name ("TOP", "INNER_3", "CUSTOM_2") or an id; undefined when unknown. */
export function pcbLayerId(layer: string | number): number | undefined {
    if (typeof layer === 'number') return Number.isInteger(layer) && layer > 0 ? layer : undefined;
    const name = layer.trim().toUpperCase();
    if (name in FIXED_LAYER_IDS) return FIXED_LAYER_IDS[name];
    const inner = /^INNER_(\d+)$/.exec(name);
    if (inner && Number(inner[1]) >= 1 && Number(inner[1]) <= 30) return 14 + Number(inner[1]);
    const custom = /^CUSTOM_(\d+)$/.exec(name);
    if (custom && Number(custom[1]) >= 1 && Number(custom[1]) <= 30) return 70 + Number(custom[1]);
    return undefined;
}

/** Layer name for a native layer id, or the id as a string when it has no known name. */
export function pcbLayerName(id: number): string {
    for (const [name, value] of Object.entries(FIXED_LAYER_IDS)) if (value === id) return name;
    if (id >= 15 && id <= 44) return `INNER_${id - 14}`;
    if (id >= 71 && id <= 100) return `CUSTOM_${id - 70}`;
    return String(id);
}

/** TOP, BOTTOM and INNER_1..INNER_30. */
export function isCopperLayerId(id: number) {
    return id === 1 || id === 2 || (id >= 15 && id <= 44);
}
