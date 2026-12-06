type LayerItem = Pick<IPCB_LayerItem, 'id' | 'name' | 'type' | 'layerStatus' | 'locked'> & { inactiveTransparency?: number };

/** Multi-layer (through pads and vias) and drill-hole layers, by their EPCB_LayerId numbers. */
const MULTI_LAYER_ID = 12;
const HOLE_LAYER_ID = 47;

export const TRANSPARENT_LAYERS_WARNING = 'Inactive layers are fully transparent (inactiveTransparency 100): vias and holes render invisible or black. '
    + 'This is a display setting, not a copper problem; fix it with eda.pcb_Layer.setInactiveLayerTransparency(0) via execute_js.';

function layerName(raw: number | string) {
    if (typeof raw === 'string') return raw;
    return EPCB_LayerId[raw] ?? String(raw);
}

const fullyTransparent = (layer: LayerItem | undefined) => typeof layer?.inactiveTransparency === 'number' && layer.inactiveTransparency >= 100;

/** Read-only display diagnostics. The multi-layer and hole layers are not signal layers, so read them before filtering. */
export function stackLayerWarnings(allLayers: LayerItem[]): string[] {
    const multi = allLayers.find(layer => layer.id === MULTI_LAYER_ID);
    const hole = allLayers.find(layer => layer.id === HOLE_LAYER_ID);
    const every = allLayers.length > 0 && allLayers.every(fullyTransparent);
    return every || fullyTransparent(multi) || fullyTransparent(hole) ? [TRANSPARENT_LAYERS_WARNING] : [];
}

export async function getPcbStackLayers() {
    const [allLayers, copperLayerCount] = await Promise.all([
        eda.pcb_Layer.getAllLayers().catch(() => [] as IPCB_LayerItem[]),
        eda.pcb_Layer.getTheNumberOfCopperLayers().catch(() => undefined),
    ]);
    const layers = allLayers
        .filter(l => l.layerStatus && l.type === EPCB_LayerType.SIGNAL)
        .map(l => ({
            id: l.id,
            layer: layerName(l.id),
            name: l.name,
            type: l.type,
            status: l.layerStatus,
            locked: l.locked,
            ...(typeof l.inactiveTransparency === 'number' ? { inactive_transparency: l.inactiveTransparency } : {}),
        }));
    const warnings = stackLayerWarnings(allLayers);

    return {
        copperLayerCount,
        layers,
        ...(warnings.length ? { warnings } : {}),
    };
}
