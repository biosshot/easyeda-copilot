import { abortable, currentSignal, currentTarget } from '../operations/cancellation';
import { documentRequestBody } from '../operations/document-target';
import { commandTimeoutMs, TIMEOUT_POLICY } from '@copilot/shared/timeout-policy';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { EXECUTE_JS_MAX_WIRE_BYTES } from '@copilot/shared/types/execute-js';
import {
    asPageLockedError,
    leaseFromInfo,
    MUTATING_EVENTS,
    PAGE_LEASE_FEATURE,
    pageLeaseInfo,
    pageLeaseKey,
    PageLeaseTable,
    PageLockedError,
    requestDocumentScope,
    type PageLeaseHolder,
    type PageLeaseInfo,
} from './page-leases';

type WsMessage = {
    event: string;
    body: string;
};

export type EasyEdaInstance = {
    instanceId: string;
    projectName: string;
    extensionVersion?: string;
    edaEdition?: 'easyeda' | 'jlceda';
    connectedAt: number;
    lastSeenAt: number;
};

export type Bridge = {
    requestEasyEda(event: string, body?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown>;
    listEasyEdaInstances(): Promise<EasyEdaInstance[]>;
    selectEasyEdaInstance(instanceId: string): Promise<EasyEdaInstance>;
    getSelectedEasyEdaInstance(): Promise<EasyEdaInstance | undefined>;
    getSelectedEasyEdaInstanceId?(): string | undefined;
    /** Per-MCP-process default document for tools that accept document_uuid. null clears it. */
    pinDocument?(documentUuid: string | null): void;
    getPinnedDocumentUuid?(): string | undefined;
    getVersionWarning(mcpVersion: string): Promise<string | undefined>;
    enterBrokerOnlyMode(): boolean;
    close(): Promise<void>;
    /** Page leases (optional so partial test bridges and older embedders keep working). */
    getClientId?(): string;
    lockPage?(request: PageLockRequest): Promise<PageLeaseInfo>;
    unlockPage?(target: { instanceId: string; documentUuid: string }): Promise<{ released: boolean }>;
    listPageLocks?(): Promise<PageLeaseInfo[]>;
    /** Throw PageLockedError when another client leases the target document (or, instance-wide, any page). */
    assertDocumentWritable?(target: { instanceId: string; documentUuid?: string }, options?: { instanceWide?: boolean }): Promise<void>;
};

export type PageLockRequest = {
    instanceId: string;
    documentUuid: string;
    ttlMs: number;
    reason: string;
    clientName?: string;
};

type PendingRequest = {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    deadlineAt: number;
    targetInstanceId?: string;
    clientId?: string;
    queueNote?: string;
};

type EasyEdaClient = EasyEdaInstance & {
    socket: WebSocket;
};

type SocketRole = 'unknown' | 'easyeda' | 'proxy';

const ROLE = Symbol('easyeda-copilot-bridge-role');
const INSTANCE_ID = Symbol('easyeda-copilot-easyeda-instance-id');
const CLIENT_ID = Symbol('easyeda-copilot-proxy-client-id');
/** Lease token for the owner process's own MCP client, which never uses a socket. */
const SELF_LEASES = Symbol('easyeda-copilot-owner-leases');

type RoleSocket = WebSocket & {
    [ROLE]?: SocketRole;
    [INSTANCE_ID]?: string;
    [CLIENT_ID]?: string;
};

/** Approximate queue position, known only to the broker: requests already waiting for the same window. */
function brokerQueueNote(ahead: number, fromOthers: number) {
    if (ahead <= 0) return '';
    return ` [broker: ${ahead} earlier request(s) to this EasyEDA instance were still pending when this one was sent; ${fromOthers} from other MCP clients]`;
}

function parseBody<T = Record<string, unknown>>(message: WsMessage): T {
    return message.body ? JSON.parse(message.body) as T : {} as T;
}

function sendWs(socket: WebSocket, message: WsMessage) {
    if (socket.readyState !== WebSocket.OPEN) {
        throw new Error(`WebSocket is not open: readyState=${socket.readyState}`);
    }
    socket.send(JSON.stringify(message));
}

function trySendWs(socket: WebSocket, message: WsMessage) {
    try {
        sendWs(socket, message);
        return true;
    } catch {
        return false;
    }
}

function toError(error: unknown) {
    return error instanceof Error ? error : new Error(error ? String(error) : 'Unknown bridge error');
}

function delay(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function electionDelayMs() {
    return 100 + Math.floor(Math.random() * 901);
}

const RECOVERY_WAIT_MS = Number(process.env.EASYEDA_COPILOT_MCP_RECOVERY_WAIT_MS || 10_000);
const RECOVERY_POLL_MS = 500;
const RECOVERY_PROBE_TIMEOUT_MS = 1_000;
const EASYEDA_STALE_TIMEOUT_MS = 60_000;
const SOCKET_ROLE_TIMEOUT_MS = 5_000;
const MAX_PENDING_REQUESTS = 64;
const PROXY_HEARTBEAT_INTERVAL_MS = 10_000;
const PROXY_HEARTBEAT_MAX_MISSES = 3;
const PROXY_HANDSHAKE_TIMEOUT_MS = 2_000;
const BRIDGE_DEADLINE_FIELD = '__easyedaCopilotDeadlineAt';
const configuredBrokerIdleMs = Number(process.env.EASYEDA_COPILOT_MCP_BROKER_IDLE_MS ?? 60_000);
const BROKER_IDLE_TIMEOUT_MS = Number.isFinite(configuredBrokerIdleMs) && configuredBrokerIdleMs >= 0
    ? configuredBrokerIdleMs
    : 60_000;

class OwnerBroker {
    private readonly proxyCancellations = new WeakMap<WebSocket, Map<string, AbortController>>();
    private readonly easyEdaClients = new Map<string, EasyEdaClient>();
    private readonly pendingEasyEdaRequests = new Map<string, PendingRequest>();
    private readonly sockets = new Set<RoleSocket>();
    private readonly roleTimers = new Map<RoleSocket, ReturnType<typeof setTimeout>>();
    private readonly staleTimer: ReturnType<typeof setInterval>;
    private brokerOnly = false;
    private brokerIdleTimer?: ReturnType<typeof setTimeout>;
    private onBrokerIdle?: () => void;
    private readonly leases = new PageLeaseTable();

    constructor(private readonly server: WebSocketServer, private readonly selfClientId: string = randomUUID()) {
        this.server.on('connection', socket => this.handleConnection(socket as RoleSocket));
        this.staleTimer = setInterval(() => this.removeStaleEasyEdaClients(), 10_000);
    }

    async close() {
        clearInterval(this.staleTimer);
        this.clearBrokerIdleTimer();
        this.onBrokerIdle = undefined;
        for (const pending of this.pendingEasyEdaRequests.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error('EasyEDA bridge owner closed.'));
        }
        this.pendingEasyEdaRequests.clear();
        for (const timer of this.roleTimers.values()) clearTimeout(timer);
        this.roleTimers.clear();
        for (const socket of this.sockets) {
            socket.terminate();
        }
        this.sockets.clear();
        this.easyEdaClients.clear();
        this.leases.releaseToken(SELF_LEASES);

        await new Promise<void>(resolve => {
            try {
                this.server.close(() => resolve());
            } catch {
                resolve();
            }
        });
    }

    listEasyEdaInstances() {
        return [...this.easyEdaClients.values()].map(client => ({
            instanceId: client.instanceId,
            projectName: client.projectName,
            extensionVersion: client.extensionVersion,
            edaEdition: client.edaEdition,
            connectedAt: client.connectedAt,
            lastSeenAt: client.lastSeenAt,
        }));
    }

    enterBrokerOnlyMode(onIdle: () => void) {
        if (this.easyEdaClients.size === 0) return false;
        // The owner's MCP client is gone; its leases must not outlive it while the broker keeps serving proxies.
        this.leases.releaseToken(SELF_LEASES);
        this.brokerOnly = true;
        this.onBrokerIdle = onIdle;
        this.clearBrokerIdleTimer();
        return true;
    }

    requestEasyEda(
        event: string,
        body: Record<string, unknown> = {},
        timeoutMs = commandTimeoutMs(event),
        targetInstanceId?: string,
        signal?: AbortSignal,
        clientId = this.selfClientId,
    ) {
        // Without leases (or for reads) this is the unchanged, synchronous send path.
        if (MUTATING_EVENTS.has(event) && this.leases.size > 0) {
            return this.guardedRequest(event, body, timeoutMs, targetInstanceId, signal, clientId);
        }
        return this.sendEasyEda(event, body, timeoutMs, targetInstanceId, signal, clientId);
    }

    /** Refuse a mutation of a document leased by another client before it reaches the editor queue. */
    private async guardedRequest(
        event: string,
        body: Record<string, unknown>,
        timeoutMs: number,
        targetInstanceId: string | undefined,
        signal: AbortSignal | undefined,
        clientId: string,
    ) {
        signal?.throwIfAborted();
        const instanceId = this.resolveEasyEdaClient(targetInstanceId).instanceId;
        const scope = requestDocumentScope(event, body);
        if (scope.kind === 'instance' || scope.kind === 'pinned') {
            const lease = this.leases.blocking(instanceId, scope.kind === 'pinned' ? scope.documentUuid : undefined, clientId);
            if (lease) throw PageLockedError.fromLease(lease);
        } else if (scope.kind === 'active' && this.leases.blocking(instanceId, undefined, clientId)) {
            // The command acts on the active tab. Ask which one, then pin it so a tab switch in between is rejected.
            const startedAt = Date.now();
            let documentUuid: unknown;
            try {
                const target = await this.sendEasyEda('get-command-target', {}, Math.min(timeoutMs, commandTimeoutMs('get-command-target')), instanceId, signal, clientId) as { documentUuid?: unknown } | undefined;
                documentUuid = target?.documentUuid;
            } catch (error) {
                signal?.throwIfAborted();
                throw new Error(`Mutation refused: another MCP client holds a page lease on this EasyEDA instance and the target document could not be resolved (${toError(error).message}).`);
            }
            if (typeof documentUuid !== 'string' || !documentUuid) {
                throw new Error('Mutation refused: another MCP client holds a page lease on this EasyEDA instance and the target document could not be resolved.');
            }
            const lease = this.leases.blocking(instanceId, documentUuid, clientId);
            if (lease) throw PageLockedError.fromLease(lease);
            body = { ...body, __easyedaCopilotDocumentUuid: documentUuid };
            timeoutMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
        }
        return this.sendEasyEda(event, body, timeoutMs, instanceId, signal, clientId);
    }

    lockPage(request: PageLockRequest, holder: PageLeaseHolder, token: unknown = SELF_LEASES) {
        if (typeof request.documentUuid !== 'string' || !request.documentUuid.trim()) throw new Error('document_uuid is required.');
        if (typeof request.reason !== 'string') throw new Error('reason is required.');
        // A named instance need not be connected right now: leases re-asserted after an owner election arrive before the editor reconnects.
        const instanceId = request.instanceId || this.resolveEasyEdaClient(undefined).instanceId;
        const lease = this.leases.lock({
            instanceId,
            documentUuid: request.documentUuid.trim(),
            ttlMs: request.ttlMs,
            reason: request.reason,
            holder,
            token,
        });
        return pageLeaseInfo(lease, Date.now(), holder.clientId);
    }

    unlockPage(target: { instanceId?: string; documentUuid?: string }, clientId = this.selfClientId) {
        if (typeof target.documentUuid !== 'string' || !target.documentUuid) throw new Error('document_uuid is required.');
        const instanceId = target.instanceId || this.resolveEasyEdaClient(undefined).instanceId;
        return this.leases.unlock(instanceId, target.documentUuid, clientId);
    }

    listPageLocks(clientId = this.selfClientId) {
        const now = Date.now();
        return this.leases.list().map(lease => pageLeaseInfo(lease, now, clientId));
    }

    blockingLease(instanceId: string, documentUuid: string | undefined, clientId = this.selfClientId) {
        return this.leases.blocking(instanceId, documentUuid, clientId);
    }

    private sendEasyEda(event: string, body: Record<string, unknown>, timeoutMs: number, targetInstanceId: string | undefined, signal: AbortSignal | undefined, clientId: string) {
        signal?.throwIfAborted();
        if (this.pendingEasyEdaRequests.size >= MAX_PENDING_REQUESTS) {
            throw new Error(`EasyEDA bridge has too many pending requests (${MAX_PENDING_REQUESTS}).`);
        }

        const client = this.resolveEasyEdaClient(targetInstanceId);
        const id = randomUUID();
        const deadlineAt = Date.now() + timeoutMs;
        let ahead = 0, aheadFromOthers = 0;
        for (const pending of this.pendingEasyEdaRequests.values()) {
            if (pending.targetInstanceId !== client.instanceId) continue;
            ahead++;
            if (pending.clientId !== clientId) aheadFromOthers++;
        }
        const queueNote = brokerQueueNote(ahead, aheadFromOthers);

        const response = new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingEasyEdaRequests.delete(id);
                reject(new Error(`Timeout waiting EasyEDA event: ${event}${queueNote}`));
            }, timeoutMs);

            this.pendingEasyEdaRequests.set(id, {
                resolve,
                reject,
                timer,
                deadlineAt,
                targetInstanceId: client.instanceId,
                clientId,
                queueNote,
            });
        });

        try {
            sendWs(client.socket, {
                event,
                body: JSON.stringify({ ...body, id, [BRIDGE_DEADLINE_FIELD]: deadlineAt }),
            });
        } catch (error) {
            const pending = this.pendingEasyEdaRequests.get(id);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingEasyEdaRequests.delete(id);
                pending.reject(toError(error));
            }
        }

        return abortable(response, signal, () => {
            const pending = this.pendingEasyEdaRequests.get(id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pendingEasyEdaRequests.delete(id);
            trySendWs(client.socket, { event: 'cancel-command', body: JSON.stringify({ id }) });
            pending.reject(toError(signal?.reason ?? 'Request cancelled'));
        });
    }

    private handleConnection(socket: RoleSocket) {
        this.sockets.add(socket);
        socket[ROLE] = 'unknown';
        this.roleTimers.set(socket, setTimeout(() => {
            if (socket[ROLE] === 'unknown') socket.close(1008, 'Bridge handshake timed out.');
        }, SOCKET_ROLE_TIMEOUT_MS));

        sendWs(socket, {
            event: 'connected',
            body: JSON.stringify({ ok: true }),
        });

        socket.on('message', data => {
            try {
                const raw = typeof data === 'string' ? data : data.toString();
                this.handleMessage(socket, JSON.parse(raw) as WsMessage);
            } catch {
                socket.close();
            }
        });

        socket.on('close', () => {
            this.clearRoleTimer(socket);
            this.sockets.delete(socket);
            this.removeSocket(socket);
            this.leases.releaseToken(socket);
        });
        socket.on('error', () => {
            this.clearRoleTimer(socket);
            this.removeSocket(socket);
            this.leases.releaseToken(socket);
            socket.terminate();
        });
    }

    private handleMessage(socket: RoleSocket, message: WsMessage) {
        if (message.event === 'ping') {
            this.touchEasyEdaSocket(socket);
            sendWs(socket, {
                event: 'pong',
                body: message.body || JSON.stringify({ ok: true }),
            });
            return;
        }

        if (message.event === 'easyeda:hello') {
            if (socket[ROLE] === 'proxy') {
                socket.close(1008, 'Bridge role cannot be changed.');
                return;
            }
            this.registerEasyEdaClient(socket, parseBody(message));
            return;
        }

        if (message.event === 'proxy:hello') {
            if (socket[ROLE] === 'easyeda') {
                socket.close(1008, 'Bridge role cannot be changed.');
                return;
            }
            socket[ROLE] = 'proxy';
            const hello = parseBody<{ clientId?: unknown }>(message);
            // Older proxies send no client ID; each such connection is its own anonymous client.
            socket[CLIENT_ID] ??= typeof hello.clientId === 'string' && hello.clientId.trim()
                ? hello.clientId.trim().slice(0, 200)
                : `anonymous-${randomUUID()}`;
            this.clearRoleTimer(socket);
            sendWs(socket, {
                event: 'proxy:hello:result',
                body: JSON.stringify({ ok: true, features: [PAGE_LEASE_FEATURE] }),
            });
            return;
        }

        if (socket[ROLE] === 'proxy') {
            this.handleProxyMessage(socket, message);
            return;
        }

        if (socket[ROLE] === 'easyeda') {
            this.handleEasyEdaMessage(socket, message);
            return;
        }

        socket.close(1008, 'Bridge handshake required.');
    }

    private registerEasyEdaClient(socket: RoleSocket, body: unknown) {
        if (!body || typeof body !== 'object') return;
        const value = body as Record<string, unknown>;
        const instanceId = typeof value.instanceId === 'string' && value.instanceId.trim()
            ? value.instanceId.trim()
            : randomUUID();
        const projectName = typeof value.projectName === 'string' && value.projectName.trim()
            ? value.projectName.trim()
            : 'Untitled EasyEDA project';
        const extensionVersion = typeof value.extensionVersion === 'string' && value.extensionVersion.trim()
            ? value.extensionVersion.trim()
            : undefined;
        const edaEdition = value.edaEdition === 'jlceda' ? 'jlceda' : 'easyeda';

        const previousInstanceId = socket[INSTANCE_ID];
        if (previousInstanceId && previousInstanceId !== instanceId) {
            const previous = this.easyEdaClients.get(previousInstanceId);
            if (previous?.socket === socket) {
                this.easyEdaClients.delete(previousInstanceId);
                this.rejectPendingForInstance(previousInstanceId, 'EasyEDA instance identity changed.');
            }
        }

        const existing = this.easyEdaClients.get(instanceId);
        if (existing && existing.socket !== socket) {
            existing.socket.close();
            this.rejectPendingForInstance(instanceId, 'EasyEDA instance reconnected.');
        }

        const now = Date.now();
        socket[ROLE] = 'easyeda';
        socket[INSTANCE_ID] = instanceId;
        this.clearRoleTimer(socket);
        this.clearBrokerIdleTimer();
        this.easyEdaClients.set(instanceId, {
            instanceId,
            projectName,
            extensionVersion,
            edaEdition,
            socket,
            connectedAt: existing?.connectedAt ?? now,
            lastSeenAt: now,
        });
    }

    private handleProxyMessage(socket: RoleSocket, message: WsMessage) {
        const body = parseBody<{
            id?: string;
            event?: string;
            body?: Record<string, unknown>;
            targetInstanceId?: string;
            timeoutMs?: number;
            instanceId?: string;
            documentUuid?: string;
            ttlMs?: number;
            reason?: string;
            clientName?: string;
        }>(message);
        const clientId = socket[CLIENT_ID] ?? `anonymous-${randomUUID()}`;
        socket[CLIENT_ID] = clientId;
        const id = typeof body.id === 'string' ? body.id : undefined;
        if (!id) return;

        const reply = (ok: boolean, result?: unknown, error?: unknown) => {
            return trySendWs(socket, {
                event: 'proxy:response',
                body: JSON.stringify({
                    id,
                    ok,
                    result,
                    error: error instanceof Error ? error.message : error ? String(error) : undefined,
                }),
            });
        };

        if (message.event === 'proxy:cancel') {
            this.proxyCancellations.get(socket)?.get(id)?.abort(new Error('Request cancelled'));
            return;
        }

        if (message.event === 'proxy:list-easyeda-instances') {
            reply(true, this.listEasyEdaInstances());
            return;
        }

        if (message.event === 'proxy:lock-page' || message.event === 'proxy:unlock-page' || message.event === 'proxy:list-page-locks') {
            try {
                if (message.event === 'proxy:list-page-locks') reply(true, this.listPageLocks(clientId));
                else if (message.event === 'proxy:unlock-page') reply(true, this.unlockPage(body, clientId));
                else {
                    const clientName = typeof body.clientName === 'string' && body.clientName.trim() ? body.clientName.trim().slice(0, 200) : undefined;
                    reply(true, this.lockPage({
                        instanceId: typeof body.instanceId === 'string' ? body.instanceId : '',
                        documentUuid: typeof body.documentUuid === 'string' ? body.documentUuid : '',
                        ttlMs: typeof body.ttlMs === 'number' ? body.ttlMs : NaN,
                        reason: typeof body.reason === 'string' ? body.reason : '',
                    }, { clientId, clientName }, socket));
                }
            } catch (error) {
                reply(false, undefined, error);
            }
            return;
        }

        if (message.event === 'proxy:request-easyeda') {
            if (typeof body.event !== 'string') {
                reply(false, undefined, 'Missing EasyEDA event.');
                return;
            }

            let cancellations = this.proxyCancellations.get(socket);
            if (!cancellations) {
                cancellations = new Map();
                this.proxyCancellations.set(socket, cancellations);
                const owned = cancellations;
                socket.once('close', () => {
                    for (const controller of owned.values()) controller.abort(new Error('Proxy disconnected'));
                    owned.clear();
                });
            }
            const controller = new AbortController();
            cancellations.set(id, controller);
            try {
                void this.requestEasyEda(
                    body.event,
                    body.body && typeof body.body === 'object' ? body.body : {},
                    typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined,
                    body.targetInstanceId,
                    controller.signal,
                    clientId,
                ).then(
                    result => reply(true, result),
                    error => reply(false, undefined, error),
                ).finally(() => cancellations.delete(id)).catch(() => undefined);
            } catch (error) {
                cancellations.delete(id);
                reply(false, undefined, error);
            }
        }
    }

    private handleEasyEdaMessage(socket: RoleSocket, message: WsMessage) {
        this.touchEasyEdaSocket(socket);
        const parsedBody = parseBody<{ id?: string; ok?: boolean; result?: unknown; error?: string }>(message);
        const id = parsedBody?.id;
        if (!id || typeof id !== 'string') return;

        const pending = this.pendingEasyEdaRequests.get(id);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingEasyEdaRequests.delete(id);

        if (parsedBody.ok === false) {
            const error = parsedBody.error || `EasyEDA event failed: ${message.event}`;
            const note = pending.queueNote && /queue is full/i.test(error) ? pending.queueNote : '';
            pending.reject(new Error(error + note));
            return;
        }

        pending.resolve(parsedBody.result);
    }

    private touchEasyEdaSocket(socket: RoleSocket) {
        const instanceId = socket[INSTANCE_ID];
        if (!instanceId) return;
        const client = this.easyEdaClients.get(instanceId);
        if (client?.socket === socket) client.lastSeenAt = Date.now();
    }

    private clearRoleTimer(socket: RoleSocket) {
        const timer = this.roleTimers.get(socket);
        if (timer) clearTimeout(timer);
        this.roleTimers.delete(socket);
    }

    private removeSocket(socket: RoleSocket) {
        if (socket[ROLE] !== 'easyeda') return;
        const instanceId = socket[INSTANCE_ID];
        if (!instanceId) return;
        const client = this.easyEdaClients.get(instanceId);
        if (client?.socket !== socket) return;
        this.easyEdaClients.delete(instanceId);
        this.rejectPendingForInstance(instanceId, 'EasyEDA instance disconnected.');
        this.scheduleBrokerIdleShutdown();
    }

    private removeStaleEasyEdaClients() {
        const now = Date.now();
        const staleBefore = now - EASYEDA_STALE_TIMEOUT_MS;
        for (const client of this.easyEdaClients.values()) {
            if (client.lastSeenAt >= staleBefore) continue;

            const hasActiveRequest = [...this.pendingEasyEdaRequests.values()].some(pending => (
                pending.targetInstanceId === client.instanceId && pending.deadlineAt > now
            ));
            if (hasActiveRequest) continue;

            client.socket.terminate();
            this.easyEdaClients.delete(client.instanceId);
            this.rejectPendingForInstance(client.instanceId, 'EasyEDA instance heartbeat timed out.');
            this.scheduleBrokerIdleShutdown();
        }
    }

    private clearBrokerIdleTimer() {
        if (this.brokerIdleTimer) clearTimeout(this.brokerIdleTimer);
        this.brokerIdleTimer = undefined;
    }

    private scheduleBrokerIdleShutdown() {
        if (!this.brokerOnly || this.easyEdaClients.size > 0 || this.brokerIdleTimer) return;

        this.brokerIdleTimer = setTimeout(() => {
            this.brokerIdleTimer = undefined;
            if (!this.brokerOnly || this.easyEdaClients.size > 0) return;
            const onIdle = this.onBrokerIdle;
            this.onBrokerIdle = undefined;
            onIdle?.();
        }, BROKER_IDLE_TIMEOUT_MS);
    }

    private rejectPendingForInstance(instanceId: string, reason: string) {
        for (const [id, pending] of this.pendingEasyEdaRequests.entries()) {
            if (pending.targetInstanceId !== instanceId) continue;
            clearTimeout(pending.timer);
            this.pendingEasyEdaRequests.delete(id);
            pending.reject(new Error(reason));
        }
    }

    private resolveEasyEdaClient(targetInstanceId?: string) {
        if (targetInstanceId) {
            const client = this.easyEdaClients.get(targetInstanceId);
            if (client) return client;
            throw new Error(`Selected EasyEDA instance is not connected: ${targetInstanceId}`);
        }

        const clients = [...this.easyEdaClients.values()];
        if (clients.length === 0) {
            throw new Error(`EasyEDA MCP interface is not connected.
1. Open EasyEDA Pro.
2. Open a project.
3. Ensure Copilot -> MCP is enabled.`);
        }

        if (clients.length === 1) return clients[0];

        throw new Error([
            'Multiple EasyEDA instances are connected. Call list_easyeda_instances, then select_easyeda_instance.',
            JSON.stringify(this.listEasyEdaInstances()),
        ].join('\n'));
    }
}

/** Client-only transport. Unlike MeshBridge, never opens a server or participates in election. */
export class ProxyBridge {
    private socket?: WebSocket;
    private readonly pendingProxyRequests = new Map<string, PendingRequest>();
    private heartbeatTimer?: ReturnType<typeof setInterval>;
    private awaitingPong = false;
    private missedPongs = 0;
    private disconnected = false;
    private ownerFeatures: string[] = [];
    private handshake?: {
        resolve: () => void;
        reject: (reason: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    };

    private readonly handlePong = () => {
        this.markOwnerAlive();
    };

    constructor(
        private readonly url: string,
        private readonly onDisconnected: () => void = () => undefined,
        /** Stable identity of this client at the owner broker (page leases). */
        readonly clientId: string = randomUUID(),
    ) { }

    async connect() {
        const socket = new WebSocket(this.url, { maxPayload: EXECUTE_JS_MAX_WIRE_BYTES });

        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                socket.close();
                reject(new Error(`Timeout connecting bridge owner: ${this.url}`));
            }, 2_000);

            socket.once('open', () => {
                clearTimeout(timer);
                resolve();
            });
            socket.once('error', error => {
                clearTimeout(timer);
                reject(toError(error));
            });
        });

        this.socket = socket;
        this.disconnected = false;

        socket.on('message', data => {
            try {
                this.markOwnerAlive();
                const raw = typeof data === 'string' ? data : data.toString();
                this.handleMessage(JSON.parse(raw) as WsMessage);
            } catch {
                this.disconnect();
            }
        });
        socket.on('close', () => this.disconnect());
        socket.on('error', () => this.disconnect());

        const handshake = this.waitForHandshake();
        sendWs(socket, {
            event: 'proxy:hello',
            body: JSON.stringify({ ok: true, protocolVersion: 1, clientId: this.clientId }),
        });
        await handshake;
        if (!this.isConnected()) throw new Error('Bridge owner disconnected during handshake.');
        this.startHeartbeat();
    }

    isConnected() {
        return !this.disconnected && this.socket?.readyState === WebSocket.OPEN;
    }

    close() {
        this.disconnected = true;
        this.stopHeartbeat();
        this.rejectHandshake('Bridge owner disconnected.');
        this.rejectPending('Bridge owner disconnected.');
        this.socket?.close();
        this.socket = undefined;
    }

    listEasyEdaInstances(timeoutMs: number = TIMEOUT_POLICY.commandMs) {
        return this.requestOwner<EasyEdaInstance[]>('proxy:list-easyeda-instances', {}, timeoutMs);
    }

    /** Older owners silently drop unknown proxy events, so lease calls are sent only when advertised. */
    supportsPageLeases() {
        return this.ownerFeatures.includes(PAGE_LEASE_FEATURE);
    }

    lockPage(request: PageLockRequest, timeoutMs: number = TIMEOUT_POLICY.commandMs) {
        this.assertPageLeases();
        return this.requestOwner<PageLeaseInfo>('proxy:lock-page', { ...request }, timeoutMs);
    }

    unlockPage(target: { instanceId: string; documentUuid: string }, timeoutMs: number = TIMEOUT_POLICY.commandMs) {
        this.assertPageLeases();
        return this.requestOwner<{ released: boolean }>('proxy:unlock-page', { ...target }, timeoutMs);
    }

    listPageLocks(timeoutMs: number = TIMEOUT_POLICY.commandMs) {
        this.assertPageLeases();
        return this.requestOwner<PageLeaseInfo[]>('proxy:list-page-locks', {}, timeoutMs);
    }

    private assertPageLeases() {
        if (!this.supportsPageLeases()) {
            throw new Error('Page leases are unavailable: the EasyEDA bridge owner is an older EasyEDA Copilot MCP process. Restart all MCP clients on the same version to use lock_page.');
        }
    }

    requestEasyEda(event: string, body: Record<string, unknown> = {}, timeoutMs = commandTimeoutMs(event), targetInstanceId?: string, signal?: AbortSignal) {
        return this.requestOwner('proxy:request-easyeda', {
            event,
            body,
            timeoutMs,
            targetInstanceId,
        }, timeoutMs + TIMEOUT_POLICY.proxyResponseGraceMs, signal);
    }

    private requestOwner<T = unknown>(event: string, body: Record<string, unknown>, timeoutMs: number = TIMEOUT_POLICY.commandMs, signal?: AbortSignal) {
        signal?.throwIfAborted();
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) {
            throw new Error('EasyEDA bridge owner is not connected.');
        }
        if (this.pendingProxyRequests.size >= MAX_PENDING_REQUESTS) {
            throw new Error(`EasyEDA bridge proxy has too many pending requests (${MAX_PENDING_REQUESTS}).`);
        }

        const id = randomUUID();
        const response = new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingProxyRequests.delete(id);
                reject(new Error(`Timeout waiting bridge owner event: ${event}`));
            }, timeoutMs);

            this.pendingProxyRequests.set(id, {
                resolve: value => resolve(value as T),
                reject,
                timer,
                deadlineAt: Date.now() + timeoutMs,
            });
        });

        try {
            sendWs(socket, {
                event,
                body: JSON.stringify({ ...body, id }),
            });
        } catch (error) {
            const pending = this.pendingProxyRequests.get(id);
            if (pending) {
                clearTimeout(pending.timer);
                this.pendingProxyRequests.delete(id);
                pending.reject(toError(error));
            }
        }

        return abortable(response, signal, () => {
            const pending = this.pendingProxyRequests.get(id);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pendingProxyRequests.delete(id);
            trySendWs(socket, { event: 'proxy:cancel', body: JSON.stringify({ id }) });
            pending.reject(toError(signal?.reason ?? 'Request cancelled'));
        });
    }

    private handleMessage(message: WsMessage) {
        if (message.event === 'connected') return;
        if (message.event === 'proxy:hello:result') {
            const body = parseBody<{ ok?: boolean; features?: unknown }>(message);
            this.ownerFeatures = Array.isArray(body.features) ? body.features.filter((item): item is string => typeof item === 'string') : [];
            if (body.ok === true) this.resolveHandshake();
            else this.rejectHandshake('Bridge owner rejected proxy handshake.');
            return;
        }
        if (message.event !== 'proxy:response') return;

        const body = parseBody<{ id?: string; ok?: boolean; result?: unknown; error?: string }>(message);
        const id = body.id;
        if (!id) return;

        const pending = this.pendingProxyRequests.get(id);
        if (!pending) return;

        clearTimeout(pending.timer);
        this.pendingProxyRequests.delete(id);

        if (body.ok === false) {
            pending.reject(asPageLockedError(body.error) ?? new Error(body.error || 'Bridge owner request failed.'));
            return;
        }

        pending.resolve(body.result);
    }

    private waitForHandshake() {
        this.rejectHandshake('Bridge proxy handshake restarted.');
        return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                if (this.handshake?.timer !== timer) return;
                this.handshake = undefined;
                reject(new Error(`Timeout waiting bridge owner handshake: ${this.url}`));
            }, PROXY_HANDSHAKE_TIMEOUT_MS);
            this.handshake = { resolve, reject, timer };
        });
    }

    private resolveHandshake() {
        const handshake = this.handshake;
        if (!handshake) return;
        this.handshake = undefined;
        clearTimeout(handshake.timer);
        handshake.resolve();
    }

    private rejectHandshake(reason: string) {
        const handshake = this.handshake;
        if (!handshake) return;
        this.handshake = undefined;
        clearTimeout(handshake.timer);
        handshake.reject(new Error(reason));
    }

    private startHeartbeat() {
        this.stopHeartbeat();
        const socket = this.socket;
        if (!socket) return;

        socket.on('pong', this.handlePong);

        const ping = () => {
            if (socket !== this.socket || socket.readyState !== WebSocket.OPEN) {
                this.disconnect();
                return;
            }

            if (this.awaitingPong) {
                this.missedPongs++;
                if (this.missedPongs >= PROXY_HEARTBEAT_MAX_MISSES) {
                    this.disconnect();
                    return;
                }
            }

            this.awaitingPong = true;
            try {
                socket.ping();
            } catch {
                this.disconnect();
            }
        };

        ping();
        this.heartbeatTimer = setInterval(ping, PROXY_HEARTBEAT_INTERVAL_MS);
    }

    private stopHeartbeat() {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.socket?.off('pong', this.handlePong);
        this.heartbeatTimer = undefined;
        this.awaitingPong = false;
        this.missedPongs = 0;
    }

    private markOwnerAlive() {
        this.awaitingPong = false;
        this.missedPongs = 0;
    }

    private disconnect() {
        if (this.disconnected) return;
        this.disconnected = true;
        this.close();
        this.onDisconnected();
    }

    private rejectPending(reason: string) {
        for (const pending of this.pendingProxyRequests.values()) {
            clearTimeout(pending.timer);
            pending.reject(new Error(reason));
        }
        this.pendingProxyRequests.clear();
    }
}

class MeshBridge implements Bridge {
    private owner?: OwnerBroker;
    private proxy?: ProxyBridge;
    private selectedEasyEdaInstanceId?: string;
    private pinnedDocumentUuid?: string;
    private recovering = false;
    private closed = false;
    private recoveryTimer?: ReturnType<typeof setTimeout>;
    /** Per process, never module-wide: several bridges in one process are distinct clients. */
    private readonly clientId = randomUUID();
    /** Leases this process holds, re-asserted at a newly elected owner. */
    private readonly ownLeases = new Map<string, PageLockRequest & { expiresAt: number }>();

    constructor(
        private readonly host: string,
        private readonly port: number,
    ) { }

    getClientId() { return this.clientId; }

    async lockPage(request: PageLockRequest) {
        let lease: PageLeaseInfo;
        if (this.owner) lease = this.owner.lockPage(request, { clientId: this.clientId, clientName: request.clientName });
        else if (this.proxy) lease = await this.proxy.lockPage(request);
        else throw new Error('EasyEDA bridge is not ready yet.');
        this.ownLeases.set(pageLeaseKey(lease.instance_id, lease.document_uuid), {
            ...request,
            instanceId: lease.instance_id,
            documentUuid: lease.document_uuid,
            expiresAt: Date.parse(lease.expires_at),
        });
        return lease;
    }

    async unlockPage(target: { instanceId: string; documentUuid: string }) {
        const result = this.owner
            ? this.owner.unlockPage(target, this.clientId)
            : this.proxy ? await this.proxy.unlockPage(target) : undefined;
        if (!result) throw new Error('EasyEDA bridge is not ready yet.');
        this.ownLeases.delete(pageLeaseKey(target.instanceId, target.documentUuid));
        return result;
    }

    async listPageLocks() {
        if (this.owner) return this.owner.listPageLocks(this.clientId);
        if (this.proxy) return this.proxy.listPageLocks();
        return [];
    }

    async assertDocumentWritable(target: { instanceId: string; documentUuid?: string }, options: { instanceWide?: boolean } = {}) {
        const documentUuid = options.instanceWide ? undefined : target.documentUuid;
        if (!options.instanceWide && !documentUuid) return;
        if (this.owner) {
            const lease = this.owner.blockingLease(target.instanceId, documentUuid, this.clientId);
            if (lease) throw PageLockedError.fromLease(lease);
            return;
        }
        if (!this.proxy?.supportsPageLeases()) return;
        let leases: PageLeaseInfo[];
        try {
            leases = await this.proxy.listPageLocks(RECOVERY_PROBE_TIMEOUT_MS);
        } catch {
            return; // Advisory pre-check only; the owner still enforces at the mutating event.
        }
        const blocking = leases.find(lease => !lease.mine && lease.instance_id === target.instanceId
            && (documentUuid === undefined || lease.document_uuid === documentUuid));
        if (blocking) throw PageLockedError.fromLease(leaseFromInfo(blocking));
    }

    /** Re-take this process's unexpired leases after an owner election (best effort; a conflict drops the local record). */
    private reassertOwnLeases() {
        const now = Date.now();
        for (const [key, lease] of this.ownLeases) {
            const ttlMs = lease.expiresAt - now;
            if (ttlMs <= 0) {
                this.ownLeases.delete(key);
                continue;
            }
            const request = { ...lease, ttlMs };
            if (this.owner) {
                try { this.owner.lockPage(request, { clientId: this.clientId, clientName: lease.clientName }); }
                catch { this.ownLeases.delete(key); }
            } else if (this.proxy?.supportsPageLeases()) {
                this.proxy.lockPage(request).catch(() => this.ownLeases.delete(key));
            }
        }
    }

    async start() {
        this.closed = false;
        await this.becomeOwnerOrProxy(false);
    }

    async close() {
        this.closed = true;
        this.ownLeases.clear();
        if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
        this.recoveryTimer = undefined;

        this.proxy?.close();
        this.proxy = undefined;

        const owner = this.owner;
        this.owner = undefined;
        if (owner) await owner.close();
    }

    enterBrokerOnlyMode() {
        const owner = this.owner;
        if (this.closed || !owner) return false;

        const brokerOnly = owner.enterBrokerOnlyMode(() => {
            if (this.closed || this.owner !== owner) return;
            this.close().catch(() => undefined);
        });
        if (brokerOnly) this.ownLeases.clear();
        return brokerOnly;
    }

    async requestEasyEda(event: string, body: Record<string, unknown> = {}, timeoutMs = commandTimeoutMs(event), signal = currentSignal()) {
        signal?.throwIfAborted();
        const target = currentTarget();
        const instanceId = target?.instanceId ?? this.selectedEasyEdaInstanceId;
        body = documentRequestBody(body, target);
        await abortable(this.waitForRecoverableConnection(signal, instanceId), signal);
        signal?.throwIfAborted();

        if (this.owner) {
            return this.owner.requestEasyEda(event, body, timeoutMs, instanceId, signal);
        }
        if (this.proxy) {
            return this.proxy.requestEasyEda(event, body, timeoutMs, instanceId, signal);
        }
        throw new Error('EasyEDA bridge is not ready yet.');
    }

    private async waitForRecoverableConnection(signal?: AbortSignal, instanceId = this.selectedEasyEdaInstanceId) {
        const deadline = Date.now() + RECOVERY_WAIT_MS;

        while (Date.now() < deadline) {
            signal?.throwIfAborted();
            if (this.closed) throw new Error('EasyEDA bridge is closed.');
            if (!this.owner && !this.proxy) {
                await delay(RECOVERY_POLL_MS);
                continue;
            }

            try {
                const remainingMs = Math.max(1, deadline - Date.now());
                const instances = this.owner
                    ? this.owner.listEasyEdaInstances()
                    : await this.proxy!.listEasyEdaInstances(Math.min(RECOVERY_PROBE_TIMEOUT_MS, remainingMs));

                if (instanceId) {
                    if (instances.some(instance => instance.instanceId === instanceId)) return;
                } else if (instances.length > 0) {
                    return;
                }
            } catch {
                // Owner/proxy may be switching during election; keep the next MCP call pending briefly.
            }

            await delay(RECOVERY_POLL_MS);
        }

        if (this.closed) throw new Error('EasyEDA bridge is closed.');
    }

    async listEasyEdaInstances() {
        if (this.owner) return this.owner.listEasyEdaInstances();
        if (this.proxy) return this.proxy.listEasyEdaInstances();
        return [];
    }

    async selectEasyEdaInstance(instanceId: string) {
        const instances = await this.listEasyEdaInstances();
        const instance = instances.find(item => item.instanceId === instanceId);
        if (!instance) throw new Error(`EasyEDA instance is not connected: ${instanceId}`);
        // A document pin belongs to the project in the previously selected window.
        if (this.selectedEasyEdaInstanceId !== instanceId) this.pinnedDocumentUuid = undefined;
        this.selectedEasyEdaInstanceId = instanceId;
        return instance;
    }

    getSelectedEasyEdaInstanceId() { return this.selectedEasyEdaInstanceId; }

    pinDocument(documentUuid: string | null) { this.pinnedDocumentUuid = documentUuid ?? undefined; }

    getPinnedDocumentUuid() { return this.pinnedDocumentUuid; }

    async getSelectedEasyEdaInstance() {
        if (!this.selectedEasyEdaInstanceId) return undefined;
        const instances = await this.listEasyEdaInstances();
        return instances.find(item => item.instanceId === this.selectedEasyEdaInstanceId);
    }

    async getVersionWarning(mcpVersion: string) {
        try {
            const instances = await this.listEasyEdaInstances();
            const instance = this.selectedEasyEdaInstanceId
                ? instances.find(item => item.instanceId === this.selectedEasyEdaInstanceId)
                : instances.length === 1 ? instances[0] : undefined;
            if (!instance) return undefined;
            if (!instance.extensionVersion) {
                return `WARNING: EasyEDA Copilot extension version is unknown. MCP is ${mcpVersion}; update the extension to avoid compatibility issues.`;
            }
            if (instance.extensionVersion !== mcpVersion) {
                return `WARNING: EasyEDA Copilot version mismatch: MCP ${mcpVersion}, extension ${instance.extensionVersion}. Compatibility issues may occur; update the extension.`;
            }
        } catch {
            // Version diagnostics must never turn a successful tool call into an error.
        }
        return undefined;
    }

    private async becomeOwnerOrProxy(afterFailure: boolean) {
        if (this.closed || this.recovering) return;
        this.recovering = true;

        try {
            if (afterFailure) await delay(electionDelayMs());
            if (this.closed) return;
            await this.tryBecomeOwner();
        } catch (error) {
            if (this.closed) return;
            if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
                await delay(500);
            }
            if (this.closed) return;
            await this.tryBecomeProxy();
        } finally {
            this.recovering = false;
        }
    }

    private async tryBecomeOwner() {
        this.proxy?.close();
        this.proxy = undefined;

        const server = new WebSocketServer({
            maxPayload: EXECUTE_JS_MAX_WIRE_BYTES,
            host: this.host,
            port: this.port,
        });

        await new Promise<void>((resolve, reject) => {
            const onListening = () => {
                cleanup();
                resolve();
            };
            const onError = (error: NodeJS.ErrnoException) => {
                cleanup();
                server.close();
                reject(error);
            };
            const cleanup = () => {
                server.off('listening', onListening);
                server.off('error', onError);
            };

            server.once('listening', onListening);
            server.once('error', onError);
        });

        if (this.closed) {
            await new Promise<void>(resolve => server.close(() => resolve()));
            return;
        }

        this.owner = new OwnerBroker(server, this.clientId);
        this.reassertOwnLeases();
    }

    private async tryBecomeProxy() {
        if (this.owner) await this.owner.close();
        this.owner = undefined;
        this.proxy?.close();

        const proxy = new ProxyBridge(`ws://${this.host}:${this.port}`, () => {
            if (this.proxy === proxy) this.proxy = undefined;
            if (this.closed) return;
            this.becomeOwnerOrProxy(true).catch(() => undefined);
        }, this.clientId);

        try {
            await proxy.connect();
            if (this.closed || !proxy.isConnected()) {
                proxy.close();
                return;
            }
            this.proxy = proxy;
            this.reassertOwnLeases();
        } catch {
            proxy.close();
            if (this.closed || this.recoveryTimer) return;
            this.recoveryTimer = setTimeout(() => {
                this.recoveryTimer = undefined;
                this.becomeOwnerOrProxy(true).catch(() => undefined);
            }, 500);
        }
    }
}

export async function startBridge(options: { host: string; port: number }): Promise<Bridge> {
    const bridge = new MeshBridge(options.host, options.port);
    await bridge.start();
    return bridge;
}
