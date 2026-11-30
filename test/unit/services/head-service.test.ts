import { expect, test } from "vitest";

import type {
    BlockJobsRepository,
    BlocksRepository,
    ChainCursorRepository,
    EventsRepository,
    TransactionsRepository,
} from "../../../src/interfaces/repositories.js";
import type { PartitionRange } from "../../../src/interfaces/pipeline.js";
import type { BlockSource } from "../../../src/interfaces/block-source.js";
import type { DbExecutor } from "../../../src/interfaces/db.js";
import type { Logger } from "../../../src/interfaces/logger.js";
import type { TransactionManager } from "../../../src/interfaces/transaction-manager.js";
import type { HeadServiceConfig } from "../../../src/services/head-service.js";
import { HeadService } from "../../../src/services/head-service.js";
import { asHash32 } from "../../../src/utils/hex.js";
import { createNoopChainCursorRepository, transactionManager } from "../helpers/pipeline-test-helpers.js";

const HASH_A = asHash32("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const HASH_B = asHash32("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const HASH_C = asHash32("0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc");

const config: HeadServiceConfig = {
    chainId: 1,
    delayBetweenTicksMs: 1000,
    depthBlocks: 5,
    partitionSizeBlocks: 1000,
};

const createPassThroughManager = (): { manager: TransactionManager; transaction: DbExecutor } => {
    const transaction: DbExecutor = {
        query: async () => ({ rows: [], rowCount: 0 }),
    };

    return {
        transaction,
        manager: {
            run: async (callback) => callback(transaction),
        },
    };
};

const createLogger = (): Logger & {
    entries: { level: string; message: string; meta: Record<string, unknown> | undefined }[];
} => {
    const entries: { level: string; message: string; meta: Record<string, unknown> | undefined }[] = [];

    return {
        entries,
        debug: (message, meta) => entries.push({ level: "debug", message, meta }),
        info: (message, meta) => entries.push({ level: "info", message, meta }),
        warn: (message, meta) => entries.push({ level: "warn", message, meta }),
        error: (message, meta) => entries.push({ level: "error", message, meta }),
    };
};

const createDeferred = <T>(): { promise: Promise<T>; resolve: (value: T) => void } => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
    });

    return { promise, resolve };
};

const createBlocksRepository = (calls?: unknown[], oldestBlock: number | null = 100): BlocksRepository => ({
    insert: async () => undefined,
    get: async () => null,
    getProgress: async () => null,
    getOldestBlockNumber: async () => oldestBlock,
    deleteBlockNumberRange: async (_chainId, fromBlock, toBlock, tx) => {
        calls?.push(["deleteBlocksRange", fromBlock, toBlock, tx]);
        return 0;
    },
    deleteByBlockNumber: async () => 0,
});

interface PartitionStubOptions {
    createdRanges?: PartitionRange[];
    ensureError?: Error;
}

const createPartitionMethods = (
    callName: string,
    calls: unknown[] | undefined,
    options: PartitionStubOptions,
): Pick<EventsRepository, "listPartitionRanges" | "ensurePartitions" | "dropPartitionsThrough"> => ({
    listPartitionRanges: async () => [],
    ensurePartitions: async (_chainId, fromBlock, toBlock, partitionSizeBlocks, tx) => {
        calls?.push([callName, fromBlock, toBlock, partitionSizeBlocks, tx]);
        if (options.ensureError !== undefined) {
            throw options.ensureError;
        }
        return options.createdRanges ?? [];
    },
    dropPartitionsThrough: async () => 0,
});

const createTransactionsRepository = (
    calls?: unknown[],
    options: PartitionStubOptions = {},
): TransactionsRepository => ({
    listAfterPosition: async () => [],
    insertMany: async () => undefined,
    deleteBlockNumberRange: async (_chainId, fromBlock, toBlock, tx) => {
        calls?.push(["deleteTransactionsRange", fromBlock, toBlock, tx]);
        return 0;
    },
    deleteByBlockNumber: async () => 0,
    ...createPartitionMethods("ensureTransactionPartitions", calls, options),
});

const createEventsRepository = (calls?: unknown[], options: PartitionStubOptions = {}): EventsRepository => ({
    listAfterPosition: async () => [],
    insertMany: async () => undefined,
    deleteBlockNumberRange: async (_chainId, fromBlock, toBlock, tx) => {
        calls?.push(["deleteEventsRange", fromBlock, toBlock, tx]);
        return 0;
    },
    deleteByBlockNumber: async () => 0,
    ...createPartitionMethods("ensureEventPartitions", calls, options),
});

const createBlockJobsRepository = (overrides?: Partial<BlockJobsRepository>): BlockJobsRepository => ({
    enqueueRange: async () => undefined,
    get: async () => null,
    claimForFetch: async () => null,
    markFetched: async () => undefined,
    markFetchFailed: async () => undefined,
    markCommitted: async () => undefined,
    getStatusCounts: async () => ({
        pending: 0,
        fetching: 0,
        fetched: 0,
        committed: 0,
        failed: 0,
    }),
    listFailedBlocks: async () => [],
    retryFailed: async () => 0,
    retryAllFailed: async () => 0,
    deleteBlockNumberRange: async () => 0,
    ...overrides,
});

test("head service initializes before initialBlock without enqueueing jobs", async () => {
    const calls: unknown[] = [];
    const source: BlockSource = {
        getLatestBlockNumber: async () => 100,
        getLatestBlock: async () => { throw new Error("not used"); },
        getBlock: async (_chainId, number) => ({
            chainId: 1,
            number,
            hash: HASH_A,
            parentHash: HASH_B,
            timestamp: 0,
        }),
        getBlockData: async () => { throw new Error("not used"); },
    };
    const chainCursorRepository: ChainCursorRepository = {
        ...createNoopChainCursorRepository(),
        insert: async (cursor) => { calls.push(["insert", cursor]); },
        setLastEnqueued: async (_chainId, block) => { calls.push(["setLastEnqueued", block]); },
    };
    const service = new HeadService(
        { ...config, initialBlock: 96 },
        source,
        chainCursorRepository,
        createBlockJobsRepository({
            enqueueRange: async (_chainId, from, to) => { calls.push(["enqueueRange", from, to]); },
        }),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        transactionManager,
    );

    await service.execute();

    expect(calls).toEqual([
        ["insert", {
            chainId: 1,
            lastEnqueuedBlock: 95,
            lastCommittedBlock: 95,
            lastCommittedHash: HASH_B,
            reorgVersion: 0,
        }],
    ]);
});

test.each([95, 101])("head service rejects initialBlock %i outside its window", async (initialBlock) => {
    const calls: string[] = [];
    const source: BlockSource = {
        getLatestBlockNumber: async () => 100,
        getLatestBlock: async () => { throw new Error("not used"); },
        getBlock: async () => { throw new Error("block must not be loaded"); },
        getBlockData: async () => { throw new Error("not used"); },
    };
    const service = new HeadService(
        { ...config, initialBlock },
        source,
        {
            ...createNoopChainCursorRepository(),
            insert: async () => { calls.push("insert"); },
        },
        createBlockJobsRepository({
            enqueueRange: async () => { calls.push("enqueueRange"); },
        }),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        transactionManager,
    );

    await expect(service.execute()).rejects.toThrow("outside available window [96, 100]");
    expect(calls).toEqual([]);
});

test("head service ignores initialBlock when chain cursor exists", async () => {
    const existing = {
        chainId: 1,
        lastEnqueuedBlock: 99,
        lastCommittedBlock: 99,
        lastCommittedHash: HASH_A,
        reorgVersion: 0,
        updatedAt: new Date(),
    };
    const calls: unknown[] = [];
    const source: BlockSource = {
        getLatestBlockNumber: async () => 100,
        getLatestBlock: async () => { throw new Error("not used"); },
        getBlock: async () => { throw new Error("not used"); },
        getBlockData: async () => { throw new Error("not used"); },
    };
    const service = new HeadService(
        { ...config, initialBlock: 1 },
        source,
        {
            ...createNoopChainCursorRepository(),
            get: async () => existing,
            getForUpdate: async () => existing,
        },
        createBlockJobsRepository({
            enqueueRange: async (_chainId, from, to) => { calls.push([from, to]); },
        }),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        transactionManager,
    );

    await service.execute();
    expect(calls).toEqual([[100, 100]]);
});

test("head service enqueues and updates cursor in transaction", async () => {
    const calls: unknown[] = [];
    const { manager, transaction } = createPassThroughManager();

    const source: BlockSource = {
        getLatestBlockNumber: async () => 15,
        getLatestBlock: async () => {
            throw new Error("not used");
        },
        getBlock: async () => {
            throw new Error("not used");
        },
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const chainCursorRepository: ChainCursorRepository = {
        get: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 10,
            lastCommittedBlock: 10,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        getForUpdate: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 10,
            lastCommittedBlock: 10,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        insert: async () => undefined,
        setLastEnqueued: async (_chainId, block, tx) => {
            calls.push(["setLastEnqueued", block, tx]);
        },
        setPositions: async () => undefined,
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const blockJobsRepository = createBlockJobsRepository({
        enqueueRange: async (_chainId, from, to, tx) => {
            calls.push(["enqueueRange", from, to, tx]);
        },
    });

    const logger = createLogger();
    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        blockJobsRepository,
        createBlocksRepository(),
        createTransactionsRepository(calls),
        createEventsRepository(calls, { createdRanges: [{ fromBlock: 0, toBlockExclusive: 1000 }] }),
        manager,
        logger,
    );

    await worker.execute();

    expect(calls).toEqual([
        ["ensureTransactionPartitions", 11, 15, 1000, transaction],
        ["ensureEventPartitions", 11, 15, 1000, transaction],
        ["enqueueRange", 11, 15, transaction],
        ["setLastEnqueued", 15, transaction],
    ]);
    expect(logger.entries).toContainEqual({
        level: "info",
        message: "head_partitions_created",
        meta: {
            chainId: 1,
            fromBlock: 11,
            toBlock: 15,
            partitionSizeBlocks: 1000,
            partitions: [{ fromBlock: 0, toBlockExclusive: 1000 }],
        },
    });
});

test.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "head service rejects partitionSizeBlocks %p",
    (partitionSizeBlocks) => {
        expect(() => new HeadService(
            { ...config, partitionSizeBlocks },
            {
                getLatestBlockNumber: async () => 0,
                getLatestBlock: async () => { throw new Error("not used"); },
                getBlock: async () => { throw new Error("not used"); },
                getBlockData: async () => { throw new Error("not used"); },
            },
            createNoopChainCursorRepository(),
            createBlockJobsRepository(),
            createBlocksRepository(),
            createTransactionsRepository(),
            createEventsRepository(),
            transactionManager,
        )).toThrow("Head partitionSizeBlocks must be a positive safe integer");
    },
);

test("head service does not enqueue jobs when partitions cannot be created", async () => {
    const calls: unknown[] = [];
    const { manager, transaction } = createPassThroughManager();
    const cursor = {
        chainId: 1,
        lastEnqueuedBlock: 10,
        lastCommittedBlock: 10,
        lastCommittedHash: HASH_A,
        reorgVersion: 0,
        updatedAt: new Date(),
    };
    const worker = new HeadService(
        config,
        {
            getLatestBlockNumber: async () => 15,
            getLatestBlock: async () => { throw new Error("not used"); },
            getBlock: async () => { throw new Error("not used"); },
            getBlockData: async () => { throw new Error("not used"); },
        },
        {
            ...createNoopChainCursorRepository(),
            get: async () => cursor,
            getForUpdate: async () => cursor,
            setLastEnqueued: async (_chainId, block) => { calls.push(["setLastEnqueued", block]); },
        },
        createBlockJobsRepository({
            enqueueRange: async (_chainId, from, to) => { calls.push(["enqueueRange", from, to]); },
        }),
        createBlocksRepository(),
        createTransactionsRepository(calls, { ensureError: new Error("lock timeout") }),
        createEventsRepository(calls),
        manager,
    );

    await expect(worker.execute()).rejects.toThrow("lock timeout");
    expect(calls).toEqual([["ensureTransactionPartitions", 11, 15, 1000, transaction]]);
});

test("head service does not cover partitions when there are no new blocks", async () => {
    const calls: unknown[] = [];
    const cursor = {
        chainId: 1,
        lastEnqueuedBlock: 15,
        lastCommittedBlock: 15,
        lastCommittedHash: HASH_A,
        reorgVersion: 0,
        updatedAt: new Date(),
    };
    const worker = new HeadService(
        config,
        {
            getLatestBlockNumber: async () => 15,
            getLatestBlock: async () => { throw new Error("not used"); },
            getBlock: async () => { throw new Error("not used"); },
            getBlockData: async () => { throw new Error("not used"); },
        },
        {
            ...createNoopChainCursorRepository(),
            get: async () => cursor,
            getForUpdate: async () => cursor,
        },
        createBlockJobsRepository(),
        createBlocksRepository(),
        createTransactionsRepository(calls),
        createEventsRepository(calls),
        transactionManager,
    );

    await worker.execute();
    expect(calls).toEqual([]);
});

test("head service starts enqueue range from zero when depth exceeds latest block", async () => {
    const calls: unknown[] = [];
    const { manager, transaction } = createPassThroughManager();

    const source: BlockSource = {
        getLatestBlockNumber: async () => 3,
        getLatestBlock: async () => {
            throw new Error("not used");
        },
        getBlock: async () => {
            throw new Error("not used");
        },
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const chainCursorRepository: ChainCursorRepository = {
        get: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 0,
            lastCommittedBlock: 0,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        getForUpdate: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 0,
            lastCommittedBlock: 0,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        insert: async () => undefined,
        setLastEnqueued: async (_chainId, block, tx) => {
            calls.push(["setLastEnqueued", block, tx]);
        },
        setPositions: async () => undefined,
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        createBlockJobsRepository({
            enqueueRange: async (_chainId, from, to, tx) => {
                calls.push(["enqueueRange", from, to, tx]);
            },
        }),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        manager,
    );

    await worker.execute();

    expect(calls).toEqual([
        ["enqueueRange", 1, 3, transaction],
        ["setLastEnqueued", 3, transaction],
    ]);
});

test("head service bootstraps missing cursor", async () => {
    const inserted: unknown[] = [];
    const logger = createLogger();

    const source: BlockSource = {
        getLatestBlockNumber: async () => 20,
        getLatestBlock: async () => ({
            chainId: 1,
            number: 20,
            hash: HASH_A,
            parentHash: HASH_B,
            timestamp: 1,
        }),
        getBlock: async () => ({ chainId: 1, number: 20, hash: HASH_A, parentHash: HASH_B, timestamp: 1 }),
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const chainCursorRepository: ChainCursorRepository = {
        get: async () => null,
        getForUpdate: async () => { throw new Error("not used"); },
        insert: async (cursor) => {
            inserted.push(cursor);
        },
        setLastEnqueued: async () => undefined,
        setPositions: async () => undefined,
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const blockJobsRepository = createBlockJobsRepository({
        enqueueRange: async () => {
            throw new Error("must not enqueue during bootstrap");
        },
    });

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        blockJobsRepository,
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager().manager,
        logger,
    );

    await worker.execute();

    expect(inserted).toEqual([
        {
            chainId: 1,
            lastEnqueuedBlock: 20,
            lastCommittedBlock: 20,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
        },
    ]);
    expect(logger.entries.map((entry) => entry.message)).toEqual([
        "head_latest_block_number_load_completed",
        "head_tick_observed",
        "head_cursor_initialization_required",
        "chain_cursor_initialized",
    ]);
});

test("head service skips when cursor is already ahead of latest block", async () => {
    let enqueued = false;
    const logger = createLogger();
    const latestBlockLoad = createDeferred<number>();
    const chainCursor = {
        chainId: 1,
        lastEnqueuedBlock: 13,
        lastCommittedBlock: 10,
        lastCommittedHash: HASH_A,
        reorgVersion: 0,
        updatedAt: new Date(),
    };
    const chainCursorLoad = createDeferred<typeof chainCursor>();
    const worker = new HeadService(
        config,
        {
            getLatestBlockNumber: () => latestBlockLoad.promise,
            getLatestBlock: async () => {
                throw new Error("not used");
            },
            getBlock: async () => {
                throw new Error("not used");
            },
            getBlockData: async () => {
                throw new Error("not used");
            },
        },
        {
            get: () => chainCursorLoad.promise,
            getForUpdate: async () => chainCursor,
            insert: async () => undefined,
            setLastEnqueued: async () => undefined,
            setPositions: async () => undefined,
            setPositionsAndIncrementReorgVersion: async () => 1,
            advanceLastCommitted: async () => undefined,
        },
        createBlockJobsRepository({
            enqueueRange: async () => {
                enqueued = true;
            },
        }),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager().manager,
        logger,
    );

    const executePromise = worker.execute();

    expect(logger.entries).toEqual([]);

    latestBlockLoad.resolve(12);
    await Promise.resolve();

    expect(logger.entries.map((entry) => entry.message)).toEqual([
        "head_latest_block_number_load_completed",
    ]);

    chainCursorLoad.resolve(chainCursor);
    await executePromise;

    expect(enqueued).toBe(false);
    expect(logger.entries.map((entry) => entry.message)).toEqual([
        "head_latest_block_number_load_completed",
        "head_tick_observed",
        "head_enqueue_skipped_no_new_blocks",
    ]);
    expect(logger.entries.find(
        (entry) => entry.message === "head_latest_block_number_load_completed",
    )).toMatchObject({
        level: "debug",
        meta: {
            chainId: 1,
            latestBlock: 12,
        },
    });
    expect(logger.entries.find((entry) => entry.message === "head_tick_observed")).toMatchObject({
        level: "debug",
        meta: {
            chainId: 1,
            latestBlock: 12,
            depthBlocks: 5,
            floorBlock: 8,
            lastEnqueuedBlock: 13,
            lastCommittedBlock: 10,
        },
    });
    expect(
        logger.entries.find((entry) => entry.message === "head_enqueue_skipped_no_new_blocks"),
    ).toMatchObject({
        level: "debug",
        meta: {
            chainId: 1,
            lastEnqueuedBlock: 13,
            floorBlock: 8,
            latestBlock: 12,
            fromBlock: 14,
        },
    });
});

test("head service rebases and enqueues new jobs when committed block is below floor", async () => {
    const calls: unknown[] = [];
    const { manager, transaction } = createPassThroughManager();

    let getCalls = 0;
    let getForUpdateCalls = 0;
    const chainCursorRepository: ChainCursorRepository = {
        get: async () => {
            getCalls += 1;
            return {
                chainId: 1,
                lastEnqueuedBlock: 200,
                lastCommittedBlock: 90,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            };
        },
        getForUpdate: async (_chainId, tx) => {
            getForUpdateCalls += 1;
            expect(tx).toBe(transaction);
            return {
                chainId: 1,
                lastEnqueuedBlock: 200,
                lastCommittedBlock: 90,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            };
        },
        insert: async () => undefined,
        setLastEnqueued: async (_chainId, block, tx) => {
            calls.push(["setLastEnqueued", block, tx]);
        },
        setPositions: async (_chainId, committed, committedHash, enqueued, tx) => {
            calls.push(["setPositions", committed, committedHash, enqueued, tx]);
        },
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const source: BlockSource = {
        getLatestBlockNumber: async () => 120,
        getLatestBlock: async () => ({
            chainId: 1,
            number: 120,
            hash: HASH_A,
            parentHash: HASH_B,
            timestamp: 1,
        }),
        getBlock: async () => ({ chainId: 1, number: 116, hash: HASH_B, parentHash: HASH_C, timestamp: 1 }),
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const blockJobsRepository = createBlockJobsRepository({
        enqueueRange: async (_chainId, from, to, tx) => {
            calls.push(["enqueueRange", from, to, tx]);
        },
        deleteBlockNumberRange: async (_chainId, fromBlock, toBlock, tx) => {
            calls.push(["deleteJobsRange", fromBlock, toBlock, tx]);
            return 0;
        },
    });

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        blockJobsRepository,
        createBlocksRepository(calls),
        createTransactionsRepository(calls),
        createEventsRepository(calls),
        manager,
    );

    await worker.execute();

    expect(getCalls).toBe(1);
    expect(getForUpdateCalls).toBe(1);
    expect(calls).toEqual([
        ["setPositions", 115, HASH_C, 115, transaction],
        ["deleteEventsRange", 100, 115, transaction],
        ["deleteTransactionsRange", 100, 115, transaction],
        ["deleteBlocksRange", 100, 115, transaction],
        ["deleteJobsRange", 100, 115, transaction],
        ["ensureTransactionPartitions", 116, 120, 1000, transaction],
        ["ensureEventPartitions", 116, 120, 1000, transaction],
        ["enqueueRange", 116, 120, transaction],
        ["setLastEnqueued", 120, transaction],
    ]);
});

test.each([null, 116])(
    "head service skips rebase deletes when oldest block does not form a purge range",
    async (oldestBlock) => {
        const calls: unknown[] = [];
        const { manager, transaction } = createPassThroughManager();

        const chainCursorRepository: ChainCursorRepository = {
            get: async () => ({
                chainId: 1,
                lastEnqueuedBlock: 200,
                lastCommittedBlock: 90,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            }),
            getForUpdate: async () => ({
                chainId: 1,
                lastEnqueuedBlock: 200,
                lastCommittedBlock: 90,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            }),
            insert: async () => undefined,
            setLastEnqueued: async (_chainId, block, tx) => {
                calls.push(["setLastEnqueued", block, tx]);
            },
            setPositions: async (_chainId, committed, committedHash, enqueued, tx) => {
                calls.push(["setPositions", committed, committedHash, enqueued, tx]);
            },
            setPositionsAndIncrementReorgVersion: async () => 1,
            advanceLastCommitted: async () => undefined,
        };

        const source: BlockSource = {
            getLatestBlockNumber: async () => 120,
            getLatestBlock: async () => ({
                chainId: 1,
                number: 120,
                hash: HASH_A,
                parentHash: HASH_B,
                timestamp: 1,
            }),
            getBlock: async () => ({ chainId: 1, number: 116, hash: HASH_B, parentHash: HASH_C, timestamp: 1 }),
            getBlockData: async () => {
                throw new Error("not used");
            },
        };

        const blockJobsRepository = createBlockJobsRepository({
            enqueueRange: async (_chainId, from, to, tx) => {
                calls.push(["enqueueRange", from, to, tx]);
            },
            deleteBlockNumberRange: async () => {
                calls.push("deleteJobsRange");
                return 0;
            },
        });

        const worker = new HeadService(
            config,
            source,
            chainCursorRepository,
            blockJobsRepository,
            createBlocksRepository(calls, oldestBlock),
            createTransactionsRepository(calls),
            createEventsRepository(calls),
            manager,
        );

        await worker.execute();

        expect(calls).toEqual([
            ["setPositions", 115, HASH_C, 115, transaction],
            ["ensureTransactionPartitions", 116, 120, 1000, transaction],
            ["ensureEventPartitions", 116, 120, 1000, transaction],
            ["enqueueRange", 116, 120, transaction],
            ["setLastEnqueued", 120, transaction],
        ]);
    },
);

test("head service enqueues without rebase when cursor catches up before transactional check", async () => {
    const calls: unknown[] = [];
    const { manager, transaction } = createPassThroughManager();

    let getCalls = 0;
    let getForUpdateCalls = 0;
    const chainCursorRepository: ChainCursorRepository = {
        get: async () => {
            getCalls += 1;
            return {
                chainId: 1,
                lastEnqueuedBlock: 200,
                lastCommittedBlock: 90,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            };
        },
        getForUpdate: async (_chainId, tx) => {
            getForUpdateCalls += 1;
            expect(tx).toBe(transaction);
            return {
                chainId: 1,
                lastEnqueuedBlock: 115,
                lastCommittedBlock: 115,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            };
        },
        insert: async () => undefined,
        setLastEnqueued: async (_chainId, block, tx) => {
            calls.push(["setLastEnqueued", block, tx]);
        },
        setPositions: async () => {
            calls.push("setPositions");
        },
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const source: BlockSource = {
        getLatestBlockNumber: async () => 120,
        getLatestBlock: async () => ({
            chainId: 1,
            number: 120,
            hash: HASH_A,
            parentHash: HASH_B,
            timestamp: 1,
        }),
        getBlock: async () => ({ chainId: 1, number: 114, hash: HASH_B, parentHash: HASH_C, timestamp: 1 }),
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const blockJobsRepository = createBlockJobsRepository({
        enqueueRange: async (_chainId, from, to, tx) => {
            calls.push(["enqueueRange", from, to, tx]);
        },
    });

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        blockJobsRepository,
        createBlocksRepository(calls),
        createTransactionsRepository(calls),
        createEventsRepository(calls),
        manager,
    );

    await worker.execute();

    expect(getCalls).toBe(1);
    expect(getForUpdateCalls).toBe(1);
    expect(calls).toEqual([
        ["ensureTransactionPartitions", 116, 120, 1000, transaction],
        ["ensureEventPartitions", 116, 120, 1000, transaction],
        ["enqueueRange", 116, 120, transaction],
        ["setLastEnqueued", 120, transaction],
    ]);
});

test("head service defers enqueue when locked cursor needs rebase", async () => {
    const calls: unknown[] = [];
    const { manager } = createPassThroughManager();

    const source: BlockSource = {
        getLatestBlockNumber: async () => 15,
        getLatestBlock: async () => {
            throw new Error("not used");
        },
        getBlock: async () => {
            throw new Error("not used");
        },
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const chainCursorRepository: ChainCursorRepository = {
        get: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 20,
            lastCommittedBlock: 10,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        getForUpdate: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 9,
            lastCommittedBlock: 9,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        insert: async () => undefined,
        setLastEnqueued: async (_chainId, block) => {
            calls.push(["setLastEnqueued", block]);
        },
        setPositions: async () => {
            calls.push("setPositions");
        },
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const blockJobsRepository = createBlockJobsRepository({
        enqueueRange: async (_chainId, from, to) => {
            calls.push(["enqueueRange", from, to]);
        },
    });

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        blockJobsRepository,
        createBlocksRepository(calls),
        createTransactionsRepository(calls),
        createEventsRepository(calls),
        manager,
    );

    await worker.execute();

    expect(calls).toEqual([]);
});

test("head service throws when cursor disappears inside enqueue transaction", async () => {
    const source: BlockSource = {
        getLatestBlockNumber: async () => 12,
        getLatestBlock: async () => {
            throw new Error("not used");
        },
        getBlock: async () => {
            throw new Error("not used");
        },
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const chainCursorRepository: ChainCursorRepository = {
        get: async (_chainId, transaction) => {
            if (transaction) {
                return null;
            }
            return {
                chainId: 1,
                lastEnqueuedBlock: 10,
                lastCommittedBlock: 9,
                lastCommittedHash: HASH_A,
                reorgVersion: 0,
                updatedAt: new Date(),
            };
        },
        getForUpdate: async () => null,
        insert: async () => undefined,
        setLastEnqueued: async () => undefined,
        setPositions: async () => undefined,
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        createBlockJobsRepository(),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager().manager,
    );

    await expect(worker.execute()).rejects.toThrow("Chain cursor not found for chain 1");
});

test("head service throws when cursor disappears inside rebase transaction", async () => {
    const source: BlockSource = {
        getLatestBlockNumber: async () => 120,
        getLatestBlock: async () => ({
            chainId: 1,
            number: 120,
            hash: HASH_A,
            parentHash: HASH_B,
            timestamp: 1,
        }),
        getBlock: async () => ({ chainId: 1, number: 114, hash: HASH_B, parentHash: HASH_C, timestamp: 1 }),
        getBlockData: async () => {
            throw new Error("not used");
        },
    };

    const chainCursorRepository: ChainCursorRepository = {
        get: async () => ({
            chainId: 1,
            lastEnqueuedBlock: 200,
            lastCommittedBlock: 90,
            lastCommittedHash: HASH_A,
            reorgVersion: 0,
            updatedAt: new Date(),
        }),
        getForUpdate: async () => null,
        insert: async () => undefined,
        setLastEnqueued: async () => undefined,
        setPositions: async () => undefined,
        setPositionsAndIncrementReorgVersion: async () => 1,
        advanceLastCommitted: async () => undefined,
    };

    const worker = new HeadService(
        config,
        source,
        chainCursorRepository,
        createBlockJobsRepository(),
        createBlocksRepository(),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager().manager,
    );

    await expect(worker.execute()).rejects.toThrow("Chain cursor not found for chain 1");
});
