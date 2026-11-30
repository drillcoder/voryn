import { expect, test, vi } from "vitest";

import type { BlockSource } from "../../../src/interfaces/block-source.js";
import type { Logger } from "../../../src/interfaces/logger.js";
import type { HeadWorkerOptions } from "../../../src/workers/head-worker.js";
import { HeadWorker } from "../../../src/workers/head-worker.js";
import { asHash32 } from "../../../src/utils/hex.js";
import {
    createNoopBlockJobsRepository,
    createNoopBlocksRepository,
    createNoopChainCursorRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    invokeStartLogMeta,
    invokeTick,
    leaderLock,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

test("head worker create wires service execution", async () => {
    const getLatestBlockNumber = vi.fn(async () => 0);
    const debug = vi.fn<(message: string, meta?: Record<string, unknown>) => unknown>();
    const logger: Logger = {
        debug,
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
    };
    const config: Pick<HeadWorkerOptions, "delayBetweenTicksMs" | "depthBlocks" | "partitionSizeBlocks"> = {
        delayBetweenTicksMs: 1000,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
    };
    const source: BlockSource = {
        getLatestBlockNumber,
        getLatestBlock: async () => {
            throw new Error("not expected");
        },
        getBlock: async () => ({
            chainId: 7,
            number: 0,
            hash: asHash32("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
            parentHash: asHash32("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
            timestamp: 0,
        }),
        getBlockData: async () => {
            throw new Error("not expected");
        },
    };

    const worker = await HeadWorker.create({
        logger,
        ...config,
        sourceConfig: { chainId: 7, source },
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
            leaderLock,
        },
    });

    await invokeTick(worker);

    expect(getLatestBlockNumber).toHaveBeenCalledWith(7);
    expect(debug.mock.calls.map(([message]) => message)).toEqual([
        "head_latest_block_number_load_completed",
        "head_tick_observed",
        "head_cursor_initialization_required",
    ]);
    expect(invokeStartLogMeta(worker)).toEqual({
        chainId: 7,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
    });
});

test("head worker reports an invalid initialBlock from its tick without creating a cursor", async () => {
    const insert = vi.fn(async () => undefined);
    const enqueueRange = vi.fn(async () => undefined);
    const error = vi.fn();
    const source: BlockSource = {
        getLatestBlockNumber: async () => 100,
        getLatestBlock: async () => { throw new Error("not expected"); },
        getBlock: async () => { throw new Error("not expected"); },
        getBlockData: async () => { throw new Error("not expected"); },
    };
    const worker = await HeadWorker.create({
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error },
        sourceConfig: { chainId: 7, source },
        delayBetweenTicksMs: 1000,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
        initialBlock: 90,
        overrides: {
            chainCursorRepository: { ...createNoopChainCursorRepository(), insert },
            blockJobsRepository: { ...createNoopBlockJobsRepository(), enqueueRange },
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
            leaderLock,
        },
    });

    await worker.start();
    await worker.stop();

    expect(error).toHaveBeenCalledWith("worker_tick_failed", {
        worker: "head:7",
        error: "Head initialBlock 90 is outside available window [91, 100]",
    });
    expect(insert).not.toHaveBeenCalled();
    expect(enqueueRange).not.toHaveBeenCalled();
});

interface InvalidHeadOption {
    option: Partial<Pick<HeadWorkerOptions, "delayBetweenTicksMs" | "depthBlocks" | "partitionSizeBlocks">> & {
        chainId?: number;
    };
    error: string;
}

test.each<InvalidHeadOption>([
    { option: { partitionSizeBlocks: 0 }, error: "Head partitionSizeBlocks must be a positive safe integer" },
    { option: { partitionSizeBlocks: 1.5 }, error: "Head partitionSizeBlocks must be a positive safe integer" },
    { option: { depthBlocks: Number.NaN }, error: "Head depthBlocks must be a positive safe integer" },
    { option: { depthBlocks: 0 }, error: "Head depthBlocks must be a positive safe integer" },
    { option: { delayBetweenTicksMs: -1 }, error: "Head delayBetweenTicksMs must be a non-negative safe integer" },
    { option: { chainId: 0 }, error: "Head chainId must be a positive safe integer" },
])("head worker create rejects $option", async ({ option, error }) => {
    const source: BlockSource = {
        getLatestBlockNumber: async () => { throw new Error("not expected"); },
        getLatestBlock: async () => { throw new Error("not expected"); },
        getBlock: async () => { throw new Error("not expected"); },
        getBlockData: async () => { throw new Error("not expected"); },
    };
    const { chainId = 7, ...numericOptions } = option;

    await expect(HeadWorker.create({
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        sourceConfig: { chainId, source },
        delayBetweenTicksMs: 1000,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
        ...numericOptions,
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
            leaderLock,
        },
    })).rejects.toThrow(error);
});

test("head worker create accepts a zero delay between ticks", async () => {
    const worker = await HeadWorker.create({
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        sourceConfig: {
            chainId: 7,
            source: {
                getLatestBlockNumber: async () => { throw new Error("not expected"); },
                getLatestBlock: async () => { throw new Error("not expected"); },
                getBlock: async () => { throw new Error("not expected"); },
                getBlockData: async () => { throw new Error("not expected"); },
            },
        },
        delayBetweenTicksMs: 0,
        depthBlocks: 10,
        partitionSizeBlocks: 1000,
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
            leaderLock,
        },
    });

    expect(worker).toBeInstanceOf(HeadWorker);
});
