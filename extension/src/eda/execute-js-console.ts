import {
    EXECUTE_JS_MAX_LOG_CHARS, EXECUTE_JS_MAX_LOG_ENTRIES,
    type ExecuteJsLogEntry, type ExecuteJsLogLevel,
} from '@copilot/shared/types/execute-js';

const LEVELS: readonly ExecuteJsLogLevel[] = ['log', 'info', 'warn', 'error', 'debug'];
const MAX_ENTRY_CHARS = 4 * 1024;
const MAX_DEPTH = 3;
const MAX_KEYS = 50;

function safe<T>(action: () => T, fallback: T): T {
    try { return action(); } catch { return fallback; }
}

function describeError(error: Error): string {
    const name = safe(() => String(error.name), 'Error');
    const message = safe(() => String(error.message), '');
    return message ? `${name}: ${message}` : name;
}

/** Bounded, never-throwing text for one console argument (getters, cycles, proxies, BigInt). */
export function formatLogValue(value: unknown, budget = MAX_ENTRY_CHARS): string {
    const seen = new WeakSet<object>();
    let remaining = budget;
    const visit = (item: unknown, depth: number): string => {
        if (remaining <= 0) return '…';
        switch (typeof item) {
            case 'string': return depth === 0 ? item : JSON.stringify(item);
            case 'number': case 'boolean': case 'undefined': return String(item);
            case 'bigint': return `${item}n`;
            case 'symbol': return safe(() => item.toString(), 'Symbol()');
            case 'function': return `[Function ${safe(() => item.name, '') || '(anonymous)'}]`;
        }
        if (item === null) return 'null';
        const object = item as object;
        if (seen.has(object)) return '[Circular]';
        if (safe(() => object instanceof Error, false)) return describeError(object as Error);
        if (safe(() => object instanceof Date, false)) return safe(() => (object as Date).toISOString(), 'Invalid Date');
        if (depth >= MAX_DEPTH) return Array.isArray(object) ? '[Array]' : '[Object]';
        seen.add(object);
        try {
            const keys = safe(() => Reflect.ownKeys(object).filter(key => typeof key === 'string'), null as (string | symbol)[] | null);
            if (!keys) return '[Unreadable object]';
            const isArray = safe(() => Array.isArray(object), false);
            const parts: string[] = [];
            for (const key of keys.slice(0, MAX_KEYS)) {
                if (isArray && key === 'length') continue;
                if (remaining <= 0) break;
                let text: string;
                try { text = visit((object as Record<string, unknown>)[key as string], depth + 1); }
                catch (error) { text = `[Thrown: ${safe(() => error instanceof Error ? describeError(error) : String(error), 'unprintable')}]`; }
                const part = isArray && /^\d+$/.test(key as string) ? text : `${JSON.stringify(key)}:${text}`;
                remaining -= part.length + 1;
                parts.push(part);
            }
            if (keys.length > MAX_KEYS || remaining <= 0) parts.push('…');
            return isArray ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
        } finally {
            seen.delete(object);
        }
    };
    const text = safe(() => visit(value, 0), '[Unprintable value]');
    return text.length > budget ? `${text.slice(0, budget)}…` : text;
}

export type LogCapture = {
    /** Passed to the script as its `console` binding. */
    console: Record<string, unknown>;
    entries: ExecuteJsLogEntry[];
    omitted(): number;
    /** Wire fields, omitted when nothing was logged. */
    snapshot(): { logs?: ExecuteJsLogEntry[]; logsOmitted?: number };
};

/** A per-run console that records entries and still forwards to the real console. The global is never patched. */
export function createLogCapture(target: Console | undefined = globalThis.console): LogCapture {
    const entries: ExecuteJsLogEntry[] = [];
    let chars = 0;
    let omitted = 0;
    const record = (level: ExecuteJsLogLevel, args: unknown[]) => {
        if (entries.length >= EXECUTE_JS_MAX_LOG_ENTRIES || chars >= EXECUTE_JS_MAX_LOG_CHARS) {
            omitted++;
            return;
        }
        const budget = Math.min(MAX_ENTRY_CHARS, EXECUTE_JS_MAX_LOG_CHARS - chars);
        let text = args.map(arg => formatLogValue(arg, budget)).join(' ');
        if (text.length > budget) text = `${text.slice(0, budget)}…`;
        chars += text.length;
        entries.push({ level, text });
    };
    const scoped: Record<string, unknown> = Object.create(safe(() => target ?? null, null));
    for (const level of LEVELS) {
        scoped[level] = (...args: unknown[]) => {
            record(level, args);
            try { (target as unknown as Record<string, (...items: unknown[]) => void> | undefined)?.[level]?.(...args); }
            catch { /* Forwarding is best effort. */ }
        };
    }
    return {
        console: scoped,
        entries,
        omitted: () => omitted,
        snapshot: () => ({
            ...(entries.length ? { logs: entries.slice() } : {}),
            ...(omitted ? { logsOmitted: omitted } : {}),
        }),
    };
}
