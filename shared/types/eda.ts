/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-ignore
// eslint-disable-next-line @typescript-eslint/no-unused-vars
import type _ from '@jlceda/pro-api-types';
import { CircuitAssembly, ExplainCircuit } from './circuit';
import { BoardAssemble } from './pcb/board-assemble';
import { ExplainPCB, SimplifiedDrcCategory } from './pcb/explain';
import { SimulateResult } from './spice';
import { RawPcb } from './pcb/raw';

declare global {
    interface EDA {
        assembleCircuit?: (circuit: CircuitAssembly) => Promise<void>,
        assembleBoard?: (board: BoardAssemble) => Promise<void>,
        getSchematic?: (primitiveIds?: string[]) => Promise<ExplainCircuit>,
        getPcb?: () => Promise<ExplainPCB>,
        getPcbRaw?: () => Promise<RawPcb>,
        checkPcbDrc?: (limit: number) => Promise<SimplifiedDrcCategory[]>,
        getAsmCircuit?: (primitiveIds?: string[]) => Promise<CircuitAssembly>,
        getLibraryUuidList?: (libraryUuid?: string) => Promise<string[]>,
        checkpointer?: {
            restore: (id?: string, allAgree?: boolean) => Promise<boolean>;
            /** Automatic rollback by explicit ID; refuses when the page changed outside `scope`. */
            rollback?: (id: string, scope: import('../rollback').RollbackScope, options?: { signal?: AbortSignal; baselineChanged?: boolean })
                => Promise<import('../rollback').RollbackOutcome>;
            matchesCurrentPage?: (id: string) => Promise<boolean>;
            save: (minor: boolean, name?: string) => Promise<string | null>;
            list: (options?: { limit?: number; offset?: number }) => Promise<{
                name: string;
                _id: string;
                timestamp: number;
                pageId?: string;
                isCurrentPage: boolean;
            }[]>;
            read: (id: string) => Promise<{
                name?: string;
                _id: string;
                timestamp: number;
                pageId?: string;
                content: string;
            } | null>;
            hasCheckpoint: () => boolean;
        }
        simulationResult?: SimulateResult,
        searchComponentInSCH: (designator: string) => Promise<{
            component: ISCH_PrimitiveComponent | ISCH_PrimitiveComponent$1;
            primitiveId: string;
        }[] | undefined>
    }
}
