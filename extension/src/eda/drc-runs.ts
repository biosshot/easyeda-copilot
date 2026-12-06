import { assertDetailedDrc, drcRows, readDrcBbox, summarizeDrc } from './drc';

/** A run still going after this long is reported as aborted: EasyEDA's DRC hangs after an editor exception. */
export const DRC_HANG_MS = 120_000;
/** EasyEDA aborts a hung DRC itself at about 300 s; past this an unsettled run is forgotten so a new one can start. */
export const DRC_EXPIRE_MS = 330_000;
/** A finished run nobody collected is served for this long after it settled; later the board may have changed. */
export const DRC_RESULT_TTL_MS = 180_000;
export const DRC_DEFAULT_WAIT_MS = 45_000;
/** Equal to DRC_HANG_MS: a wait never runs past the point where the run is declared hung, and stays well below the 300 s command budget. */
export const DRC_MAX_WAIT_MS = DRC_HANG_MS;
const MAX_RUNS = 16;

export const DRC_HUNG_HINT = 'EasyEDA DRC hung (editor exception). Make this PCB the active tab (open_document), '
    + 'call sync_current_document (it saves, closes and reopens the active tab), then call check_pcb_drc again. Do not edit copper meanwhile.';
export const DRC_RUNNING_HINT = 'DRC is still running. Call check_pcb_drc again (or inspect_net) to collect the same run; '
    + 'it is not restarted. Do not edit copper while it runs: the result would describe neither version.';

type Run = {
    doc: string;
    startedAt: number;
    /** True once a caller has received the settled outcome; the next call then starts a fresh run. */
    collected: boolean;
    /** Callers after the first one join this run instead of starting another native check. */
    joined: boolean;
    settled?: { at: number; result?: unknown[]; error?: unknown; aborted?: string; activeDocument?: string };
    done: Promise<void>;
};

export type DrcRunTiming = { started_at: string; elapsed_ms: number };
export type DrcCollectResult =
    | ({ status: 'done'; raw: unknown[]; finished_at: string; duration_ms: number; started_by_earlier_call?: true; warning?: string } & DrcRunTiming)
    | ({ status: 'running'; hint: string } & DrcRunTiming)
    | ({ status: 'aborted'; reason: string; hint: string } & DrcRunTiming);

export type DrcRunsOptions = {
    check?: () => Promise<unknown>;
    currentDocument?: () => Promise<string | undefined>;
    now?: () => number;
    delay?: (ms: number) => { promise: Promise<void>; cancel(): void };
    hangMs?: number;
    expireMs?: number;
    resultTtlMs?: number;
};

const defaultDelay = (ms: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
    return { promise, cancel: () => clearTimeout(timer) };
};

/** EasyEDA signals an editor exception inside DRC with a rejection that carries no Error.
 * Checked by shape, not instanceof: the editor's errors can come from another realm. */
function isEditorAbort(error: unknown) {
    const message = (error as { message?: unknown } | null)?.message;
    return typeof error !== 'object' || typeof message !== 'string' || message === '' || message === 'undefined';
}

function abortReason(error: unknown) {
    const text = typeof error === 'string' ? error.trim().slice(0, 200) : '';
    return text ? `EasyEDA DRC stopped without a result: ${text}` : 'EasyEDA DRC stopped without a result.';
}

/**
 * One native PCB DRC per PCB document, kept in the extension (single flight).
 *
 * A caller waits a bounded time. If the check is still going, the command reply says "running" and
 * releases the serial command queue while the native check continues; a later call collects that same
 * run once, and the call after that starts a fresh one. A run that never finishes is reported as
 * "aborted" and is never stacked with a second native check until it settles, expires, or is forgotten
 * after sync_current_document.
 */
export class DrcRuns {
    private runs = new Map<string, Run>();
    private readonly check: () => Promise<unknown>;
    private readonly currentDocument: () => Promise<string | undefined>;
    private readonly now: () => number;
    private readonly delay: NonNullable<DrcRunsOptions['delay']>;
    private readonly hangMs: number;
    private readonly expireMs: number;
    private readonly resultTtlMs: number;

    constructor(options: DrcRunsOptions = {}) {
        this.check = options.check ?? (() => eda.pcb_Drc.check(true, false, true));
        this.currentDocument = options.currentDocument
            ?? (() => eda.dmt_SelectControl.getCurrentDocumentInfo().then(info => info?.uuid, () => undefined));
        this.now = options.now ?? Date.now;
        this.delay = options.delay ?? defaultDelay;
        this.hangMs = options.hangMs ?? DRC_HANG_MS;
        this.expireMs = options.expireMs ?? DRC_EXPIRE_MS;
        this.resultTtlMs = options.resultTtlMs ?? DRC_RESULT_TTL_MS;
    }

    /** Wait up to `waitMs` for this document's run (joining or starting one) and report its state. */
    async collect(doc: string, waitMs: number): Promise<DrcCollectResult> {
        const run = this.current(doc) ?? this.start(doc);
        if (!run.settled && this.elapsed(run) < this.hangMs) {
            const budget = Math.max(0, Math.min(waitMs, this.hangMs - this.elapsed(run)));
            const timer = this.delay(budget);
            try {
                await Promise.race([run.done, timer.promise]);
            } finally {
                timer.cancel();
            }
        }
        return this.report(run);
    }

    /**
     * Awaiting form for callers that need a result made after their own edits (routing verification).
     * It waits for a run already in flight to settle rather than stacking a second native check, then
     * starts a fresh one. A run that looks hung is refused with the recovery hint.
     */
    async runFresh(doc: string): Promise<unknown[]> {
        const previous = this.current(doc);
        if (previous && !previous.settled) {
            if (this.elapsed(previous) >= this.hangMs) throw new Error(DRC_HUNG_HINT);
            await previous.done;
        }
        this.runs.delete(doc);
        const run = this.start(doc);
        run.collected = true;
        // If this caller stops waiting (routing has its own DRC timeout), a later check_pcb_drc joins this
        // run instead of stacking a second native check, and its result says an earlier call started it.
        run.joined = true;
        await run.done;
        const settled = run.settled!;
        if (settled.aborted) throw new Error(`${settled.aborted} ${DRC_HUNG_HINT}`);
        if (settled.error !== undefined) throw settled.error;
        return settled.result!;
    }

    /** Drop what is known about this document, e.g. after sync_current_document closed and reopened it. */
    forget(doc: string | undefined) {
        if (doc) this.runs.delete(doc);
    }

    clear() {
        this.runs.clear();
    }

    private current(doc: string) {
        const run = this.runs.get(doc);
        if (!run) return undefined;
        const stale = run.settled
            ? run.collected || this.now() - run.settled.at >= this.resultTtlMs
            : this.elapsed(run) >= this.expireMs;
        if (!stale) return run;
        this.runs.delete(doc);
        return undefined;
    }

    private start(doc: string): Run {
        const run: Run = { doc, startedAt: this.now(), collected: false, joined: false, done: Promise.resolve() };
        const settle = async (outcome: Omit<NonNullable<Run['settled']>, 'at' | 'activeDocument'>) => {
            const activeDocument = await this.currentDocument().catch(() => undefined);
            run.settled = { at: this.now(), activeDocument, ...outcome };
        };
        // Every outcome is recorded here, so a rejection after the reply was sent is never unhandled.
        run.done = Promise.resolve()
            .then(() => this.check())
            .then(
                result => {
                    assertDetailedDrc(result);
                    return settle({ result });
                },
                error => settle(isEditorAbort(error)
                    ? { aborted: abortReason(error) }
                    : { error }),
            )
            .catch(error => settle({ error }));
        this.runs.set(doc, run);
        this.evict();
        return run;
    }

    private report(run: Run): DrcCollectResult {
        const joinedBefore = run.joined;
        run.joined = true;
        const timing = { started_at: new Date(run.startedAt).toISOString(), elapsed_ms: this.elapsed(run) };
        const settled = run.settled;
        if (!settled) {
            // A "running" reply promises that the next call collects this run, also when runFresh started it.
            run.collected = false;
            return this.elapsed(run) >= this.hangMs
                ? { status: 'aborted', ...timing, reason: `EasyEDA DRC has run for ${Math.round(this.elapsed(run) / 1000)} s without finishing. If it is only slow, a later call still collects its result.`, hint: DRC_HUNG_HINT }
                : { status: 'running', ...timing, hint: DRC_RUNNING_HINT };
        }
        run.collected = true;
        const settledTiming = { ...timing, elapsed_ms: settled.at - run.startedAt };
        if (settled.aborted) return { status: 'aborted', ...settledTiming, reason: settled.aborted, hint: DRC_HUNG_HINT };
        if (settled.error !== undefined) throw settled.error;
        return {
            status: 'done',
            ...settledTiming,
            raw: settled.result!,
            finished_at: new Date(settled.at).toISOString(),
            duration_ms: settled.at - run.startedAt,
            ...(joinedBefore ? { started_by_earlier_call: true as const } : {}),
            ...(settled.activeDocument && settled.activeDocument !== run.doc ? {
                warning: `Another document (${settled.activeDocument}) was active when this DRC finished. If the findings look wrong, open the PCB and run check_pcb_drc again.`,
            } : {}),
        };
    }

    private elapsed(run: Run) {
        return (run.settled?.at ?? this.now()) - run.startedAt;
    }

    private evict() {
        while (this.runs.size > MAX_RUNS) {
            const victim = [...this.runs].find(([, run]) => run.settled)?.[0] ?? this.runs.keys().next().value!;
            this.runs.delete(victim);
        }
    }
}

export const drcRuns = new DrcRuns();

/** Wait budget for one request: the requested wait, capped by DRC_MAX_WAIT_MS and the command deadline. */
export function drcWaitMs(requested: unknown, deadlineAt?: unknown, now = Date.now(), marginMs = 5_000) {
    const wait = typeof requested === 'number' && Number.isFinite(requested) && requested >= 0
        ? Math.min(requested, DRC_MAX_WAIT_MS) : DRC_DEFAULT_WAIT_MS;
    return typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)
        ? Math.max(0, Math.min(wait, deadlineAt - now - marginMs)) : wait;
}

const activeDocumentUuid = () => eda.dmt_SelectControl.getCurrentDocumentInfo().then(info => info?.uuid);

/**
 * The post-apply DRC of a routing transaction: one fresh run of the active PCB through the shared runner,
 * so it waits for a check_pcb_drc run in flight instead of stacking a second native check, and refuses a
 * hung run with the recovery hint. Returns the compact categories the routing summary is built from.
 */
export async function routingDrc(limit: number, runs = drcRuns, currentDocument: () => Promise<string | undefined> = activeDocumentUuid) {
    const doc = await currentDocument();
    if (!doc) throw new Error('Open the target PCB document first');
    return summarizeDrc(await runs.runFresh(doc), limit);
}

/** The check-pcb-drc command: validate the view, collect this PCB's run, and shape the reply. */
export async function checkPcbDrcCommand(body: Record<string, unknown>, deadlineAt?: unknown, runs = drcRuns) {
    const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) && body.limit > 0 ? Math.floor(body.limit) : 24;
    const view = { bbox: readDrcBbox(body.bbox) };
    const document = await eda.dmt_SelectControl.getCurrentDocumentInfo();
    if (!document?.uuid) throw new Error('Open the target PCB document first');
    const run = await runs.collect(document.uuid, drcWaitMs(body.wait_ms, deadlineAt));
    if (run.status !== 'done') return run;
    const { raw, ...meta } = run;
    return {
        ...meta,
        categories: summarizeDrc(raw, limit, view),
        ...(body.rows === true ? { rows: drcRows(raw, view) } : {}),
    };
}
