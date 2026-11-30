import type { Mock } from "vitest";
import { expect, test, vi } from "vitest";

import type { DbExecutor } from "../../../src/interfaces/db.js";
import type { Logger } from "../../../src/interfaces/logger.js";
import type { RetentionServiceConfig } from "../../../src/services/retention-service.js";
import type { PartitionRange } from "../../../src/interfaces/pipeline.js";
import type {
    BlockJobsRepository,
    BlocksRepository,
    ChainCursorRepository,
    EventsRepository,
    TransactionsRepository,
} from "../../../src/interfaces/repositories.js";
import type { TransactionManager } from "../../../src/interfaces/transaction-manager.js";
import { RetentionService } from "../../../src/services/retention-service.js";
import { asHash32 } from "../../../src/utils/hex.js";

const HASH_A = asHash32("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

const config: RetentionServiceConfig = {
    chainId: 1,
    delayBetweenTicksMs: 1000,
    retentionDepthBlocks: 42,
};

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

const createPassThroughManager = (): TransactionManager => {
    const transaction: DbExecutor = { query: async () => ({ rows: [], rowCount: 0 }) };

    return { run: async (callback) => callback(transaction) };
};

const createCursorRepository = (lastCommittedBlock = 90): ChainCursorRepository => ({
    get: async () => null,
    getForUpdate: async () => ({
        chainId: 1,
        lastEnqueuedBlock: 100,
        lastCommittedBlock,
        lastCommittedHash: HASH_A,
        reorgVersion: 0,
        updatedAt: new Date(),
    }),
    insert: async () => undefined,
    setLastEnqueued: async () => undefined,
    setPositions: async () => undefined,
    setPositionsAndIncrementReorgVersion: async () => 1,
    advanceLastCommitted: async () => undefined,
});

const createMissingCursorRepository = (): ChainCursorRepository => ({
    get: async () => null,
    getForUpdate: async () => null,
    insert: async () => undefined,
    setLastEnqueued: async () => undefined,
    setPositions: async () => undefined,
    setPositionsAndIncrementReorgVersion: async () => 1,
    advanceLastCommitted: async () => undefined,
});

const createBlockJobsRepository = (
    deleted: number,
    deleteBlockNumberRange: BlockJobsRepository["deleteBlockNumberRange"] = async () => deleted,
): BlockJobsRepository => ({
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
    deleteBlockNumberRange,
});

const createBlocksRepository = (
    deleted: number,
    oldestBlockNumber: number | null = 48,
    deleteBlockNumberRange: BlocksRepository["deleteBlockNumberRange"] = async () => deleted,
): BlocksRepository => ({
    insert: async () => undefined,
    get: async () => null,
    getProgress: async () => null,
    getOldestBlockNumber: async () => oldestBlockNumber,
    deleteBlockNumberRange,
    deleteByBlockNumber: async () => 0,
});

const DEFAULT_RANGES: PartitionRange[] = [
    { fromBlock: 30, toBlockExclusive: 40 },
    { fromBlock: 20, toBlockExclusive: 30 },
    { fromBlock: 40, toBlockExclusive: 50 },
];

const createTransactionsRepository = (
    dropPartitionsThrough: TransactionsRepository["dropPartitionsThrough"] = async () => 2,
): TransactionsRepository => ({
    listAfterPosition: async () => [],
    insertMany: async () => undefined,
    deleteBlockNumberRange: async () => 0,
    deleteByBlockNumber: async () => 0,
    listPartitionRanges: async () => [],
    ensurePartitions: async () => [],
    dropPartitionsThrough,
});

const createEventsRepository = (
    ranges: PartitionRange[] = DEFAULT_RANGES,
    dropPartitionsThrough: EventsRepository["dropPartitionsThrough"] = async () => 2,
): EventsRepository => ({
    listAfterPosition: async () => [],
    insertMany: async () => undefined,
    deleteBlockNumberRange: async () => 0,
    deleteByBlockNumber: async () => 0,
    listPartitionRanges: async () => ranges,
    ensurePartitions: async () => [],
    dropPartitionsThrough,
});

const EMPTY_RESULT = {
    deletedBlockJobs: 0,
    deletedBlocks: 0,
    droppedTransactionPartitions: 0,
    droppedEventPartitions: 0,
    alignedPurgeToBlock: null,
};

test("retention service purges up to the last complete partition and logs result", async () => {
    const { logger, debug, info } = createLogger();
    const deleteBlockJobs = vi.fn(async () => 4);
    const deleteBlocks = vi.fn(async () => 3);
    const dropTransactionPartitions = vi.fn(async () => 2);
    const dropEventPartitions = vi.fn(async () => 3);
    const cursorRepository = createCursorRepository();
    const getForUpdate = vi.spyOn(cursorRepository, "getForUpdate");
    const get = vi.spyOn(cursorRepository, "get");
    const worker = new RetentionService(
        config,
        cursorRepository,
        createBlockJobsRepository(4, deleteBlockJobs),
        createBlocksRepository(3, 25, deleteBlocks),
        createTransactionsRepository(dropTransactionPartitions),
        createEventsRepository(DEFAULT_RANGES, dropEventPartitions),
        createPassThroughManager(),
        logger,
    );

    await worker.execute();

    expect(getForUpdate).toHaveBeenCalledExactlyOnceWith(1, expect.any(Object));
    expect(get).not.toHaveBeenCalled();
    expect(deleteBlockJobs).toHaveBeenCalledWith(1, 25, 39, expect.any(Object));
    expect(deleteBlocks).toHaveBeenCalledWith(1, 25, 39, expect.any(Object));
    expect(dropTransactionPartitions).toHaveBeenCalledWith(1, 39, expect.any(Object));
    expect(dropEventPartitions).toHaveBeenCalledWith(1, 39, expect.any(Object));
    expect(info).toHaveBeenCalledWith("retention_purged", {
        chainId: 1,
        depthBlocks: 42,
        deletedBlockJobs: 4,
        deletedBlocks: 3,
        droppedTransactionPartitions: 2,
        droppedEventPartitions: 3,
        alignedPurgeToBlock: 39,
    });
    for (const stage of ["voryn_block_jobs", "voryn_blocks", "voryn_transactions", "voryn_events"]) {
        expect(debug).toHaveBeenCalledWith("retention_purge_stage_started", {
            chainId: 1,
            depthBlocks: 42,
            stage,
            fromBlock: 25,
            toBlock: 39,
        });
    }
});

test("retention service uses the purge block when it ends a partition", async () => {
    const dropEventPartitions = vi.fn(async () => 1);
    const worker = new RetentionService(
        config,
        createCursorRepository(91),
        createBlockJobsRepository(0),
        createBlocksRepository(0, 40),
        createTransactionsRepository(),
        createEventsRepository([{ fromBlock: 40, toBlockExclusive: 50 }], dropEventPartitions),
        createPassThroughManager(),
    );

    await worker.execute();

    expect(dropEventPartitions).toHaveBeenCalledWith(1, 49, expect.any(Object));
});

test("retention service skips when no partition is fully below the purge block", async () => {
    const { logger, debug, info } = createLogger();
    const deleteBlocks = vi.fn(async () => 99);
    const dropTransactionPartitions = vi.fn(async () => 1);
    const dropEventPartitions = vi.fn(async () => 1);
    const worker = new RetentionService(
        config,
        createCursorRepository(),
        createBlockJobsRepository(99),
        createBlocksRepository(99, 40, deleteBlocks),
        createTransactionsRepository(dropTransactionPartitions),
        createEventsRepository([{ fromBlock: 40, toBlockExclusive: 50 }], dropEventPartitions),
        createPassThroughManager(),
        logger,
    );

    await worker.execute();

    expect(deleteBlocks).not.toHaveBeenCalled();
    expect(dropTransactionPartitions).not.toHaveBeenCalled();
    expect(dropEventPartitions).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith("retention_purge_skipped_no_complete_partition", {
        chainId: 1,
        depthBlocks: 42,
        lastCommittedBlock: 90,
        oldestBlock: 40,
        purgeToBlock: 48,
    });
    expect(info).toHaveBeenCalledWith("retention_purged", { chainId: 1, depthBlocks: 42, ...EMPTY_RESULT });
});

test("retention service propagates partition drop errors", async () => {
    const worker = new RetentionService(
        config,
        createCursorRepository(),
        createBlockJobsRepository(1),
        createBlocksRepository(1, 25),
        createTransactionsRepository(),
        createEventsRepository(DEFAULT_RANGES, async () => { throw new Error("lock timeout"); }),
        createPassThroughManager(),
    );

    await expect(worker.execute()).rejects.toThrow("lock timeout");
});

test("retention service logs zero deletions when oldest block is missing", async () => {
    const { logger, debug, info } = createLogger();
    const worker = new RetentionService(
        config,
        createCursorRepository(),
        createBlockJobsRepository(99),
        createBlocksRepository(99, null),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager(),
        logger,
    );

    await worker.execute();

    expect(info).toHaveBeenCalledWith("retention_purged", { chainId: 1, depthBlocks: 42, ...EMPTY_RESULT });
    expect(debug).toHaveBeenCalledWith("retention_purge_skipped_no_blocks", {
        chainId: 1,
        depthBlocks: 42,
        lastCommittedBlock: 90,
        purgeToBlock: 48,
    });
});

test("retention service logs zero deletions when oldest block is after purge block", async () => {
    const { logger, info } = createLogger();
    const worker = new RetentionService(
        config,
        createCursorRepository(),
        createBlockJobsRepository(99),
        createBlocksRepository(99, 49),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager(),
        logger,
    );

    await worker.execute();

    expect(info).toHaveBeenCalledWith("retention_purged", { chainId: 1, depthBlocks: 42, ...EMPTY_RESULT });
});

test("retention service logs zero deletions when cursor is missing", async () => {
    const { logger, info } = createLogger();
    const worker = new RetentionService(
        config,
        createMissingCursorRepository(),
        createBlockJobsRepository(99),
        createBlocksRepository(99),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager(),
        logger,
    );

    await worker.execute();

    expect(info).toHaveBeenCalledWith("retention_purged", { chainId: 1, depthBlocks: 42, ...EMPTY_RESULT });
});

test("retention service logs zero deletions when purge block is negative", async () => {
    const { logger, info } = createLogger();
    const worker = new RetentionService(
        { ...config, retentionDepthBlocks: 1000 },
        createCursorRepository(5),
        createBlockJobsRepository(99),
        createBlocksRepository(99),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager(),
        logger,
    );

    await worker.execute();

    expect(info).toHaveBeenCalledWith("retention_purged", { chainId: 1, depthBlocks: 1000, ...EMPTY_RESULT });
});

test("retention service uses noop logger by default", async () => {
    const worker = new RetentionService(
        config,
        createCursorRepository(),
        createBlockJobsRepository(0),
        createBlocksRepository(0),
        createTransactionsRepository(),
        createEventsRepository(),
        createPassThroughManager(),
    );

    await expect(worker.execute()).resolves.toBeUndefined();
});
