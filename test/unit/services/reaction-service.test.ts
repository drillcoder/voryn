import type { Mock } from "vitest";
import { expect, test, vi } from "vitest";

import type { Logger } from "../../../src/interfaces/logger.js";
import type {
    PipelineEvent,
    PipelineTransaction,
    WorkerCursor,
    WorkerCursorPosition,
} from "../../../src/interfaces/pipeline.js";
import type {
    ChainCursorRepository,
    EventsRepository,
    TransactionsRepository,
    WorkerCursorsRepository,
} from "../../../src/interfaces/repositories.js";
import type { ReactionServiceConfig } from "../../../src/services/reaction-service.js";
import { ReactionService } from "../../../src/services/reaction-service.js";
import type { StreamType } from "../../../src/types/pipeline.js";
import { createNoopBlocksRepository, transactionManager } from "../helpers/pipeline-test-helpers.js";
import { asAddress, asHash32, asHexData } from "../../../src/utils/hex.js";

const HASH_A = asHash32("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const HASH_B = asHash32("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const ADDRESS = asAddress("0x1111111111111111111111111111111111111111");
const DATA = asHexData("0x01");

const config: ReactionServiceConfig = {
    chainId: 5,
    workerName: "reaction-handler",
    delayBetweenTicksMs: 1000,
    batchSize: 10,
    confirmations: 0,
};

const createEvent = (blockNumber: number, transactionIndex: number, index: number): PipelineEvent => ({
    chainId: 5,
    blockNumber,
    blockHash: HASH_A,
    transactionIndex,
    transactionHash: HASH_B,
    index,
    address: ADDRESS,
    topics: [HASH_A],
    data: DATA,
});

const createTransaction = (blockNumber: number, index: number): PipelineTransaction => ({
    chainId: 5,
    blockNumber,
    blockHash: HASH_A,
    index,
    hash: HASH_B,
    from: ADDRESS,
    to: ADDRESS,
    value: "1",
    data: DATA,
});

const createChainCursorRepository = (
    lastCommittedBlock: number | null = 101,
    lastEnqueuedBlock = lastCommittedBlock,
    reorgVersion = 0,
): ChainCursorRepository => ({
    get: async (chainId) => lastCommittedBlock === null
        ? null
        : {
            chainId,
            lastEnqueuedBlock: lastEnqueuedBlock ?? lastCommittedBlock,
            lastCommittedBlock,
            lastCommittedHash: HASH_A,
            reorgVersion,
            updatedAt: new Date(),
        },
    getForUpdate: async (chainId) => lastCommittedBlock === null
        ? null
        : {
            chainId,
            lastEnqueuedBlock: lastEnqueuedBlock ?? lastCommittedBlock,
            lastCommittedBlock,
            lastCommittedHash: HASH_A,
            reorgVersion,
            updatedAt: new Date(),
        },
    insert: async () => undefined,
    setLastEnqueued: async () => undefined,
    setPositions: async () => undefined,
    setPositionsAndIncrementReorgVersion: async () => 1,
    advanceLastCommitted: async () => undefined,
});

const createWorkerCursorsRepository = (
    position: WorkerCursorPosition | null,
    streamType: StreamType = "event",
    overrides: Partial<WorkerCursorsRepository> = {},
): WorkerCursorsRepository => ({
    get: async () => position === null
        ? null
        : {
            workerName: config.workerName,
            chainId: config.chainId,
            streamType,
            position,
            reorgVersion: 0,
            updatedAt: new Date(),
        },
    listByChain: async () => [],
    delete: async () => false,
    insert: async () => undefined,
    advanceIfVersion: async () => true,
    rewindForReorg: async () => 0,
    ...overrides,
});

const createEventsRepository = (overrides: Partial<EventsRepository> = {}): EventsRepository => ({
    listAfterPosition: async () => [],
    insertMany: async () => undefined,
    deleteBlockNumberRange: async () => 0,
    deleteByBlockNumber: async () => 0,
    listPartitionRanges: async () => [],
    ensurePartitions: async () => [],
    dropPartitionsThrough: async () => 0,
    ...overrides,
});

const createTransactionsRepository = (
    overrides: Partial<TransactionsRepository> = {},
): TransactionsRepository => ({
    listAfterPosition: async () => [],
    insertMany: async () => undefined,
    deleteBlockNumberRange: async () => 0,
    deleteByBlockNumber: async () => 0,
    listPartitionRanges: async () => [],
    ensurePartitions: async () => [],
    dropPartitionsThrough: async () => 0,
    ...overrides,
});

const createLogger = (): { logger: Logger; debug: Mock; info: Mock } => {
    const debug = vi.fn();
    const info = vi.fn();

    return {
        logger: {
            debug,
            info,
            warn: vi.fn(),
            error: vi.fn(),
        },
        debug,
        info,
    };
};

test("reaction service reads committed events by cursor and advances processed positions", async () => {
    const handled: Array<[number, number, number]> = [];
    const advanced: WorkerCursorPosition[] = [];
    const listCalls: unknown[] = [];
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async (event) => {
                handled.push([event.blockNumber, event.transactionIndex, event.index]);

                return;
        },
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 1, lastLogIndex: 2 },
            "event",
            {
                advanceIfVersion: async (_workerName, _chainId, _streamType, position) => {
                    advanced.push(position);
                    return true;
                },
            },
        ),
        eventsRepository: createEventsRepository({
            listAfterPosition: async (...args) => {
                listCalls.push(args);

                return [
                    createEvent(100, 0, 0),
                    createEvent(101, 0, 1),
                ];
            },
        }),
    });

    await service.execute();

    expect(listCalls).toEqual([[5, 101, 99, 1, 2, 10]]);
    expect(handled).toEqual([[100, 0, 0], [101, 0, 1]]);
    expect(advanced).toEqual([
        { lastBlockNumber: 100, lastTransactionIndex: 0, lastLogIndex: 0 },
        { lastBlockNumber: 101, lastTransactionIndex: 0, lastLogIndex: 1 },
    ]);
});

test.each(["event", "transaction"] as const)("reaction service deletes its %s cursor", async (streamType) => {
    const deleted: unknown[] = [];
    const workerCursorsRepository = createWorkerCursorsRepository(null, streamType, {
        delete: async (...args) => {
            deleted.push(args);
            return true;
        },
    });
    const common = {
        config,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository,
    };
    const service = streamType === "event"
        ? new ReactionService({
            ...common,
            streamType,
            filter: () => true,
            handler: async () => undefined,
            eventsRepository: createEventsRepository(),
        })
        : new ReactionService({
            ...common,
            streamType,
            filter: () => true,
            handler: async () => undefined,
            transactionsRepository: createTransactionsRepository(),
        });

    await expect(service.deleteCursor()).resolves.toBe(true);
    expect(deleted).toEqual([[config.workerName, config.chainId, streamType]]);
});

test("reaction service batches skipped transaction cursor advances", async () => {
    const advanced: WorkerCursorPosition[] = [];
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: () => false,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 1, lastLogIndex: -1 },
            "transaction",
            {
                advanceIfVersion: async (_workerName, _chainId, _streamType, position) => {
                    advanced.push(position);
                    return true;
                },
            },
        ),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async () => [
                createTransaction(100, 0),
                createTransaction(100, 1),
                createTransaction(101, 0),
            ],
        }),
    });

    await service.execute();

    expect(advanced).toEqual([
        { lastBlockNumber: 101, lastTransactionIndex: 0, lastLogIndex: -1 },
    ]);
});

test("reaction service advances processed transaction immediately after skipped", async () => {
    const advanced: WorkerCursorPosition[] = [];
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: (transaction) => transaction.index !== 0,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 1, lastLogIndex: -1 },
            "transaction",
            {
                advanceIfVersion: async (_workerName, _chainId, _streamType, position) => {
                    advanced.push(position);
                    return true;
                },
            },
        ),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async () => [
                createTransaction(100, 0),
                createTransaction(101, 1),
            ],
        }),
    });

    await service.execute();

    expect(advanced).toEqual([
        { lastBlockNumber: 101, lastTransactionIndex: 1, lastLogIndex: -1 },
    ]);
});

test("reaction service logs batches with processed items at info level", async () => {
    const { logger, debug, info } = createLogger();
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: (event) => event.index !== 0,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 1, lastLogIndex: 2 },
        ),
        eventsRepository: createEventsRepository({
            listAfterPosition: async () => [
                createEvent(100, 0, 0),
                createEvent(101, 0, 1),
            ],
        }),
        logger,
    });

    await service.execute();

    expect(info).toHaveBeenCalledWith("event_reaction_tick_scanned", {
        chainId: 5,
        workerName: "reaction-handler",
        processed: 1,
        skipped: 1,
        lastAdvancedPosition: { lastBlockNumber: 101, lastTransactionIndex: 0, lastLogIndex: 1 },
    });
    expect(debug).not.toHaveBeenCalled();
});

test("reaction service logs batches with only skipped items at debug level", async () => {
    const { logger, debug, info } = createLogger();
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => false,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 1, lastLogIndex: 2 },
        ),
        eventsRepository: createEventsRepository({
            listAfterPosition: async () => [createEvent(100, 0, 0)],
        }),
        logger,
    });

    await service.execute();

    expect(debug).toHaveBeenCalledWith("event_reaction_tick_scanned", {
        chainId: 5,
        workerName: "reaction-handler",
        processed: 0,
        skipped: 1,
        lastAdvancedPosition: { lastBlockNumber: 100, lastTransactionIndex: 0, lastLogIndex: 0 },
    });
    expect(info).not.toHaveBeenCalled();
});

test("reaction service flushes skipped transaction position before handler failure", async () => {
    const advanced: WorkerCursorPosition[] = [];
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: (transaction) => transaction.index === 1,
        handler: async (transaction) => {
                if (transaction.index === 1) {
                    throw new Error("handler failed");
                }

                return;
        },
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 1, lastLogIndex: -1 },
            "transaction",
            {
                advanceIfVersion: async (_workerName, _chainId, _streamType, position) => {
                    advanced.push(position);
                    return true;
                },
            },
        ),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async () => [
                createTransaction(100, 0),
                createTransaction(100, 1),
            ],
        }),
    });

    await expect(service.execute()).rejects.toThrow("handler failed");

    expect(advanced).toEqual([
        { lastBlockNumber: 100, lastTransactionIndex: 0, lastLogIndex: -1 },
    ]);
});

test("reaction service creates event cursor at current committed block when missing", async () => {
    const inserts: WorkerCursorPosition[] = [];
    const listCalls: unknown[] = [];
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(22),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(null, "event", {
            insert: async (_workerName, _chainId, _streamType, position) => {
                inserts.push(position);
            },
        }),
        eventsRepository: createEventsRepository({
            listAfterPosition: async (...args) => {
                listCalls.push(args);

                return [];
            },
        }),
    });

    await service.execute();

    expect(inserts).toEqual([
        { lastBlockNumber: 22, lastTransactionIndex: -1, lastLogIndex: -1 },
    ]);
    expect(listCalls).toEqual([[5, 22, 22, -1, -1, 10]]);
});

test("reaction service creates transaction cursor at current committed block when missing", async () => {
    const inserts: WorkerCursorPosition[] = [];
    const listCalls: unknown[] = [];
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(33),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(null, "transaction", {
            insert: async (_workerName, _chainId, _streamType, position) => {
                inserts.push(position);
            },
        }),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async (...args) => {
                listCalls.push(args);

                return [];
            },
        }),
    });

    await service.execute();

    expect(inserts).toEqual([
        { lastBlockNumber: 33, lastTransactionIndex: -1, lastLogIndex: -1 },
    ]);
    expect(listCalls).toEqual([[5, 33, 33, -1, 10]]);
});

test.each(["event", "transaction"] as const)(
    "reaction service initializes %s cursor at initialBlock inclusively",
    async (streamType) => {
        const inserted: WorkerCursorPosition[] = [];
        const eventList = vi.fn(async () => []);
        const transactionList = vi.fn(async () => []);
        const shared = {
            config: { ...config, initialBlock: 20 },
            blocksRepository: createNoopBlocksRepository(),
            chainCursorRepository: createChainCursorRepository(22),
            transactionManager,
            workerCursorsRepository: createWorkerCursorsRepository(null, streamType, {
                insert: async (_name, _chainId, _type, position) => {
                    inserted.push(position);
                },
            }),
        };
        const service = streamType === "event"
            ? new ReactionService({
                ...shared,
                streamType,
                filter: () => true,
                handler: async () => undefined,
                eventsRepository: createEventsRepository({ listAfterPosition: eventList }),
            })
            : new ReactionService({
                ...shared,
                streamType,
                filter: () => true,
                handler: async () => undefined,
                transactionsRepository: createTransactionsRepository({ listAfterPosition: transactionList }),
            });

        await service.execute();

        expect(inserted).toEqual([{ lastBlockNumber: 20, lastTransactionIndex: -1, lastLogIndex: -1 }]);
        if (streamType === "event") {
            expect(eventList).toHaveBeenCalledWith(5, 22, 20, -1, -1, 10);
        } else {
            expect(transactionList).toHaveBeenCalledWith(5, 22, 20, -1, 10);
        }
    },
);

test("reaction service ignores initialBlock when a cursor already exists", async () => {
    const list = vi.fn(async () => []);
    const insert = vi.fn(async () => undefined);
    const service = new ReactionService({
        config: { ...config, initialBlock: 10 },
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(22),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 21, lastTransactionIndex: 0, lastLogIndex: 1 },
            "event",
            { insert },
        ),
        eventsRepository: createEventsRepository({ listAfterPosition: list }),
    });

    await service.execute();
    expect(insert).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith(5, 22, 21, 0, 1, 10);
});

test.each([-1, 1.5, Number.NaN])(
    "reaction service rejects invalid initialBlock on initialization",
    async (initialBlock) => {
        const service = new ReactionService({
            config: { ...config, initialBlock },
            streamType: "event",
            filter: () => true,
            handler: async () => undefined,
            blocksRepository: createNoopBlocksRepository(),
            chainCursorRepository: createChainCursorRepository(),
            transactionManager,
            workerCursorsRepository: createWorkerCursorsRepository(null),
            eventsRepository: createEventsRepository(),
        });
        await expect(service.execute()).rejects.toThrow("Reaction initialBlock must be a non-negative safe integer");
    },
);

test("reaction service ignores invalid initialBlock when a cursor already exists", async () => {
    const service = new ReactionService({
        config: { ...config, initialBlock: -1 },
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 100, lastTransactionIndex: 0, lastLogIndex: 0 },
        ),
        eventsRepository: createEventsRepository(),
    });

    await expect(service.execute()).resolves.toBeUndefined();
});

test("reaction service throws when chain cursor is missing", async () => {
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(null),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 1, lastTransactionIndex: 0, lastLogIndex: 0 },
        ),
        eventsRepository: createEventsRepository(),
    });

    await expect(service.execute()).rejects.toThrow("Chain cursor is missing for event reaction chain 5");
});

test("reaction service reports transaction stream when transaction chain cursor is missing", async () => {
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(null),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 1, lastTransactionIndex: 0, lastLogIndex: -1 },
            "transaction",
        ),
        transactionsRepository: createTransactionsRepository(),
    });

    await expect(service.execute()).rejects.toThrow("Chain cursor is missing for transaction reaction chain 5");
});

test.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "reaction service rejects invalid confirmations",
    (confirmations) => {
        expect(() => new ReactionService({
            config: { ...config, confirmations },
            streamType: "event",
            filter: () => true,
            handler: async () => undefined,
            blocksRepository: createNoopBlocksRepository(),
            chainCursorRepository: createChainCursorRepository(),
            transactionManager,
            workerCursorsRepository: createWorkerCursorsRepository(
                { lastBlockNumber: 1, lastTransactionIndex: 0, lastLogIndex: 0 },
            ),
            eventsRepository: createEventsRepository(),
        })).toThrow("Reaction confirmations must be a non-negative safe integer");
    },
);

test("reaction service limits reads by confirmations from the enqueued head", async () => {
    const listCalls: unknown[] = [];
    const service = new ReactionService({
        config: { ...config, confirmations: 12 },
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(100, 110),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 97, lastTransactionIndex: 0, lastLogIndex: 0 },
        ),
        eventsRepository: createEventsRepository({
            listAfterPosition: async (...args) => {
                listCalls.push(args);
                return [];
            },
        }),
    });

    await service.execute();

    expect(listCalls).toEqual([[5, 98, 97, 0, 0, 10]]);
});

test("reaction service also limits reads by sequencer progress", async () => {
    const listCalls: unknown[] = [];
    const service = new ReactionService({
        config: { ...config, confirmations: 12 },
        streamType: "transaction",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(95, 110),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 94, lastTransactionIndex: 0, lastLogIndex: -1 },
            "transaction",
        ),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async (...args) => {
                listCalls.push(args);
                return [];
            },
        }),
    });

    await service.execute();

    expect(listCalls).toEqual([[5, 95, 94, 0, 10]]);
});

test.each([
    { committed: 0, enqueued: 0, confirmations: 1, cursorBlock: 0 },
    { committed: 100, enqueued: 110, confirmations: 12, cursorBlock: 99 },
])("reaction service waits until the confirmed bound reaches its cursor", async ({
    committed,
    enqueued,
    confirmations,
    cursorBlock,
}) => {
    const list = vi.fn(async () => []);
    const service = new ReactionService({
        config: { ...config, confirmations },
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(committed, enqueued),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: cursorBlock, lastTransactionIndex: 0, lastLogIndex: 0 },
        ),
        eventsRepository: createEventsRepository({ listAfterPosition: list }),
    });

    await service.execute();

    expect(list).not.toHaveBeenCalled();
});

test("reaction service ignores state snapshots from different reorg versions", async () => {
    const list = vi.fn(async () => []);
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(101, 101, 2),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 0, lastLogIndex: 0 },
        ),
        eventsRepository: createEventsRepository({ listAfterPosition: list }),
    });

    await service.execute();

    expect(list).not.toHaveBeenCalled();
});

test("reaction service stops a processed batch after a reorg version conflict", async () => {
    const handled: number[] = [];
    const advance = vi.fn(async () => false);
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async (event) => {
            handled.push(event.blockNumber);
            return;
        },
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 0, lastLogIndex: 0 },
            "event",
            { advanceIfVersion: advance },
        ),
        eventsRepository: createEventsRepository({
            listAfterPosition: async () => [createEvent(100, 0, 0), createEvent(101, 0, 0)],
        }),
    });

    await service.execute();

    expect(handled).toEqual([100]);
    expect(advance).toHaveBeenCalledTimes(1);
});

test("reaction service stops when flushing skipped items after a reorg version conflict", async () => {
    const handled: number[] = [];
    const advance = vi.fn(async () => false);
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: (transaction) => {
            handled.push(transaction.index);
            return false;
        },
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 0, lastLogIndex: -1 },
            "transaction",
            { advanceIfVersion: advance },
        ),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async () => [
                createTransaction(100, 0),
                createTransaction(100, 1),
                createTransaction(101, 0),
            ],
        }),
    });

    await service.execute();

    expect(handled).toEqual([0, 1, 0]);
    expect(advance).toHaveBeenCalledTimes(1);
});

test("reaction service stops when the final skipped flush has a reorg version conflict", async () => {
    const advance = vi.fn(async () => false);
    const service = new ReactionService({
        config,
        streamType: "transaction",
        filter: () => false,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(
            { lastBlockNumber: 99, lastTransactionIndex: 0, lastLogIndex: -1 },
            "transaction",
            { advanceIfVersion: advance },
        ),
        transactionsRepository: createTransactionsRepository({
            listAfterPosition: async () => [createTransaction(100, 0)],
        }),
    });

    await service.execute();

    expect(advance).toHaveBeenCalledTimes(1);
});

test("reaction service fails if the chain cursor disappears while creating a worker cursor", async () => {
    const chainCursorRepository = createChainCursorRepository();
    chainCursorRepository.getForUpdate = async () => null;
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        chainCursorRepository,
        blocksRepository: createNoopBlocksRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(null),
        eventsRepository: createEventsRepository(),
    });

    await expect(service.execute()).rejects.toThrow(
        "Chain cursor is missing for event reaction chain 5",
    );
});

test("reaction service uses a worker cursor concurrently created under the chain lock", async () => {
    const existingCursor: WorkerCursor = {
        workerName: config.workerName,
        chainId: config.chainId,
        streamType: "event",
        position: { lastBlockNumber: 100, lastTransactionIndex: 0, lastLogIndex: 0 },
        reorgVersion: 0,
        updatedAt: new Date(),
    };
    const get = vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(existingCursor);
    const insert = vi.fn(async () => undefined);
    const list = vi.fn(async () => []);
    const service = new ReactionService({
        config,
        streamType: "event",
        filter: () => true,
        handler: async () => undefined,
        blocksRepository: createNoopBlocksRepository(),
        chainCursorRepository: createChainCursorRepository(),
        transactionManager,
        workerCursorsRepository: createWorkerCursorsRepository(null, "event", { get, insert }),
        eventsRepository: createEventsRepository({ listAfterPosition: list }),
    });

    await service.execute();

    expect(insert).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith(5, 101, 100, 0, 0, 10);
});
