import { CircuitAssembly, ExplainCircuit } from "@copilot/shared/types/circuit";
import { searchFreePlaceV2 } from "./free-place-searcher";
import { placeComponent } from "./place-component";
import { placeNet, rmNet } from "./place-net";
import { ComponentReplacer } from "./replacer";
import { getShortSymPos, removeComponent } from "./rm-compoment-with-connections";
import { getSchematic } from "./schematic";
import { findPin, getPrimitiveComponentPins, hasDirectWire, searchComponentInSCH } from "./search";
import { AddedNet, ComponentToReplace, ECHOSYS_LIB, GND_PORT_COMPONENT, NET_PORT_COMPONENT, Offset, PlacedComponents, VCC_PORT_COMPONENT } from "./types";
import { chunkArray, getPageSize, normWireY, rmPartFromDesignator, to2, VERSION_EDASYEDA, yieldToEventLoop } from "./utils";
import { sch_PrimitiveWireSnap } from "./wire-snap";
import { assembleCircuitSourceTask } from "./assemble-source";
import PQueue from 'p-queue';
import { runAssemblyQueueTask } from './assembly-queue';
import { getPartLibraryUuid, getPartUuid } from '@copilot/shared/types/lcsc';
import { storePartUuidOnPrimitive } from './component-part-ref';
import { assemblyPcbBlock, storePcbBlockOnPrimitive } from './pcb-block-properties';

const assembleQueue = new PQueue({ concurrency: 1 });
const COPILOT_BLOCK_COLOR = "#808080";
const COPILOT_BLOCK_COLORS = new Set([COPILOT_BLOCK_COLOR]);
const COPILOT_BLOCK_LINE_TYPE = ESCH_PrimitiveLineType.DOT_DASHED;

const applyOffset = (x: number, y: number, offset: Offset) => {

    if (offset.x) x = offset.x + x;
    if (offset.y) y = offset.y - y;

    return { x, y };
}

async function createComponent(component: CircuitAssembly['components'][0], offset: Offset = { x: 0, y: 0 }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let comp: ISCH_PrimitiveComponent | ISCH_PrimitiveComponent$1 | undefined;
    const { part_uuid: partUuid, designator, pos } = component;
    if (!partUuid) throw new Error("createComponent partUuid not found");

    const { x, y } = applyOffset(pos.x + (pos.center?.x ?? (pos.width / 2)), (pos.y + (pos.center?.y ?? (pos.height / 2))), offset);
    const mirror = component.pos.mirror ?? false;
    const rotate = pos.rotate;

    const rawPartUuid = getPartUuid(partUuid);
    if (rawPartUuid === 'GND') {
        comp = await placeComponent(GND_PORT_COMPONENT, { x, y, rotate });

        const s = component.pins[0]?.signal_name ?? 'GND';
        comp.setState_Name(s);
        comp.setState_OtherProperty({
            "Global Net Name": s
        });
    }
    else if (rawPartUuid === 'VCC') {
        comp = await placeComponent(VCC_PORT_COMPONENT, { x, y, rotate });

        const s = component.pins[0]?.signal_name ?? 'VCC';
        comp.setState_Name(s);
        comp.setState_OtherProperty({
            "Global Net Name": s
        });
    }
    else if (component.value === 'unknown_shortsym') {
        comp = await placeComponent({
            libraryUuid: 'lcsc',
            uuid: rawPartUuid
        }, { x, y, rotate });

        const s = component.pins[0]?.signal_name ?? 'Unknown';
        comp.setState_Name(s);
        comp.setState_OtherProperty({
            "Global Net Name": s
        });
    }
    else if (component.designator.includes('|')) {
        comp = await placeComponent({
            libraryUuid: ECHOSYS_LIB,
            uuid: rawPartUuid
        }, { x, y, rotate });

        const s = component.pins[0]?.signal_name ?? 'Unknown';

        try {
            comp.setState_Name(s);
            comp.setState_OtherProperty({
                "Global Net Name": s
            });
        } catch (error) {
            // pass
        }

    }
    else {
        comp = await placeComponent({
            libraryUuid: getPartLibraryUuid(partUuid),
            uuid: rawPartUuid
        }, { x, y, rotate, subPartName: component.sub_part_name });

        comp = comp.setState_Designator(rmPartFromDesignator(designator));
        storePartUuidOnPrimitive(comp, partUuid);
        const block = assemblyPcbBlock(component);
        if (block && !storePcbBlockOnPrimitive(comp, block)) eda.sys_Log.add(`PCB Block property not written for ${designator}`, ESYS_LogType.WARNING);
    }

    eda.sys_Log.add(`Place component ${designator} ${JSON.stringify(partUuid)} at ${x} ${y} rot: ${pos.rotate}`);

    if (mirror) {
        comp = comp.setState_Mirror(mirror);
    }

    return comp;
}

async function placeComponents(components: CircuitAssembly['components'], offset: Offset = { x: 0, y: 0 }, signal?: AbortSignal): Promise<PlacedComponents> {
    const placementQueue = new PQueue({ concurrency: 5 });
    const placedComponents = await placementQueue.addAll(components.map(component => async () => {
        signal?.throwIfAborted();
        const { part_uuid: partUuid, designator } = component;
        if (!partUuid) return undefined;

        try {
            let placedComponent: ISCH_PrimitiveComponent | ISCH_PrimitiveComponent$1 = await createComponent(component, offset, signal);
            signal?.throwIfAborted();
            placedComponent = await placedComponent.done();
            signal?.throwIfAborted();

            const primitiveId = placedComponent.getState_PrimitiveId();
            const pins = await getPrimitiveComponentPins(primitiveId);

            return { primitive_id: primitiveId, pins, designator };
        } catch (err) {
            const eMes = (err instanceof Error) ? err.message : '';

            eda.sys_Log.add(`Component error ${designator}: ${eMes}`);
            eda.sys_Message.showToastMessage(`Component error ${designator}: ${eMes}`, ESYS_ToastMessageType.ERROR);
            return undefined;
        }
    }));

    return Object.fromEntries(placedComponents.filter(Boolean).map((component) => [component?.designator, component]));
}

function filterUniqueCoordinatePairs(arr: number[]) {
    const seen = new Set();
    const result = [];

    for (let i = 0; i < arr.length; i += 2) {
        const x = arr[i];
        const y = arr[i + 1];

        // Проверяем, что пара существует (защита от нечётной длины)
        if (y === undefined) break;

        const key = `${x},${y}`;
        if (!seen.has(key)) {
            seen.add(key);
            result.push(x, y);
        }
    }

    return result;
}

async function drawEdges(edges: CircuitAssembly['edges'], components: CircuitAssembly['components'],
    placeComponents: PlacedComponents, offset: Offset = { x: 0, y: 0 }, signal?: AbortSignal) {
    const pointToArr = (p: { x: number, y: number }) => {
        const { x, y } = applyOffset(p.x, p.y, offset);
        return [x, normWireY(y)];
    }

    const searchSignalName = (designator: string, pin: string | number) => {
        return components
            .find(comp => comp.designator === designator)?.pins?.find(p => pin == p.pin_number)?.signal_name;
    }

    const searchPinName = (designator: string, pin: string | number) => {
        return components
            .find(comp => comp.designator === designator)?.pins?.find(p => pin == p.pin_number)?.name;
    }

    const getPinPos = (srcpin: Awaited<ReturnType<typeof findPin>>, defaultP: { x: number, y: number }) => {
        const srcPinPos = {
            x: srcpin?.pin?.getState_X() ?? 0,
            y: srcpin?.pin?.getState_Y() ?? 0,
        }

        if (!srcpin) {
            const [x, y] = pointToArr(defaultP);

            srcPinPos.x = x;
            srcPinPos.y = y;
        }

        return srcPinPos;
    }

    for (const edge of edges) {
        for (const section of edge.sections ?? []) {
            signal?.throwIfAborted();
            const [sdesignator, spin] = section?.incomingShape?.split?.("_pin_") ?? ['', ''];
            const [tdesignator, tpin] = section?.outgoingShape?.split?.("_pin_") ?? ['', ''];;

            let signalName = searchSignalName(sdesignator, spin);
            if (!signalName) signalName = searchSignalName(tdesignator, tpin);

            const netName = signalName ?? 'unknown net';

            const srcpin = await findPin(sdesignator, { num: spin, name: searchPinName(sdesignator, spin) }, placeComponents);
            const trgpin = await findPin(tdesignator, { num: tpin, name: searchPinName(tdesignator, tpin) }, placeComponents);

            if (!srcpin) {
                const msg = `Wire error not found pin: ${spin} ${sdesignator}`;
                eda.sys_Log.add(msg);
                eda.sys_Message.showToastMessage(msg, ESYS_ToastMessageType.WARNING);
            }
            if (!trgpin) {
                const msg = `Wire error not found pin: ${tpin} ${tdesignator}`;
                eda.sys_Log.add(msg);
                eda.sys_Message.showToastMessage(msg, ESYS_ToastMessageType.WARNING);
            }

            const srcPinPos = getPinPos(srcpin, section.startPoint);
            const trgPinPos = getPinPos(trgpin, section.endPoint);

            const srcpx = srcPinPos.x;
            const srcpy = srcPinPos.y;
            const trgpx = trgPinPos.x;
            const trgpy = trgPinPos.y;

            let values: number[] = [srcpx, srcpy];

            if ("bendPoints" in section) {
                for (const bend of section.bendPoints ?? []) {
                    const [x, y] = pointToArr(bend);
                    // values.push(x, y);

                    const merge = (a: number, b: number) => Math.abs(a - b) < 5 ? b : a;
                    values.push(merge(merge(x, srcpx), trgpx), merge(merge(y, srcpy), trgpy));
                }
            }

            values.push(trgpx, trgpy);
            values = values.map(x => to2(x));

            for (let i = 0; i < values.length; i += 2) {
                if (values.length <= i + 3) continue;
                if (values[i] !== values[i + 2] && values[i + 1] !== values[i + 3]) {
                    const d1 = Math.abs(values[i] - values[i + 2]);
                    const d2 = Math.abs(values[i + 1] - values[i + 3]);
                    if (d1 < d2) {
                        values = [...values.slice(0, i + 2), values[i + 2], values[i + 1], ...values.slice(i + 2)];
                    } else {
                        values = [...values.slice(0, i + 2), values[i], values[i + 3], ...values.slice(i + 2)];
                    }
                }
            }

            values = filterUniqueCoordinatePairs(values);

            try {
                const wire = await sch_PrimitiveWireSnap.create(values, netName);
                signal?.throwIfAborted();
                await wire?.done().catch(e => e);
            } catch (err) {
                const msg = `Wire error: ${(err as Error).message} ${JSON.stringify(values)} ${netName} ${section.incomingShape} -> ${section.outgoingShape};\n` +
                    `- srcpin: ${srcpin?.component?.getState_Designator?.()}; trgpin: ${trgpin?.component?.getState_Designator?.()}`;
                eda.sys_Log.add(msg);
                eda.sys_Message.showToastMessage(msg, ESYS_ToastMessageType.ERROR);
            }

            await yieldToEventLoop();
        }
    }

}

async function drawRect(blocksRect: CircuitAssembly['blocks_rect'], offset: Offset = { x: 0, y: 0 }, signal?: AbortSignal) {

    for (const block of blocksRect ?? []) {
        signal?.throwIfAborted();
        try {
            if (block.name.includes('__v_root__')) continue;
            const padding = 5;

            const { x, y } = applyOffset(block.x - padding, block.y - padding, offset)

            await eda.sch_PrimitiveRectangle.create(
                x,
                y,
                block.width + (padding * 2),
                block.height + (padding * 2),
                2,
                0,
                COPILOT_BLOCK_COLOR,
                "none",
                2,
                COPILOT_BLOCK_LINE_TYPE,
                ESCH_PrimitiveFillStyle.NONE,
            );

            const description = block.description.trim();
            const descArr = description
                ? chunkArray(description.split(/\s+/), 8).map(arr => arr.join(' '))
                : [];
            if (descArr.length) {
                await eda.sch_PrimitiveText.create(
                    x, y + 3 + (5 * descArr.length), descArr.join('\n'), undefined, COPILOT_BLOCK_COLOR, undefined, 5,
                );
            }
            await eda.sch_PrimitiveText.create(
                x,
                y + 18 + (5 * descArr.length),
                block.name,
                undefined,
                COPILOT_BLOCK_COLOR,
                undefined,
                14,
            );

        } catch (error) {
            // pass
        }
    }
}

export async function deleteCopilotBlockBoxes() {
    const [rectangles, texts] = await Promise.all([
        eda.sch_PrimitiveRectangle.getAll(),
        eda.sch_PrimitiveText.getAll(),
    ]);
    const markedRectangles = rectangles.filter(rectangle => (
        COPILOT_BLOCK_COLORS.has(rectangle.getState_Color()?.toUpperCase() ?? "")
        && rectangle.getState_LineType() === COPILOT_BLOCK_LINE_TYPE
    ));
    const markedTexts = texts.filter(text => (
        COPILOT_BLOCK_COLORS.has(text.getState_TextColor()?.toUpperCase() ?? "")
    ));

    if (markedRectangles.length && !await eda.sch_PrimitiveRectangle.delete(markedRectangles)) {
        throw new Error("Failed to delete old Copilot block rectangles");
    }
    if (markedTexts.length && !await eda.sch_PrimitiveText.delete(markedTexts)) {
        throw new Error("Failed to delete old Copilot block texts");
    }
    // Deleted IDs let a later automatic rollback recognise these removals as its own.
    return [...markedRectangles, ...markedTexts].map(primitive => primitive.getState_PrimitiveId());
}

// const confirmationMessage = (...args: Parameters<typeof eda.sys_Dialog.showConfirmationMessage>) => {
//     return new Promise<boolean>((resolve, reject) => {
//         eda.sys_Dialog.showConfirmationMessage(args[0], args[1], args[2], args[3], resolve);
//     })
// }

async function calculateTargetPlace(root: { width: number, height: number }, componentsAllowReplace: ComponentToReplace[],
    rm_components?: string[], added_net?: AddedNet[]) {
    const placeTarget = await getPageSize().then(pageSize => ({
        x: (pageSize.width - root.width) / 2,
        y: ((pageSize.height - root.height) / 2) + root.height,
    }))

    const getPrimitives = async () => {
        if (componentsAllowReplace.length) {
            return componentsAllowReplace
                .map(c => c.replacer.getNewPrimitive())
                .filter(Boolean);
        }

        const targets = rm_components?.length ? rm_components : (added_net?.length ? added_net.map(n => n.designator) : []);

        if (targets.length) {
            const results = await Promise.all(targets.map(id => searchComponentInSCH(id).catch(() => null)));
            return results.flatMap(r => r?.map(r => r.component) ?? []).filter(Boolean);
        }

        return [];
    };

    const primitives = await getPrimitives();

    if (primitives.length) {
        const sum = primitives.reduce((acc, p) => ({
            x: acc.x + p!.getState_X(),
            y: acc.y + p!.getState_Y()
        }), { x: 0, y: 0 });

        placeTarget.x = to2(sum.x / primitives.length);
        placeTarget.y = to2(sum.y / primitives.length);
    }

    // placeTarget.x -= root.width / 2;
    // placeTarget.y += root.height / 2;

    if (placeTarget.y === 0)
        placeTarget.y = 10;
    if (placeTarget.x === 0)
        placeTarget.x = 10;

    return placeTarget;
}

function getNetForUnusedPins(components: CircuitAssembly['components'], edges: CircuitAssembly['edges'], placedComponents: PlacedComponents) {
    const getPinId = (d: string, p: number | string) => `${d}_pin_${p}`;
    const usedPinIds = new Set<string>();

    for (const edge of edges) {
        for (const section of edge.sections ?? []) {
            if (section.incomingShape) usedPinIds.add(section.incomingShape);
            if (section.outgoingShape) usedPinIds.add(section.outgoingShape);
        }
    }

    const isUsedPin = (d: string, p: number | string) => usedPinIds.has(getPinId(d, p));

    const getPlacedPin = (d: string, p: number | string) => {
        return placedComponents[d]?.pins.find(pin => pin.getState_PinNumber() == p);
    }

    const getPinCoordKey = (d: string, p: number | string) => {
        const placedPin = getPlacedPin(d, p);
        if (!placedPin) return undefined;

        return `${to2(placedPin.getState_X())},${to2(placedPin.getState_Y())}`;
    }

    const getPinRef = (pinId: string) => {
        const [designator, pinNumber] = pinId.split("_pin_");
        if (!designator || pinNumber === undefined) return undefined;

        return { designator, pinNumber };
    }

    const usedPinCoordKeys = new Set<string>();
    for (const pinId of usedPinIds) {
        const pinRef = getPinRef(pinId);
        if (!pinRef) continue;

        const coordKey = getPinCoordKey(pinRef.designator, pinRef.pinNumber);
        if (coordKey) usedPinCoordKeys.add(coordKey);
    }

    const netForUnusedPins: AddedNet[] = [];
    for (const component of components) {
        for (const pin of component.pins) {
            if (!pin.signal_name.length || pin.signal_name.toLowerCase().trim() === 'nc') continue;
            if (isUsedPin(component.designator, pin.pin_number)) continue;

            const coordKey = getPinCoordKey(component.designator, pin.pin_number);
            if (coordKey && usedPinCoordKeys.has(coordKey)) continue;

            netForUnusedPins.push({
                designator: component.designator,
                net: pin.signal_name,
                pin_number: pin.pin_number,
                pin_name: pin.name
            });
        }
    }

    return netForUnusedPins;
}

async function assembleCircuitTask(circuit: CircuitAssembly, signal?: AbortSignal) {
    const startTimeTotal = Date.now();
    const logTiming = (label: string, startTime: number) => {
        const duration = Date.now() - startTime;
        const totalElapsed = Date.now() - startTimeTotal;
        eda.sys_Log.add(`Time for ${label}: ${duration}ms (total: ${totalElapsed}ms)`, ESYS_LogType.INFO);
    };
    const runStep = async <T>(label: string, fn: () => Promise<T>) => {
        signal?.throwIfAborted();
        const startedAt = Date.now();
        eda.sys_Log.add(`Assemble step start: ${label}`, ESYS_LogType.INFO);

        try {
            const result = await fn();
            signal?.throwIfAborted();
            logTiming(label, startedAt);
            eda.sys_Log.add(`Assemble step done: ${label}`, ESYS_LogType.INFO);
            return result;
        } catch (error) {
            eda.sys_Log.add(`Assemble step error: ${label}: ${(error as Error).message}`, ESYS_LogType.ERROR);
            throw error;
        }
    };

    eda.sys_Message.showToastMessage(`Assemble circuit...`, ESYS_ToastMessageType.INFO);
    eda.sys_Log.add(`Assemble circuit...`);

    let root = (circuit.blocks_rect ?? []).find(block => block.name.includes('__v_root__'));

    if (!root) {
        eda.sys_Log.add(`Root not found in asm circuit`);
        eda.sys_Message.showToastMessage(`Root not found in asm circuit`, ESYS_ToastMessageType.INFO);
        // throw new Error('Root not found in asm circuit')
        root = {
            description: '',
            height: 10,
            name: '__v_root__',
            width: 10,
            x: 10,
            y: 10
        }
    }

    await runStep('Checkpoint save', async () => {
        if (!eda.checkpointer) throw new Error('Checkpointer is unavailable');
        const checkpointId = await eda.checkpointer.save(true);
        if (!checkpointId) throw new Error('Failed to create schematic assembly checkpoint');
    });

    let { components, rm_components, edges, added_net } = circuit;

    const componentsAllowReplace: ComponentToReplace[] = [];

    let schematic: ExplainCircuit | undefined;

    if (circuit.replace_components) {
        await runStep('Prepare components for replacement', async () => {
            // @ts-ignore
            const tasks = circuit.replace_components.map(async designator => {
                designator = rmPartFromDesignator(designator);
                const componentsToRep = components.filter(c => rmPartFromDesignator(c.designator) === designator).filter(c => c.part_uuid);

                if (!componentsToRep.length) {
                    eda.sys_Log.add(`Replace not allow: "${designator}" not found in components: ${components.map(c => c.designator)}`)
                    return;
                }

                const primitives = await searchComponentInSCH(designator);
                if (!primitives || !primitives?.length) {
                    eda.sys_Log.add(`Replace not allow: "${designator}" primitve not found`)
                    return;
                }

                for (const component of componentsToRep) {
                    if (!component.part_uuid) {
                        eda.sys_Log.add(`Replace not allow: "${designator}" not found part_uuid`)
                        return;
                    }

                    let primitive;

                    if (primitives.length > 1) {
                        const id = component.sub_part_name?.split('.').at(-1);
                        primitive = primitives.find(primitive => {
                            const oldid = primitive.component.getState_SubPartName()?.split('.').at(-1);
                            return id && oldid && id === oldid;
                        })
                    }
                    else primitive = primitives[0];

                    if (!primitive) {
                        eda.sys_Log.add(`Not found part: "${designator}" ${component.sub_part_name}`)
                        return;
                    }

                    const replacer = await ComponentReplacer(primitive.primitiveId, primitive.component, component);

                    const { cause, isAllow } = replacer.isAllow();

                    if (!isAllow) {
                        const msg = `Not allow replace componet "${designator}": ` + cause;
                        eda.sys_Log.add(msg);
                        eda.sys_Message.showToastMessage(msg, ESYS_ToastMessageType.WARNING);
                        return;
                    }

                    componentsAllowReplace.push({ component, replacer });
                }
            });

            await Promise.all(tasks);
        });
    }

    if (componentsAllowReplace.length) {
        await runStep('Execute component replacement', async () => {
            const tasks = componentsAllowReplace.map(async ({ component, replacer }) => {
                signal?.throwIfAborted();
                if (!component.part_uuid) return;
                const primitive = replacer.getOldPrimitive();
                if (!primitive) return;
                const designator = rmPartFromDesignator(component.designator);

                try {
                    await replacer.replace();
                    signal?.throwIfAborted();
                    eda.sys_Log.add(`Replace ok: "${designator}"`);

                    components = components.filter(c => rmPartFromDesignator(c.designator) !== designator);
                    rm_components = rm_components!.filter(rmdesignator => rmPartFromDesignator(rmdesignator) !== designator);
                    // @ts-ignore
                    const pattern = new RegExp(`${RegExp.escape(designator)}[_.]`);
                    edges = edges.filter(e => !e.sections?.some(s =>
                        pattern.test(s.incomingShape ?? '') || pattern.test(s.outgoingShape ?? '')
                    ))

                    if (!added_net) added_net = [];

                    for (const pin of component.pins) {
                        if (!pin.signal_name) continue;
                        added_net.push({
                            designator,
                            net: pin.signal_name,
                            pin_number: pin.pin_number
                        })
                    }
                } catch (error) {
                    const msg = `Failed replace componet "${designator}": ` + (error as Error).message;
                    eda.sys_Message.showToastMessage(msg, ESYS_ToastMessageType.WARNING);
                    eda.sys_Log.add(msg);
                }
            });

            eda.sys_Log.add('Replace start...')
            await Promise.all(tasks);
            eda.sys_Log.add('Replace done')
        });

        components = components.filter(component => {
            const designator = rmPartFromDesignator(component.designator);
            if (!(designator.includes('|') && designator.length > 4)) return true;
            // @ts-ignore
            const pattern = new RegExp(`${RegExp.escape(designator)}[_.]`);
            return edges.some(e =>
                e.sections?.some?.(s =>
                    pattern.test(s.incomingShape ?? '') || pattern.test(s.outgoingShape ?? '')
                )
            );
        });

        added_net = added_net?.filter(an => components.some(c => c.pins.some(p => p.signal_name === an.net)));
    }

    const placeTarget = await runStep('Calculate target place', () => calculateTargetPlace(root, componentsAllowReplace, rm_components, added_net));

    const offset = await runStep('Search free place', () => searchFreePlaceV2(placeTarget, { w: root.width, h: root.height }));
    eda.sys_Log.add(`Place at: ${JSON.stringify(offset)}`);

    if (rm_components?.length) {
        await runStep('Remove components', async () => {
            const addAddedNet = [];
            for (const designator of rm_components!) {
                signal?.throwIfAborted();
                const added = await removeComponent(designator, schematic).catch(e => {
                    const msg = `Error with rm component ${designator}: ${(e as Error).message}; ${(e as Error).stack}`;
                    eda.sys_Log.add(msg);
                    eda.sys_Message.showToastMessage(msg, ESYS_ToastMessageType.ERROR);
                    return [];
                });

                addAddedNet.push(...added);
            }

            if (!added_net) added_net = addAddedNet;
            else added_net = [...added_net, ...addAddedNet];
        });
    }

    const placedComp = await runStep('Place components', () => placeComponents(components, offset, signal));

    await runStep('Draw edges', () => drawEdges(edges, components, placedComp, offset, signal));

    if (circuit.assembly_options?.draw_blocks) {
        await runStep('Draw rectangles', () => drawRect(circuit.blocks_rect, offset, signal));
    }

    const netForUnusedPins = await runStep('Get net for unused', async () => getNetForUnusedPins(components, edges, placedComp));

    await runStep('Pre-net settle', yieldToEventLoop);

    const needAddNet = await runStep('Remove nets', () => rmNet(circuit.rm_net ?? [], placedComp));

    if (!added_net) added_net = needAddNet;
    else added_net = [...added_net, ...needAddNet];

    await runStep('Place nets', async () => {
        await placeNet(added_net ?? [], placedComp, true);
        signal?.throwIfAborted();
        await placeNet(netForUnusedPins, placedComp, true);
    });

    await runStep('Post-net settle', yieldToEventLoop);

    const totalDuration = Date.now() - startTimeTotal;
    eda.sys_Message.showToastMessage(`Assemble complete.`, ESYS_ToastMessageType.SUCCESS);
    eda.sys_Log.add(`Assemble complete. Total time: ${totalDuration}ms`);
}

export function assembleCircuit(circuit: CircuitAssembly, parentSignal?: AbortSignal, uniqueIds?: ReadonlyMap<string, string>) {
    return runAssemblyQueueTask(assembleQueue, 'schematic', parentSignal, async signal => {
        signal.throwIfAborted();
        await sch_PrimitiveWireSnap.activate();
        signal.throwIfAborted();
        try {
            if (VERSION_EDASYEDA[0] < 3) {
                eda.sys_Log.add('[assemble] EasyEDA < 3 detected; using legacy assembler');
                return await assembleCircuitTask(circuit, signal);
            }
            return await assembleCircuitSourceTask(circuit, assembleCircuitTask, drawRect, signal, uniqueIds);
        } finally {
            sch_PrimitiveWireSnap.deactivate();
        }
    });
}
