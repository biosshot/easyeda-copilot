import { TIMEOUT_POLICY } from '@copilot/shared/timeout-policy';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
    compileRoutingDsl,
    createHybridBackend,
    run,
    type RoutingDiagnostic,
    type RoutingResult,
} from 'eda-copilot-router';
import { PcbDrcBundleSchema, type PcbDrcBundle } from '@copilot/shared/types/pcb/drc.js';
import { RawPcbPadSchema } from '@copilot/shared/types/pcb/raw.js';
import type { Bridge } from '../bridge';
import { operationManager, type OperationContext } from '../operations/manager';
import { TEMP_DIR } from '../utils/dirs';
import { readRoutingProgress } from './routing-progress';
import { auditRoutedCopper, ruleViolationMessage } from './routing-rule-audit';
import {
    easyEdaPadHoleCaptureDiagnostics,
    importEasyEdaAutorouteJson,
    routingResultToEasyEdaApplication,
} from './easyeda-autoroute-adapter';
import {
    diffRoutingRules,
    mergeEasyEdaDrcIntoRoutingRules,
    routingRulesToEasyEdaDrcBundle,
    routingZonesToEasyEdaDrcBundle,
} from './easyeda-drc-adapter';

const PCB_DOCUMENT_RESOURCE = 'current-pcb-document';
const ROUTER_TIMEOUT_MS = TIMEOUT_POLICY.routerExecutionMs;
const ROUTING_DIAGNOSTIC_LIMIT = 20;

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonRecord
        : undefined;
}

function diagnosticsMessage(diagnostics: readonly RoutingDiagnostic[]) {
    return diagnostics
        .filter(item => item.severity === 'error')
        .map(item => `${item.code}: ${item.message}`)
        .join('\n');
}

function adapterErrors(result: RoutingResult, diagnostics: readonly RoutingDiagnostic[]) {
    return diagnostics.slice(result.diagnostics.length).filter(item => item.severity === 'error');
}

export function compactRoutingDiagnostics(diagnostics: readonly RoutingDiagnostic[]) {
    const relevant = diagnostics.filter(item => item.severity === 'warning' || item.severity === 'error');
    const unique = [...new Map(relevant.map(item => [
        `${item.code}\u0000${item.message}\u0000${item.path ?? ''}`,
        {
            code: item.code,
            message: item.message,
            ...(item.path ? { path: item.path } : {}),
        },
    ])).values()];
    return {
        diagnostics: unique.slice(0, ROUTING_DIAGNOSTIC_LIMIT),
        omitted: Math.max(0, unique.length - ROUTING_DIAGNOSTIC_LIMIT),
    };
}

/** Partial routing carries applicable copper; only a terminal router failure blocks the transaction. */
export function routingResultBlocksApplication(result: Pick<RoutingResult, 'status'>) {
    return result.status === 'error';
}

/** A result list capped like the diagnostics, with `<key>_omitted` for the rest; nothing when empty. */
/** `copper.cleared`: primitives the clearRouting cleanup deleted per item, as the extension reports them. */
export function clearedCopper(value: unknown): { cleared?: Partial<Record<'tracks' | 'vias' | 'zones', number>> } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const cleared: Partial<Record<'tracks' | 'vias' | 'zones', number>> = {};
    for (const key of ['tracks', 'vias', 'zones'] as const) {
        const count = (value as Record<string, unknown>)[key];
        if (typeof count === 'number' && Number.isFinite(count) && count >= 0) cleared[key] = count;
    }
    return Object.keys(cleared).length ? { cleared } : {};
}

export function boundedList<T>(key: string, items: readonly T[], limit = ROUTING_DIAGNOSTIC_LIMIT): Record<string, T[] | number> {
    if (!items.length) return {};
    return {
        [key]: items.slice(0, limit),
        ...(items.length > limit ? { [`${key}_omitted`]: items.length - limit } : {}),
    };
}

export type RunPcbRouterDslOptions = {
    /** Apply routed copper even when it breaks the effective layer, width or via rules. */
    applyRuleViolations?: boolean;
};

async function executeRoutingOperation(
    bridge: Bridge,
    dslFile: string,
    context: OperationContext,
    options: RunPcbRouterDslOptions = {},
) {
    const artifactsDirectory = join(TEMP_DIR, 'copilot-router', context.id.replace(':', '-'));
    context.setProgressReader(() => readRoutingProgress(join(artifactsDirectory, 'krt')));
    await mkdir(artifactsDirectory, { recursive: true });

    context.setStage('reading_dsl');
    const dslPath = resolve(dslFile);
    const dsl = await readFile(dslPath, 'utf8');
    const program = compileRoutingDsl(dsl);
    await writeFile(join(artifactsDirectory, 'routing.dsl.js'), dsl);
    context.signal.throwIfAborted();

    context.setStage('exporting');
    // The autoroute JSON has no drills or plating; ask for the native drilled pads only.
    const capture = record(await bridge.requestEasyEda('export-routing-input', { padHoles: true }));
    const source = typeof capture?.text === 'string' ? capture.text : '';
    if (!capture || !source) throw new Error('EasyEDA returned empty autoroute JSON.');
    await writeFile(join(artifactsDirectory, 'easyeda-routing-input.json'), source);
    const padHoles = capture.padHoles === undefined ? undefined : RawPcbPadSchema().array().parse(capture.padHoles);
    const captureDiagnostics: RoutingDiagnostic[] = easyEdaPadHoleCaptureDiagnostics(padHoles, capture.padHolesError);
    if (padHoles) await writeFile(join(artifactsDirectory, 'easyeda-pad-holes.json'), `${JSON.stringify(padHoles)}\n`);
    const nativeDrc = PcbDrcBundleSchema().parse(capture.drc) as PcbDrcBundle;
    await writeFile(
        join(artifactsDirectory, 'easyeda-drc-input.json'),
        `${JSON.stringify(nativeDrc)}\n`,
    );
    context.signal.throwIfAborted();

    context.setStage('importing');
    const imported = importEasyEdaAutorouteJson(JSON.parse(source) as unknown, {
        ...(program.clearRouting ? { clearRouting: program.clearRouting } : {}),
        ...(padHoles ? { padHoles } : {}),
    });
    if (!imported.board) {
        throw new Error(`EasyEDA routing import failed:\n${diagnosticsMessage(imported.diagnostics)}`);
    }

    const sourceRules = mergeEasyEdaDrcIntoRoutingRules(nativeDrc, imported.board.rules);
    const routerInput = {
        board: { ...imported.board, rules: sourceRules },
        dsl: program,
    };
    await writeFile(
        join(artifactsDirectory, 'copilot-router-input.json'),
        `${JSON.stringify(routerInput)}\n`,
    );

    context.setStage('routing');
    const backend = createHybridBackend({
        krt: {
            artifactsDirectory: join(artifactsDirectory, 'krt'),
            keepArtifacts: true,
        },
    });
    const routingTimeout = AbortSignal.timeout(ROUTER_TIMEOUT_MS);
    const routingSignal = AbortSignal.any([
        context.signal,
        routingTimeout,
    ]);
    const result = await run({
        ...routerInput,
        backend,
        signal: routingSignal,
    });
    await writeFile(
        join(artifactsDirectory, 'routing-result.json'),
        `${JSON.stringify(result)}\n`,
    );
    // A watchdog-expired router run may still return independently audited,
    // applicable partial copper. Only an explicit operation cancellation may
    // veto that result after run(); status:error is handled below.
    context.signal.throwIfAborted();
    const routingErrors = result.diagnostics.filter(item => item.severity === 'error');
    if (routingResultBlocksApplication(result)) {
        throw new Error(diagnosticsMessage(routingErrors) || 'PCB router DSL failed.');
    }

    // Refuse rule-violating copper before anything is written. The router keeps
    // such a board as a 'partial' candidate and only reports it as diagnostics.
    const ruleAudit = auditRoutedCopper(result, [imported.board.copper.fixed, imported.board.copper.editable]);
    if (ruleAudit.violations.length && !options.applyRuleViolations) {
        throw new Error(ruleViolationMessage(ruleAudit, artifactsDirectory));
    }

    context.setStage('preparing_application');
    const translatedApplication = routingResultToEasyEdaApplication(result);
    const unsupported = adapterErrors(result, translatedApplication.diagnostics);
    if (unsupported.length) throw new Error(diagnosticsMessage(unsupported));
    // Import warnings describe native source objects that were deliberately
    // skipped. Preserve them in the operation result and its artifact instead
    // of losing them when the router returns successfully.
    const application = {
        ...translatedApplication,
        diagnostics: [...captureDiagnostics, ...imported.diagnostics, ...translatedApplication.diagnostics],
    };
    await writeFile(
        join(artifactsDirectory, 'easyeda-routing-application.json'),
        `${JSON.stringify(application)}\n`,
    );
    const shouldApplyDrc = result.operation === 'apply-drc' || result.operation === 'all';
    const ruleChanges = diffRoutingRules(sourceRules, result.rules);
    const zonesWithDrc = application.zones.filter(zone => (
        zone.clearanceMm !== undefined || zone.connection !== undefined || zone.padConnection !== undefined
    ));
    const drcDiagnostics: RoutingDiagnostic[] = [];
    let bundle = shouldApplyDrc && ruleChanges.hasChanges
        ? routingRulesToEasyEdaDrcBundle(nativeDrc, sourceRules, result.rules, drcDiagnostics)
        : undefined;
    if (zonesWithDrc.length) {
        bundle = routingZonesToEasyEdaDrcBundle(bundle ?? nativeDrc, zonesWithDrc, drcDiagnostics);
    }
    context.signal.throwIfAborted();

    context.setStage('applying');
    context.setApplyHandler(async () => {
        const applied = record(await bridge.requestEasyEda('apply-routing-result', {
            operationId: context.id,
            application,
            // DRC rows naming these nets are listed in the result's drc_summary.
            scopeNets: [...new Set(result.metrics.openNets ?? [])],
            ...(bundle ? { bundle } : {}),
        }));
        if (!applied || applied.applied !== true) {
            throw new Error('EasyEDA did not confirm the routing transaction.');
        }
        return applied;
    });
    const applied = record(await context.applyResult());
    const diagnosticSummary = compactRoutingDiagnostics([...application.diagnostics, ...drcDiagnostics]);
    const openNetNames = result.metrics.openNets ?? [];
    const visibleOpenNetNames = openNetNames.slice(0, ROUTING_DIAGNOSTIC_LIMIT);
    const pours = record(applied?.pours);

    return {
        status: result.status,
        operation: result.operation,
        operation_id: context.id,
        applied: applied?.applied === true,
        checkpointId: applied?.checkpointId,
        copper: {
            tracks: application.tracks.length,
            vias: application.vias.length,
            zones: application.zones.length,
            ...(typeof pours?.rebuilt === 'number' ? { pours_rebuilt: pours.rebuilt } : {}),
            ...(typeof pours?.pending === 'number' ? { pours_pending: pours.pending } : {}),
            ...(typeof applied?.segmentsDropped === 'number' && applied.segmentsDropped > 0
                ? { segments_dropped: applied.segmentsDropped }
                : {}),
            ...boundedList('footprint_vias_skipped', Array.isArray(applied?.footprintViasSkipped) ? applied.footprintViasSkipped : []),
            ...clearedCopper(applied?.cleared),
        },
        routing: {
            ...(result.metrics.routedNetCount === undefined ? {} : { routed_nets: result.metrics.routedNetCount }),
            ...(result.metrics.openNetCount === undefined ? {} : { open_nets: result.metrics.openNetCount }),
            ...(visibleOpenNetNames.length ? { open_net_names: visibleOpenNetNames } : {}),
            ...(openNetNames.length > visibleOpenNetNames.length
                ? { open_net_names_omitted: openNetNames.length - visibleOpenNetNames.length }
                : {}),
            ...(result.metrics.trackLengthMm === undefined
                ? {}
                : { track_length_mm: Math.round(result.metrics.trackLengthMm * 1000) / 1000 }),
            elapsed_ms: Math.round(result.metrics.elapsedMs),
        },
        ...boundedList('rule_violations_applied', ruleAudit.violations),
        drc: applied?.nativeVerification ?? 'not-run',
        ...(typeof applied?.drcError === 'string' ? { drc_error: applied.drcError } : {}),
        ...(record(applied?.drcSummary) ? { drc_summary: applied?.drcSummary } : {}),
        ...(diagnosticSummary.diagnostics.length ? { diagnostics: diagnosticSummary.diagnostics } : {}),
        ...(diagnosticSummary.omitted ? { diagnostics_omitted: diagnosticSummary.omitted } : {}),
        artifacts_directory: artifactsDirectory,
    };
}

export async function runPcbRouterDsl(
    bridge: Bridge,
    dslFile: string,
    waitMs: number = TIMEOUT_POLICY.mutationWaitMs,
    options: RunPcbRouterDslOptions = {},
) {
    const operationId = operationManager.start(
        'pcb-dsl',
        context => executeRoutingOperation(bridge, dslFile, context, options),
        { resource: PCB_DOCUMENT_RESOURCE, tool: 'run_pcb_router_dsl' },
    );
    return operationManager.wait(operationId, waitMs);
}
