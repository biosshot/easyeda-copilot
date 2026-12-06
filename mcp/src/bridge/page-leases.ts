/**
 * Page leases: cooperative, broker-held write locks on one EasyEDA document.
 *
 * The owner broker keeps the table, so every MCP process and SDK session that shares the
 * broker sees the same leases. Reads are never blocked; mutating bridge events aimed at a
 * document leased by another client are refused with a `page_locked` error.
 */

export const PAGE_LEASE_FEATURE = 'page-leases';
export const PAGE_LEASE_DEFAULT_TTL_MS = 600_000;
export const PAGE_LEASE_MAX_TTL_MS = 3_600_000;
export const PAGE_LEASE_MAX_REASON_LENGTH = 500;

/** Bridge events that change a document. Everything else (reads, checkpoint saves, open/save/sync, create) passes. */
export const MUTATING_EVENTS: ReadonlySet<string> = new Set([
    'execute-js',
    'assemble-circuit',
    'beautify-current-page',
    'annotate-designators',
    'edit-schematic',
    'edit-pcb',
    'assemble-board',
    'apply-routing-result',
    'import-pcb-changes',
    'checkpoint-restore',
    'delete-doc',
    'modify-name',
]);

/** Events that may change every page of the project, so any other client's lease on the instance blocks them. */
const INSTANCE_WIDE_EVENTS: ReadonlySet<string> = new Set(['annotate-designators']);
/** MCP tools whose pre-check must use the instance-wide rule. */
export const INSTANCE_WIDE_TOOLS: ReadonlySet<string> = new Set(['annotate_designators']);
/** Events whose affected document is named in `body.uuid` rather than the active tab. */
const NAMED_DOCUMENT_EVENTS: ReadonlySet<string> = new Set(['delete-doc', 'modify-name']);

export type PageLeaseHolder = { clientId: string; clientName?: string };

export type PageLease = {
    instanceId: string;
    documentUuid: string;
    holder: PageLeaseHolder;
    reason: string;
    acquiredAt: number;
    expiresAt: number;
};

/** Wire/tool shape of a lease. */
export type PageLeaseInfo = {
    instance_id: string;
    document_uuid: string;
    locked_by: { client_id: string; client_name?: string };
    reason: string;
    acquired_at: string;
    expires_at: string;
    expires_in_s: number;
    mine?: boolean;
};

export type PageLockedPayload = {
    error: 'page_locked';
    document_uuid: string;
    instance_id: string;
    locked_by: { client_id: string; client_name?: string };
    reason: string;
    expires_at: string;
    message: string;
};

export function pageLeaseKey(instanceId: string, documentUuid: string) {
    return `document:${instanceId}:${documentUuid}`;
}

export function pageLeaseInfo(lease: PageLease, now = Date.now(), selfClientId?: string): PageLeaseInfo {
    return {
        instance_id: lease.instanceId,
        document_uuid: lease.documentUuid,
        locked_by: {
            client_id: lease.holder.clientId,
            ...(lease.holder.clientName ? { client_name: lease.holder.clientName } : {}),
        },
        reason: lease.reason,
        acquired_at: new Date(lease.acquiredAt).toISOString(),
        expires_at: new Date(lease.expiresAt).toISOString(),
        expires_in_s: Math.max(0, Math.ceil((lease.expiresAt - now) / 1000)),
        ...(selfClientId === undefined ? {} : { mine: lease.holder.clientId === selfClientId }),
    };
}

/**
 * Refusal for a mutation of a leased page. The message is the JSON payload itself, so the
 * plain-string error channel between broker and proxy (and older proxies) keeps it intact.
 */
export class PageLockedError extends Error {
    readonly code = 'page_locked';
    constructor(readonly payload: PageLockedPayload) {
        super(JSON.stringify(payload));
        this.name = 'PageLockedError';
    }

    static fromLease(lease: PageLease) {
        const label = lease.holder.clientName ? `${lease.holder.clientName} (${lease.holder.clientId})` : lease.holder.clientId;
        return new PageLockedError({
            error: 'page_locked',
            document_uuid: lease.documentUuid,
            instance_id: lease.instanceId,
            locked_by: pageLeaseInfo(lease).locked_by,
            reason: lease.reason,
            expires_at: new Date(lease.expiresAt).toISOString(),
            message: `Document is leased by ${label}. Reads are allowed; mutations are refused until it calls unlock_page, disconnects, or the lease expires.`,
        });
    }
}

/** Recognise a page_locked refusal, including one that crossed the broker as a plain message string. */
export function asPageLockedError(error: unknown): PageLockedError | undefined {
    if (error instanceof PageLockedError) return error;
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
    if (!message || !message.startsWith('{"error":"page_locked"')) return undefined;
    try {
        const payload = JSON.parse(message) as PageLockedPayload;
        return payload?.error === 'page_locked' ? new PageLockedError(payload) : undefined;
    } catch {
        return undefined;
    }
}

export function pageLockedToolResult(error: PageLockedError) {
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(error.payload) }] };
}

/**
 * Which document a mutating event affects.
 * - `pinned`: the request already names its document (managed operations, delete/rename by UUID).
 * - `active`: the extension acts on the active tab; the broker must ask which one it is.
 * - `instance`: the event may touch every page of the instance.
 * - `none`: not a document mutation (reads, or project-level actions such as renaming a board).
 */
export function requestDocumentScope(event: string, body: Record<string, unknown>):
    | { kind: 'none' }
    | { kind: 'instance' }
    | { kind: 'pinned'; documentUuid: string }
    | { kind: 'active' } {
    if (!MUTATING_EVENTS.has(event)) return { kind: 'none' };
    if (INSTANCE_WIDE_EVENTS.has(event)) return { kind: 'instance' };
    if (NAMED_DOCUMENT_EVENTS.has(event)) {
        return typeof body.uuid === 'string' && body.uuid ? { kind: 'pinned', documentUuid: body.uuid } : { kind: 'none' };
    }
    const pinned = body.__easyedaCopilotDocumentUuid;
    if (typeof pinned === 'string' && pinned) return { kind: 'pinned', documentUuid: pinned };
    return { kind: 'active' };
}

type StoredLease = PageLease & { token: unknown };

/** In-memory lease table. `token` identifies the connection that must stay alive for the lease to live. */
export class PageLeaseTable {
    readonly #leases = new Map<string, StoredLease>();

    constructor(private readonly now: () => number = Date.now) { }

    get size() {
        this.#prune();
        return this.#leases.size;
    }

    lock(request: {
        instanceId: string;
        documentUuid: string;
        ttlMs: number;
        reason: string;
        holder: PageLeaseHolder;
        token: unknown;
    }): PageLease {
        this.#prune();
        const key = pageLeaseKey(request.instanceId, request.documentUuid);
        const existing = this.#leases.get(key);
        if (existing && existing.holder.clientId !== request.holder.clientId) throw PageLockedError.fromLease(existing);
        const now = this.now();
        const lease: StoredLease = {
            instanceId: request.instanceId,
            documentUuid: request.documentUuid,
            holder: { ...request.holder, clientName: request.holder.clientName ?? existing?.holder.clientName },
            reason: request.reason,
            acquiredAt: existing?.acquiredAt ?? now,
            expiresAt: now + clampLeaseTtlMs(request.ttlMs),
            token: request.token,
        };
        this.#leases.set(key, lease);
        return publicLease(lease);
    }

    /** Release a lease held by `clientId`. Another client's lease is reported, never released. */
    unlock(instanceId: string, documentUuid: string, clientId: string): { released: boolean } {
        this.#prune();
        const key = pageLeaseKey(instanceId, documentUuid);
        const existing = this.#leases.get(key);
        if (!existing) return { released: false };
        if (existing.holder.clientId !== clientId) throw PageLockedError.fromLease(existing);
        this.#leases.delete(key);
        return { released: true };
    }

    /** Drop every lease that depends on one connection (a proxy socket, or the owner's own MCP client). */
    releaseToken(token: unknown) {
        let released = 0;
        for (const [key, lease] of this.#leases) {
            if (lease.token !== token) continue;
            this.#leases.delete(key);
            released++;
        }
        return released;
    }

    list(): PageLease[] {
        this.#prune();
        return [...this.#leases.values()].map(publicLease).sort((left, right) => left.acquiredAt - right.acquiredAt);
    }

    /** The lease of another client that blocks `clientId` from mutating the document (or, without a document, the instance). */
    blocking(instanceId: string, documentUuid: string | undefined, clientId: string): PageLease | undefined {
        this.#prune();
        if (documentUuid !== undefined) {
            const lease = this.#leases.get(pageLeaseKey(instanceId, documentUuid));
            return lease && lease.holder.clientId !== clientId ? publicLease(lease) : undefined;
        }
        for (const lease of this.#leases.values()) {
            if (lease.instanceId === instanceId && lease.holder.clientId !== clientId) return publicLease(lease);
        }
        return undefined;
    }

    #prune() {
        const now = this.now();
        for (const [key, lease] of this.#leases) {
            if (lease.expiresAt <= now) this.#leases.delete(key);
        }
    }
}

export function clampLeaseTtlMs(ttlMs: number) {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return PAGE_LEASE_DEFAULT_TTL_MS;
    return Math.min(Math.floor(ttlMs), PAGE_LEASE_MAX_TTL_MS);
}

function publicLease(lease: StoredLease): PageLease {
    return {
        instanceId: lease.instanceId,
        documentUuid: lease.documentUuid,
        holder: { ...lease.holder },
        reason: lease.reason,
        acquiredAt: lease.acquiredAt,
        expiresAt: lease.expiresAt,
    };
}

export function leaseFromInfo(info: PageLeaseInfo): PageLease {
    return {
        instanceId: info.instance_id,
        documentUuid: info.document_uuid,
        holder: { clientId: info.locked_by.client_id, clientName: info.locked_by.client_name },
        reason: info.reason,
        acquiredAt: Date.parse(info.acquired_at),
        expiresAt: Date.parse(info.expires_at),
    };
}
