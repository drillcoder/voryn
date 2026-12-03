import { expect, test, vi } from "vitest";

import type {
    ChainCursor,
    PipelineEvent,
    PipelineTransaction,
    WorkerCursor,
} from "../../../src/interfaces/pipeline.js";
import type { StreamType } from "../../../src/types/pipeline.js";
import { ReactionService } from "../../../src/services/reaction-service.js";
import {
    createNoopBlocksRepository,
    createNoopChainCursorRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    createNoopWorkerCursorsRepository,
    createPipelineEvent,
    createPipelineTransaction,
    HASH_A,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

type Item = PipelineEvent | PipelineTransaction;

const END = 2147483647;

const fixture = (streamType: StreamType, withFilter = true) => {
    const chain: ChainCursor = { chainId: 7, lastCommittedBlock: 100, lastEnqueuedBlock: 100,
        lastCommittedHash: HASH_A, reorgVersion: 0, updatedAt: new Date() };
    let cursor: WorkerCursor | null = { chainId: 7, workerName: "prepared", streamType,
        position: { lastBlockNumber: 100, lastTransactionIndex: -1, lastLogIndex: -1 },
        reorgVersion: 0, updatedAt: new Date() };
    const order: string[] = [];
    const contexts: Set<number>[] = [];
    const prepare = vi.fn(async () => {
        order.push("prepare");
        const context = new Set([1]);
        contexts.push(context);
        return context;
    });
    const match = vi.fn((_context: Set<number> | undefined): object => {
        order.push("match");
        return {};
    });
    const filter = vi.fn((item: Item, context: Set<number> | undefined) => {
        order.push(`filter:${String(item.index)}`);
        return context?.has(item.index) ?? false;
    });
    const handler = vi.fn(async (_item: Item, _db: unknown, _name: string, _context: Set<number> | undefined) => {
        order.push("handler");
    });
    const getChain = vi.fn(async (): Promise<ChainCursor | null> => chain);
    const advance = vi.fn(async (_name: string, _chain: number, _stream: StreamType,
        position: WorkerCursor["position"]) => {
        if (cursor !== null) { cursor = { ...cursor, position }; }
        return true;
    });
    const oldest = vi.fn(async (): Promise<number | null> => null);
    const events = vi.fn(async () => {
        order.push("read");
        return [0, 1, 2].map((index) => createPipelineEvent({ blockNumber: 100, index, transactionIndex: index }));
    });
    const transactions = vi.fn(async () => {
        order.push("read");
        return [0, 1, 2].map((index) => createPipelineTransaction({ blockNumber: 100, index }));
    });
    const common = {
        config: { chainId: 7, workerName: "prepared", delayBetweenTicksMs: 1, batchSize: 3, confirmations: 0 },
        prepare, match, filter: withFilter ? filter : undefined, handler,
        transactionManager,
        chainCursorRepository: { ...createNoopChainCursorRepository(), get: getChain, getForUpdate: getChain },
        blocksRepository: { ...createNoopBlocksRepository(), getOldestBlockNumber: oldest },
        workerCursorsRepository: { ...createNoopWorkerCursorsRepository(), get: async () => cursor,
            advanceIfVersion: advance,
            insert: async (_name: string, _chain: number, _stream: StreamType,
                position: WorkerCursor["position"], reorgVersion: number) => {
                cursor = { chainId: 7, workerName: "prepared", streamType,
                    position, reorgVersion, updatedAt: new Date() };
            } },
    };
    const unpreparedFilter = vi.fn((_item: Item) => true);
    const unpreparedHandler = vi.fn(async (
        _item: Item, _db: unknown, _name: string,
    ) => undefined);
    const unpreparedOptions = { ...common, prepare: undefined, match: undefined,
        filter: unpreparedFilter, handler: unpreparedHandler };
    const unpreparedService = streamType === "event"
        ? new ReactionService({ ...unpreparedOptions, streamType,
            eventsRepository: { ...createNoopEventsRepository(), listAfterPosition: events } })
        : new ReactionService({ ...unpreparedOptions, streamType,
            transactionsRepository: { ...createNoopTransactionsRepository(), listAfterPosition: transactions } });
    const service = streamType === "event"
        ? new ReactionService({ ...common, streamType,
            eventsRepository: { ...createNoopEventsRepository(), listAfterPosition: events } })
        : new ReactionService({ ...common, streamType,
            transactionsRepository: { ...createNoopTransactionsRepository(), listAfterPosition: transactions } });
    return { unpreparedService, unpreparedFilter, unpreparedHandler, contexts, service,
        prepare, match, filter, handler, getChain, advance, oldest, order, events, transactions,
        cursor: () => cursor, removeCursor: () => { cursor = null; } };
};

for (const stream of ["event", "transaction"] as const) {
    for (const withFilter of [true, false]) {
        test(`${stream} filter=${String(withFilter)} passes undefined without preparation`, async () => {
            const f = fixture(stream, withFilter);
            await f.unpreparedService.execute();
            expect(f.prepare).not.toHaveBeenCalled();
            expect(f.getChain).toHaveBeenCalledTimes(1);
            expect(f.unpreparedFilter).toHaveBeenCalledWith(expect.any(Object), undefined);
            expect(f.unpreparedHandler).toHaveBeenCalledWith(
                expect.any(Object), expect.any(Object), "prepared", undefined,
            );
        });

        test(`${stream} filter=${String(withFilter)} shares one preparation context in stream order`, async () => {
            const f = fixture(stream, withFilter);
            await f.service.execute();
            expect(f.order).toEqual(withFilter
                ? ["prepare", "match", "read", "filter:0", "filter:1", "handler", "filter:2"]
                : ["prepare", "match", "read", "handler", "handler", "handler"]);
            expect(f.prepare).toHaveBeenCalledWith();
            const context = f.contexts[0];
            expect(f.match).toHaveBeenCalledWith(context);
            expect(f.filter.mock.calls.every((call) => call[1] === context)).toBe(true);
            expect(f.handler.mock.calls.every((call) => call[3] === context)).toBe(true);
            await f.service.execute();
            expect(f.contexts[1]).not.toBe(context);
        });

        test(`${stream} filter=${String(withFilter)} prepares once before an empty batch`, async () => {
            const f = fixture(stream, withFilter);
            f.events.mockResolvedValue([]);
            f.transactions.mockResolvedValue([]);
            await f.service.execute();
            expect(f.prepare).toHaveBeenCalledTimes(1);
            expect(f.getChain).toHaveBeenCalledTimes(2);
            expect(f.filter).not.toHaveBeenCalled();
            expect(f.handler).not.toHaveBeenCalled();
            expect(f.advance).not.toHaveBeenCalled();
        });

        test(`${stream} filter=${String(withFilter)} does not prepare without unread blocks`, async () => {
            const f = fixture(stream, withFilter);
            const cursor = f.cursor();
            if (cursor === null) { throw new Error("missing cursor"); }
            cursor.position = { lastBlockNumber: 100, lastTransactionIndex: END, lastLogIndex: END };
            await f.service.execute();
            expect(f.prepare).not.toHaveBeenCalled();
            expect(f.match).not.toHaveBeenCalled();
            expect(f.order).toEqual([]);
            expect(f.advance).not.toHaveBeenCalled();
        });

        test.each([
            ["throws", () => { throw new Error("match failed"); }, "match failed"],
            ["returns a promise", () => Promise.resolve({}), "Reaction match must return a condition object"],
            ["returns a short hex value", () => (stream === "event" ? { topic0: ["0x01"] } : { selectors: ["0x01"] }),
                "must contain 0x-prefixed"],
        ] as const)(`${stream} filter=${String(withFilter)} stops before reading when match %s`, async (
            _name, implementation, message,
        ) => {
            const f = fixture(stream, withFilter);
            f.match.mockImplementationOnce(implementation);
            await expect(f.service.execute()).rejects.toThrow(message);
            expect(f.order).toEqual(["prepare"]);
            expect(f.events).not.toHaveBeenCalled();
            expect(f.transactions).not.toHaveBeenCalled();
            expect(f.advance).not.toHaveBeenCalled();
        });

        test.each(["throw", "reject"] as const)(
            `${stream} filter=${String(withFilter)} retries prepare %s`, async (failure) => {
            const f = fixture(stream, withFilter);
            const error = new Error("prepare failed");
            if (failure === "throw") { f.prepare.mockImplementationOnce(() => { throw error; }); }
            else { f.prepare.mockRejectedValueOnce(error); }
            await expect(f.service.execute()).rejects.toBe(error);
            expect(f.match).not.toHaveBeenCalled();
            expect(f.events).not.toHaveBeenCalled();
            expect(f.transactions).not.toHaveBeenCalled();
            expect(f.filter).not.toHaveBeenCalled();
            expect(f.handler).not.toHaveBeenCalled();
            expect(f.advance).not.toHaveBeenCalled();
            expect(f.cursor()?.position.lastTransactionIndex).toBe(-1);
            await f.service.execute();
            expect(f.prepare).toHaveBeenCalledTimes(2);
            expect(f.handler).toHaveBeenCalledTimes(withFilter ? 1 : 3);
        });

        test.each(["changed", "missing", "error"] as const)(
            `${stream} stops on a %s chain after preparation`, async (state) => {
            const f = fixture(stream, withFilter);
            const chain = await f.getChain();
            f.getChain.mockClear();
            f.getChain.mockResolvedValueOnce(chain);
            if (state === "changed" && chain !== null) {
                f.getChain.mockResolvedValueOnce({ ...chain, reorgVersion: 1 });
            }
            if (state === "missing") { f.getChain.mockResolvedValueOnce(null); }
            if (state === "error") { f.getChain.mockRejectedValueOnce(new Error("chain read failed")); }
            if (state === "error") { await expect(f.service.execute()).rejects.toThrow("chain read failed"); }
            else { await f.service.execute(); }
            expect(f.match).not.toHaveBeenCalled();
            expect(f.events).not.toHaveBeenCalled();
            expect(f.transactions).not.toHaveBeenCalled();
            expect(f.filter).not.toHaveBeenCalled();
            expect(f.handler).not.toHaveBeenCalled();
            expect(f.advance).not.toHaveBeenCalled();
        });

        test(`${stream} filter=${String(withFilter)} keeps initialized cursor on prepare failure`, async () => {
            const f = fixture(stream, withFilter);
            f.removeCursor();
            f.prepare.mockRejectedValueOnce(new Error("failed"));
            await expect(f.service.execute()).rejects.toThrow("failed");
            expect(f.cursor()?.position).toEqual({
                lastBlockNumber: 100, lastTransactionIndex: -1, lastLogIndex: -1,
            });
        });

        test(`${stream} filter=${String(withFilter)} keeps history checkpoint on prepare failure`, async () => {
            const f = fixture(stream, withFilter);
            f.oldest.mockResolvedValue(100);
            const cursor = f.cursor();
            if (cursor === null) { throw new Error("missing cursor"); }
            cursor.position.lastBlockNumber = 90;
            f.prepare.mockRejectedValueOnce(new Error("failed"));
            await expect(f.service.execute()).rejects.toThrow("failed");
            expect(f.cursor()?.position).toEqual({
                lastBlockNumber: 100, lastTransactionIndex: -1, lastLogIndex: -1,
            });
            expect(f.advance).toHaveBeenCalledTimes(1);
        });
    }
}
