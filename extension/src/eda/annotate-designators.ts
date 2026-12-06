import { checkpointer } from './checkpointer';
import { formatRollbackReadBack, type RollbackRefusal } from '@copilot/shared/rollback';
import { RollbackRefusedError } from './rollback-guard';
import { annotationRollbackScope } from './rollback-scopes';
import { shortDelay } from './editor-timers';
import {
    type AnnotatableComponentUnit,
    componentBaseDesignator,
    type DesignatorAnnotationMode,
    type DesignatorAnnotationPlan,
    groupLogicalComponents,
    planDesignatorAnnotation,
} from './designator-annotation-plan';

export type { DesignatorAnnotationMode } from './designator-annotation-plan';

export type DesignatorAnnotationResult = {
    mode: DesignatorAnnotationMode;
    pages: number;
    components: number;
    units: number;
    renamed: number;
    changes: Array<{
        pages: string[];
        from: string | string[];
        to: string;
        sub_parts?: string[];
    }>;
};

const PAGE_SETTLE_MS = 400;

const delay = shortDelay;

async function openDocument(documentUuid: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const opened = await eda.dmt_EditorControl.openDocument(documentUuid);
    signal?.throwIfAborted();
    if (!opened) throw new Error(`Failed to open document: ${documentUuid}`);
    await delay(PAGE_SETTLE_MS);
}

async function ensureSchematicPage(signal?: AbortSignal) {
    const current = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined);
    if (current?.documentType === EDMT_EditorDocumentType.SCHEMATIC_PAGE) return;

    const board = await eda.dmt_Board.getCurrentBoardInfo().catch(() => undefined);
    const pageUuid = board?.schematic?.page?.[0]?.uuid;
    if (!pageUuid) throw new Error('Open a schematic page or a PCB linked to a schematic before annotation.');
    await openDocument(pageUuid, signal);
}

async function readCurrentPageUnits(page: IDMT_SchematicPageItem, pageIndex: number) {
    const components = (await eda.sch_PrimitiveComponent.getAll()).filter(component => (
        component.getState_ComponentType() === ESCH_PrimitiveComponentType.COMPONENT
    ));
    return components.map(component => {
        const linked = component.getState_Component?.();
        return {
            pageUuid: page.uuid,
            pageName: page.name,
            pageIndex,
            primitiveId: component.getState_PrimitiveId(),
            designator: component.getState_Designator?.() ?? '',
            subPartName: component.getState_SubPartName?.() ?? '',
            uniqueId: component.getState_UniqueId?.() ?? '',
            componentKey: linked ? `${linked.libraryUuid}:${linked.uuid}` : '',
            x: component.getState_X(),
            y: component.getState_Y(),
        } satisfies AnnotatableComponentUnit;
    });
}

async function readSchematicUnits(pages: IDMT_SchematicPageItem[], signal?: AbortSignal) {
    const result: AnnotatableComponentUnit[] = [];
    for (const [pageIndex, page] of pages.entries()) {
        await openDocument(page.uuid, signal);
        result.push(...await readCurrentPageUnits(page, pageIndex));
    }
    return result;
}

function assignmentByUnit(plan: DesignatorAnnotationPlan) {
    return new Map(plan.assignments.flatMap(assignment => assignment.component.units.map(unit => [
        `${unit.pageUuid}:${unit.primitiveId}`,
        assignment.designator,
    ])));
}

async function applyPlan(
    pages: IDMT_SchematicPageItem[],
    plan: DesignatorAnnotationPlan,
    checkpoints: Map<string, string>,
    signal?: AbortSignal,
    touched = new Map<string, Set<string>>(),
) {
    const expectedByUnit = assignmentByUnit(plan);
    const changedPageUuids = new Set(plan.changed.flatMap(item => item.component.units.map(unit => unit.pageUuid)));

    for (const page of pages) {
        if (!changedPageUuids.has(page.uuid)) continue;
        await openDocument(page.uuid, signal);
        const checkpointId = await checkpointer.save(false, 'Before component annotation');
        signal?.throwIfAborted();
        if (!checkpointId) throw new Error(`Failed to create annotation checkpoint for page: ${page.name}`);
        checkpoints.set(page.uuid, checkpointId);
        const pageTouched = new Set<string>();
        touched.set(page.uuid, pageTouched);

        const components = (await eda.sch_PrimitiveComponent.getAll()).filter(component => (
            component.getState_ComponentType() === ESCH_PrimitiveComponentType.COMPONENT
        ));
        for (const component of components) {
            signal?.throwIfAborted();
            const key = `${page.uuid}:${component.getState_PrimitiveId()}`;
            const expected = expectedByUnit.get(key);
            const actual = componentBaseDesignator(
                component.getState_Designator?.() ?? '',
                component.getState_SubPartName?.() ?? '',
            );
            if (expected === undefined || actual === expected) continue;
            pageTouched.add(component.getState_PrimitiveId());
            component.setState_Designator(expected);
            await component.done();
            signal?.throwIfAborted();
        }
    }
}

async function verifyPlan(pages: IDMT_SchematicPageItem[], plan: DesignatorAnnotationPlan, signal?: AbortSignal) {
    const actual = await readSchematicUnits(pages, signal);
    const actualByUnit = new Map(actual.map(unit => [
        `${unit.pageUuid}:${unit.primitiveId}`,
        componentBaseDesignator(unit.designator, unit.subPartName),
    ]));
    const expectedByUnit = assignmentByUnit(plan);

    for (const [key, expected] of expectedByUnit) {
        const value = actualByUnit.get(key);
        if (value !== expected) {
            throw new Error(`Designator annotation did not persist for ${key}: expected ${expected}, got ${value ?? 'missing'}`);
        }
    }

    const logical = groupLogicalComponents(actual);
    const seen = new Set<string>();
    for (const component of logical) {
        if (seen.has(component.designator)) {
            throw new Error(`Duplicate designator remains after annotation: ${component.designator}`);
        }
        seen.add(component.designator);
    }
}

async function rollbackPages(
    pages: IDMT_SchematicPageItem[],
    checkpoints: Map<string, string>,
    touched: Map<string, Set<string>>,
) {
    const failed: string[] = [];
    const refused: RollbackRefusal[] = [];
    // Restored pages whose read-back still differs from the checkpoint, with what it reports.
    const unverified: string[] = [];
    for (const page of [...pages].reverse()) {
        const checkpointId = checkpoints.get(page.uuid);
        if (!checkpointId) continue;
        try {
            await openDocument(page.uuid);
            const outcome = await checkpointer.rollback(checkpointId, annotationRollbackScope(touched.get(page.uuid) ?? []));
            if (outcome.rollback === 'refused') refused.push(outcome);
            else if (outcome.rollback !== 'restored') failed.push(page.name);
            else if (formatRollbackReadBack(outcome)) unverified.push(`${page.name}${formatRollbackReadBack(outcome)}`);
        } catch {
            failed.push(page.name);
        }
    }
    return { failed, refused, unverified };
}

export async function annotateDesignators(mode: DesignatorAnnotationMode, signal?: AbortSignal): Promise<DesignatorAnnotationResult> {
    const originalDocument = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined);
    let pages: IDMT_SchematicPageItem[] = [];
    const checkpoints = new Map<string, string>();
    const touched = new Map<string, Set<string>>();

    try {
        await ensureSchematicPage(signal);
        pages = await eda.dmt_Schematic.getCurrentSchematicAllSchematicPagesInfo();
        if (!pages.length) throw new Error('The current schematic has no pages.');

        const units = await readSchematicUnits(pages, signal);
        const plan = planDesignatorAnnotation(units, mode);
        try {
            await applyPlan(pages, plan, checkpoints, signal, touched);
            await verifyPlan(pages, plan, signal);
        } catch (error) {
            if (signal?.aborted) throw error;
            const { failed: rollbackFailed, refused, unverified } = await rollbackPages(pages, checkpoints, touched);
            const message = error instanceof Error ? error.message : String(error);
            const readBack = unverified.length ? `; read-back after rollback still differs on: ${unverified.join(' | ')}` : '';
            const failure = (rollbackFailed.length
                ? `${message}; annotation rollback failed for: ${rollbackFailed.join(', ')}`
                : refused.length ? message : `${message}; annotation transaction rolled back`) + readBack;
            if (refused.length) {
                // One refusal per page; report the first in the structured part and list all IDs in the text.
                throw new RollbackRefusedError(
                    `${failure}; refused pages kept their checkpoints: ${refused.map(item => item.checkpointId).join(', ')}`,
                    refused[0],
                );
            }
            throw new Error(failure);
        }

        return {
            mode,
            pages: pages.length,
            components: plan.assignments.length,
            units: units.length,
            renamed: plan.changed.length,
            checkpoints: pages.filter(page => checkpoints.has(page.uuid)).map(page => ({ page: page.name, checkpointId: checkpoints.get(page.uuid)! })),
            changes: plan.changed.map(item => {
                const previous = [...new Set(item.component.units.map(unit => (
                    componentBaseDesignator(unit.designator, unit.subPartName)
                )))];
                return {
                    pages: [...new Set(item.component.units.map(unit => unit.pageName))],
                    from: previous.length === 1 ? previous[0] : previous,
                    to: item.designator,
                    ...(
                        item.component.units.some(unit => unit.subPartName)
                            ? { sub_parts: [...new Set(item.component.units.map(unit => unit.subPartName).filter(Boolean))] }
                            : {}
                    ),
                };
            }),
        };
    } finally {
        if (!signal?.aborted) {
            const current = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => undefined);
            if (originalDocument?.uuid && current?.uuid !== originalDocument.uuid) {
                await openDocument(originalDocument.uuid);
            }
        }
    }
}
