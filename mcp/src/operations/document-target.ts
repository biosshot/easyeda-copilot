import { AsyncLocalStorage } from 'node:async_hooks';
import * as z from 'zod/v4';
import type { OperationTarget } from './cancellation';

/** The extension opens this document for one command and switches back afterwards. */
export const TARGET_DOCUMENT_FIELD = '__easyedaCopilotTargetDocumentUuid';
/** The extension fails the command unless this document is current (managed operations). */
export const EXPECTED_DOCUMENT_FIELD = '__easyedaCopilotDocumentUuid';

type PinSource = { getPinnedDocumentUuid?(): string | undefined };

const addressedDocument = new AsyncLocalStorage<string>();
export const currentAddressedDocument = () => addressedDocument.getStore();

/** Address every EasyEDA request made by `action` to one document. Undefined keeps the active tab. */
export function withAddressedDocument<T>(documentUuid: string | undefined, action: () => T): T {
    return documentUuid ? addressedDocument.run(documentUuid, action) : action();
}

export function documentUuidInput(what = 'document') {
    return z.string().trim().min(1).max(256).optional().describe(
        `UUID of the ${what} to act on instead of the active editor tab (see get_current_project_info). `
        + 'Defaults to the document pinned with pin_document, else the active tab. '
        + 'EasyEDA briefly opens it and returns to the previous tab afterwards.',
    );
}

/** PCB tools take only an explicit UUID: the pin is usually a schematic page, which a PCB tool cannot use. */
export function pcbDocumentUuidInput(action: 'read' | 'edit' = 'read') {
    return z.string().trim().min(1).max(256).optional().describe(
        `UUID of the PCB to ${action} instead of the active editor tab (see get_current_project_info). `
        + 'The pin_document pin is not used by PCB tools. '
        + 'EasyEDA briefly opens the PCB and returns to the previous tab afterwards.',
    );
}

/** Explicit argument wins; otherwise the per-process pin; otherwise undefined (active tab). */
export function resolveDocumentUuid(bridge: PinSource, explicit: unknown): string | undefined {
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    return bridge.getPinnedDocumentUuid?.();
}

/** Remove `document_uuid` from a tool's input so existing handlers see their original arguments. */
export function takeDocumentInput(args: unknown[]): { documentUuid?: string; args: unknown[] } {
    const input = args[0];
    if (args.length < 2 || !input || typeof input !== 'object' || Array.isArray(input) || !('document_uuid' in input)) {
        return { args };
    }
    const { document_uuid: documentUuid, ...rest } = input as Record<string, unknown>;
    return {
        documentUuid: typeof documentUuid === 'string' ? documentUuid : undefined,
        args: [rest, ...args.slice(1)],
    };
}

/** Add the document fields an EasyEDA request carries. Unchanged when nothing is addressed or pinned.
 * An addressed document is also sent as the expected document, so an extension without
 * target-document support rejects the command instead of silently using the active tab. */
export function documentRequestBody(
    body: Record<string, unknown>,
    target: OperationTarget | undefined,
    addressed: string | undefined = currentAddressedDocument(),
): Record<string, unknown> {
    if (target?.documentUuid) {
        const next = { ...body, [EXPECTED_DOCUMENT_FIELD]: target.documentUuid };
        return target.addressDocument ? { ...next, [TARGET_DOCUMENT_FIELD]: target.documentUuid } : next;
    }
    return addressed ? { ...body, [EXPECTED_DOCUMENT_FIELD]: addressed, [TARGET_DOCUMENT_FIELD]: addressed } : body;
}

/** Find an item with this UUID anywhere in get-current-project-info output. */
export function findProjectDocument(projectInfo: unknown, documentUuid: string): Record<string, unknown> | undefined {
    const seen = new Set<unknown>();
    const visit = (value: unknown): Record<string, unknown> | undefined => {
        if (!value || typeof value !== 'object' || seen.has(value)) return undefined;
        seen.add(value);
        if (Array.isArray(value)) {
            for (const item of value) {
                const found = visit(item);
                if (found) return found;
            }
            return undefined;
        }
        const record = value as Record<string, unknown>;
        if (record.uuid === documentUuid) return record;
        for (const [key, child] of Object.entries(record)) {
            if (key === 'current_doc_uuid') continue;
            const found = visit(child);
            if (found) return found;
        }
        return undefined;
    };
    return visit(projectInfo);
}
