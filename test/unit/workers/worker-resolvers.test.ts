import { Pool } from "pg";
import { beforeEach, expect, test, vi } from "vitest";

import { EthersBlockSource } from "../../../src/adapters/ethers-block-source.js";
import type { LeaderLock } from "../../../src/interfaces/leader-lock.js";
import { ConsoleLogger } from "../../../src/loggers/console-logger.js";
import { PostgresBlocksRepository } from "../../../src/repositories/postgres/blocks-repository.js";
import { PostgresLeaderLock } from "../../../src/postgres/leader-lock.js";
import { validatePostgresSchema } from "../../../src/postgres/schema.js";
import type { FetchService } from "../../../src/services/fetch-service.js";
import { EventReactionWorker } from "../../../src/workers/event-reaction-worker.js";
import { FetchWorker } from "../../../src/workers/fetch-worker.js";
import { HeadWorker } from "../../../src/workers/head-worker.js";
import { RetentionWorker } from "../../../src/workers/retention-worker.js";
import { SequencerWorker } from "../../../src/workers/sequencer-worker.js";
import { TransactionReactionWorker } from "../../../src/workers/transaction-reaction-worker.js";
import { buildReactionWorkerLockKey } from "../../../src/workers/worker-lock-keys.js";
import {
    createNoopBlockJobsRepository,
    createNoopBlocksRepository,
    createNoopChainCursorRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    HASH_A,
    invokeTick,
    leaderLock,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";
import type { EventReactionHandler, TransactionReactionHandler } from "../../../src/interfaces/reaction.js";
import type { SingleChainSourceConfig } from "../../../src/interfaces/source-config.js";
import type { WorkerCursorsRepository } from "../../../src/interfaces/repositories.js";
import type { ReactionServiceConfig } from "../../../src/services/reaction-service.js";
import type { FetchWorkerOptions } from "../../../src/workers/fetch-worker.js";
import { RpcPoolManager } from "@drillcoder/ethers-rpc-pool";

vi.mock("../../../src/postgres/schema.js", () => ({
    validatePostgresSchema: vi.fn(async () => undefined),
}));

beforeEach(() => {
    vi.mocked(validatePostgresSchema).mockClear();
});

const fetchConfig: Pick<
    FetchWorkerOptions,
    | "delayBetweenTicksMs"
    | "fetchBatchSize"
    | "fetchClaimTtlMs"
    | "fetchConcurrency"
    | "retryBaseDelayMs"
    | "retryMaxAttempts"
    | "retryMaxDelayMs"
> = {
    delayBetweenTicksMs: 1000,
    fetchBatchSize: 1,
    fetchConcurrency: 1,
    fetchClaimTtlMs: 1000,
    retryMaxAttempts: 3,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 1000,
};

const rpcSourceConfig = (chainId = 1): SingleChainSourceConfig => ({
    network: {
        chainId,
        rpcUrls: ["http://127.0.0.1:8545"],
    },
});

const reactionConfig: ReactionServiceConfig = {
    chainId: 1,
    workerName: "reaction-worker",
    delayBetweenTicksMs: 1000,
    batchSize: 10,
    confirmations: 0,
};

const eventHandler: EventReactionHandler = async () => undefined;

const transactionHandler: TransactionReactionHandler = async () => undefined;

const workerCursorsRepository: WorkerCursorsRepository = {
    get: async () => null,
    listByChain: async () => [],
    delete: async () => false,
    insert: async () => undefined,
    advanceIfVersion: async () => true,
    rewindForReorg: async () => 0,
};

test("fetch worker creates ethers source when an RPC source config is provided", async () => {
    const worker = await FetchWorker.create({
        logLevel: "error",
        ...fetchConfig,
        sourceConfig: rpcSourceConfig(),
        overrides: {
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
        },
    });
    const service = Reflect.get(worker, "service") as FetchService;
    const source = Reflect.get(service, "source") as EthersBlockSource;

    expect(source).toBeInstanceOf(EthersBlockSource);
    expect(validatePostgresSchema).not.toHaveBeenCalled();

    await worker.stop();

    const pool = Reflect.get(source, "pool") as { getSnapshot(): { closed: boolean } };
    expect(pool.getSnapshot().closed).toBe(true);
});

test("fetch worker creates default logger with min level", async () => {
    const worker = await FetchWorker.create({
        ...fetchConfig,
        sourceConfig: rpcSourceConfig(),
        logLevel: "warn",
        overrides: {
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
        },
    });
    const workerLogger = Reflect.get(worker, "logger") as unknown;
    const service = Reflect.get(worker, "service") as FetchService;
    const serviceLogger = Reflect.get(service, "logger") as unknown;

    expect(workerLogger).toBeInstanceOf(ConsoleLogger);
    if (!(workerLogger instanceof ConsoleLogger)) {
        throw new Error("Expected worker logger to be ConsoleLogger");
    }
    expect(Reflect.get(workerLogger, "minLevel")).toBe("warn");
    expect(serviceLogger).toBe(workerLogger);
    await worker.stop();
});

test("fetch worker does not close a custom block source", async () => {
    const close = vi.fn(async () => undefined);
    const source = {
        close,
        getLatestBlockNumber: async () => 0,
        getLatestBlock: async () => {
            throw new Error("not expected");
        },
        getBlock: async () => {
            throw new Error("not expected");
        },
        getBlockData: async () => {
            throw new Error("not expected");
        },
    };
    const worker = await FetchWorker.create({
        logLevel: "error",
        ...fetchConfig,
        sourceConfig: { chainId: 1, source },
        overrides: {
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
        },
    });

    await worker.stop();

    expect(close).not.toHaveBeenCalled();
});

test("RPC-backed workers close their pool when database initialization fails", async () => {
    const initializationError = new Error("schema validation failed");
    const closeSpy = vi.spyOn(RpcPoolManager.prototype, "close");
    const dbUrl = "postgresql://voryn:voryn@127.0.0.1:5432/voryn";
    const sourceConfig = rpcSourceConfig();

    vi.mocked(validatePostgresSchema).mockRejectedValueOnce(initializationError);
    await expect(FetchWorker.create({
        logLevel: "error",
        ...fetchConfig,
        sourceConfig,
        dbUrl,
    })).rejects.toBe(initializationError);

    vi.mocked(validatePostgresSchema).mockRejectedValueOnce(initializationError);
    await expect(HeadWorker.create({
        logLevel: "error",
        delayBetweenTicksMs: 1000,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
        sourceConfig,
        dbUrl,
    })).rejects.toBe(initializationError);

    vi.mocked(validatePostgresSchema).mockRejectedValueOnce(initializationError);
    await expect(SequencerWorker.create({
        logLevel: "error",
        delayBetweenTicksMs: 1000,
        maxBlocksPerTick: 1,
        sourceConfig,
        dbUrl,
    })).rejects.toBe(initializationError);

    expect(closeSpy).toHaveBeenCalledTimes(3);
    closeSpy.mockRestore();
});

test("fetch worker merges db defaults with overrides and returns disposer", async () => {
    const claimForFetch = vi.fn(async () => null);
    const worker = await FetchWorker.create({
        logLevel: "error",
        ...fetchConfig,
        sourceConfig: rpcSourceConfig(),
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            blockJobsRepository: {
                ...createNoopBlockJobsRepository(),
                claimForFetch,
            },
        },
    });
    await invokeTick(worker);

    expect(claimForFetch).toHaveBeenCalledWith(1, expect.any(String), expect.any(Date));
    expect(validatePostgresSchema).toHaveBeenCalledTimes(1);
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test("event reaction worker creates leader lock from worker identity", async () => {
    const worker = await EventReactionWorker.create({
        logLevel: "error",
        ...reactionConfig,
        filter: () => true,
        handler: eventHandler,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            eventsRepository: createNoopEventsRepository(),
            workerCursorsRepository,
        },
    });
    const createdLeaderLock = Reflect.get(worker, "leaderLock") as LeaderLock;

    expect(createdLeaderLock).toBeInstanceOf(PostgresLeaderLock);
    expect(Reflect.get(createdLeaderLock, "lockKey")).toBe(buildReactionWorkerLockKey(
        "event", reactionConfig.chainId, reactionConfig.workerName,
    ));
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test("head worker with dbUrl returns singleton lock and disposer", async () => {
    const worker = await HeadWorker.create({
        logLevel: "error",
        delayBetweenTicksMs: 1000,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
        sourceConfig: rpcSourceConfig(7),
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            leaderLock,
        },
    });
    const resolvedLeaderLock = Reflect.get(worker, "leaderLock") as LeaderLock;

    expect(resolvedLeaderLock).toBe(leaderLock);
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test("sequencer worker with dbUrl returns singleton lock and disposer", async () => {
    const worker = await SequencerWorker.create({
        logLevel: "error",
        delayBetweenTicksMs: 1000,
        maxBlocksPerTick: 1,
        sourceConfig: rpcSourceConfig(7),
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            leaderLock,
        },
    });
    const resolvedLeaderLock = Reflect.get(worker, "leaderLock") as LeaderLock;

    expect(resolvedLeaderLock).toBe(leaderLock);
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test("retention worker with dbUrl returns singleton lock and disposer", async () => {
    const worker = await RetentionWorker.create({
        logLevel: "error",
        chainId: 7,
        delayBetweenTicksMs: 1000,
        retentionDepthBlocks: 1,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            leaderLock,
        },
    });
    const resolvedLeaderLock = Reflect.get(worker, "leaderLock") as LeaderLock;

    expect(resolvedLeaderLock).toBe(leaderLock);
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test("event reaction worker uses override leader lock when provided with dbUrl", async () => {
    const worker = await EventReactionWorker.create({
        logLevel: "error",
        ...reactionConfig,
        filter: () => true,
        handler: eventHandler,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            eventsRepository: createNoopEventsRepository(),
            workerCursorsRepository,
            leaderLock,
        },
    });
    const resolvedLeaderLock = Reflect.get(worker, "leaderLock") as LeaderLock;

    expect(resolvedLeaderLock).toBe(leaderLock);
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test("transaction reaction worker creates leader lock from worker identity", async () => {
    const worker = await TransactionReactionWorker.create({
        logLevel: "error",
        ...reactionConfig,
        filter: () => true,
        handler: transactionHandler,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            workerCursorsRepository,
        },
    });
    const createdLeaderLock = Reflect.get(worker, "leaderLock") as LeaderLock;

    expect(createdLeaderLock).toBeInstanceOf(PostgresLeaderLock);
    expect(Reflect.get(createdLeaderLock, "lockKey")).toBe(buildReactionWorkerLockKey(
        "transaction", reactionConfig.chainId, reactionConfig.workerName,
    ));
    expect(Reflect.get(createdLeaderLock, "lockKey")).not.toBe(buildReactionWorkerLockKey(
        "event", reactionConfig.chainId, reactionConfig.workerName,
    ));
    expect(Reflect.get(worker, "cleanupFn")).toBeDefined();
    await worker.stop();
});

test.each(["event", "transaction"] as const)(
    "%s reaction uses the default blocks repository and permits an override", async (streamType) => {
        const oldestSpy = vi.spyOn(PostgresBlocksRepository.prototype, "getOldestBlockNumber").mockResolvedValue(null);
        const chainCursorRepository = {
            ...createNoopChainCursorRepository(),
            get: async () => ({ chainId: 1, lastEnqueuedBlock: 10, lastCommittedBlock: 10,
                lastCommittedHash: HASH_A, reorgVersion: 0, updatedAt: new Date() }),
        };
        const cursors = {
            ...workerCursorsRepository,
            get: async () => ({ workerName: reactionConfig.workerName, chainId: 1, streamType,
                position: { lastBlockNumber: 10, lastTransactionIndex: -1, lastLogIndex: -1 },
                reorgVersion: 0, updatedAt: new Date() }),
        };
        const oldestOverride = vi.fn(async () => null);
        try {
            for (const useOverride of [false, true]) {
                const common = {
                    logLevel: "error" as const, ...reactionConfig,
                    dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
                };
                const overrides = {
                    chainCursorRepository, workerCursorsRepository: cursors,
                    ...(useOverride ? { blocksRepository: {
                        ...createNoopBlocksRepository(), getOldestBlockNumber: oldestOverride,
                    } } : {}),
                };
                const worker = streamType === "event"
                    ? await EventReactionWorker.create({ ...common, filter: () => true, handler: eventHandler,
                        overrides: { ...overrides, eventsRepository: createNoopEventsRepository() } })
                    : await TransactionReactionWorker.create({
                        ...common, filter: () => true, handler: transactionHandler,
                        overrides: { ...overrides, transactionsRepository: createNoopTransactionsRepository() } });
                await invokeTick(worker);
                await worker.stop();
            }
            expect(oldestSpy).toHaveBeenCalledExactlyOnceWith(1);
            expect(oldestOverride).toHaveBeenCalledExactlyOnceWith(1);
        } finally {
            oldestSpy.mockRestore();
        }
    },
);

const dbUrl = "postgresql://voryn:voryn@127.0.0.1:5432/voryn";
const customDependencies = (lock: LeaderLock) => ({
    chainCursorRepository: createNoopChainCursorRepository(),
    blocksRepository: createNoopBlocksRepository(),
    blockJobsRepository: createNoopBlockJobsRepository(),
    eventsRepository: createNoopEventsRepository(),
    transactionsRepository: createNoopTransactionsRepository(),
    workerCursorsRepository,
    transactionManager,
    leaderLock: lock,
});

const databaseFactories = [
    { name: "event", create: (lock: LeaderLock, url?: string, confirmations = 0) =>
        EventReactionWorker.create({ ...reactionConfig, confirmations, logLevel: "error",
            filter: () => true,
            handler: eventHandler, dbUrl: url, overrides: customDependencies(lock) }) },
    { name: "transaction", create: (lock: LeaderLock, url?: string, confirmations = 0) =>
        TransactionReactionWorker.create({ ...reactionConfig, confirmations, logLevel: "error",
            filter: () => true,
            handler: transactionHandler, dbUrl: url, overrides: customDependencies(lock) }) },
    { name: "retention", create: (lock: LeaderLock, url?: string) =>
        RetentionWorker.create({ chainId: 1, delayBetweenTicksMs: 1000, retentionDepthBlocks: 10,
            logLevel: "error", dbUrl: url, overrides: customDependencies(lock) }) },
];

const rpcFactories = [
    { name: "head", create: (lock: LeaderLock, url?: string) => HeadWorker.create({
        delayBetweenTicksMs: 1000, depthBlocks: 10, partitionSizeBlocks: 1000, logLevel: "error",
        sourceConfig: rpcSourceConfig(), dbUrl: url, overrides: customDependencies(lock),
    }) },
    { name: "sequencer", create: (lock: LeaderLock, url?: string) => SequencerWorker.create({
        delayBetweenTicksMs: 1000, maxBlocksPerTick: 1, logLevel: "error",
        sourceConfig: rpcSourceConfig(), dbUrl: url, overrides: customDependencies(lock),
    }) },
];

const failingLock = (error: Error): LeaderLock => ({
    ...leaderLock,
    onLost: () => { throw error; },
});

test.each(databaseFactories.slice(0, 2))("$name closes its database pool for invalid confirmations",
async ({ create }) => {
    const end = vi.spyOn(Pool.prototype, "end").mockResolvedValue();
    try {
        const creation = create(leaderLock, dbUrl, -1);
        await expect(creation).rejects.toThrow("Reaction confirmations must be a non-negative safe integer");
        expect(end).toHaveBeenCalledTimes(1);
    } finally {
        end.mockRestore();
    }
});

test.each([...databaseFactories, ...rpcFactories])("$name cleans up after constructor failure", async ({ create }) => {
    const error = new Error("lock registration failed");
    const end = vi.spyOn(Pool.prototype, "end").mockResolvedValue();
    const close = vi.spyOn(RpcPoolManager.prototype, "close");
    try {
        await expect(create(failingLock(error), dbUrl)).rejects.toBe(error);
        expect(end).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(rpcFactories.some(factory => factory.create === create) ? 1 : 0);
    } finally {
        end.mockRestore();
        close.mockRestore();
    }
});

test.each([...databaseFactories, ...rpcFactories])("$name preserves creation and cleanup errors",
async ({ create }) => {
    const error = new Error("lock registration failed");
    const cleanupError = new Error("pool close failed");
    const end = vi.spyOn(Pool.prototype, "end").mockRejectedValue(cleanupError);
    const close = vi.spyOn(RpcPoolManager.prototype, "close");
    try {
        await expect(create(failingLock(error), dbUrl)).rejects.toMatchObject({
            errors: [error, cleanupError],
        });
        expect(end).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(rpcFactories.some(factory => factory.create === create) ? 1 : 0);
    } finally {
        end.mockRestore();
        close.mockRestore();
    }
});

test.each(databaseFactories)("$name leaves supplied resources open after failure", async ({ create }) => {
    const error = new Error("lock registration failed");
    const end = vi.spyOn(Pool.prototype, "end");
    const release = vi.fn(async () => undefined);
    try {
        await expect(create({ ...failingLock(error), release })).rejects.toBe(error);
        expect(end).not.toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
    } finally {
        end.mockRestore();
    }
});

test.each(databaseFactories)("$name closes its pool only when stopped after successful creation",
async ({ create }) => {
    const end = vi.spyOn(Pool.prototype, "end").mockResolvedValue();
    try {
        const worker = await create(leaderLock, dbUrl);
        expect(end).not.toHaveBeenCalled();
        await worker.stop();
        expect(end).toHaveBeenCalledTimes(1);
    } finally {
        end.mockRestore();
    }
});

test.each([false, true])("fetch cleans both resources after configuration failure (cleanup fails: %s)",
async (cleanupFails) => {
    const error = new Error("configuration read failed");
    const cleanupError = new Error("pool close failed");
    const end = vi.spyOn(Pool.prototype, "end");
    if (cleanupFails) {
        end.mockRejectedValue(cleanupError);
    } else {
        end.mockResolvedValue();
    }
    const close = vi.spyOn(RpcPoolManager.prototype, "close");
    try {
        const creation = FetchWorker.create({
            ...fetchConfig, logLevel: "error", sourceConfig: rpcSourceConfig(), dbUrl,
            get fetchBatchSize(): number { throw error; },
        });
        if (cleanupFails) {
            await expect(creation).rejects.toBeInstanceOf(AggregateError);
            await expect(creation).rejects.toMatchObject({ errors: [error, cleanupError] });
        } else {
            await expect(creation).rejects.toBe(error);
        }
        expect(end).toHaveBeenCalledTimes(1);
        expect(close).toHaveBeenCalledTimes(1);
    } finally {
        end.mockRestore();
        close.mockRestore();
    }
});
