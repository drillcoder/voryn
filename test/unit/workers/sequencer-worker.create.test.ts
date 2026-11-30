import { expect, test, vi } from "vitest";

import type { BlockSource } from "../../../src/interfaces/block-source.js";
import type { SequencerWorkerOptions } from "../../../src/workers/sequencer-worker.js";
import { SequencerWorker } from "../../../src/workers/sequencer-worker.js";
import {
    createNoopBlockJobsRepository,
    createNoopBlocksRepository,
    createNoopChainCursorRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    createNoopWorkerCursorsRepository,
    HASH_A,
    invokeStartLogMeta,
    invokeTick,
    leaderLock,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

test("sequencer worker create wires service execution", async () => {
    const getCursor = vi.fn(async () => null);
    const config: Pick<SequencerWorkerOptions, "delayBetweenTicksMs" | "maxBlocksPerTick"> = {
        delayBetweenTicksMs: 1000,
        maxBlocksPerTick: 1,
    };
    const source: BlockSource = {
        getLatestBlockNumber: async () => 0,
        getLatestBlock: async () => ({
            chainId: 10,
            number: 0,
            hash: HASH_A,
            parentHash: HASH_A,
            timestamp: 0,
        }),
        getBlock: async () => ({ chainId: 10, number: 0, hash: HASH_A, parentHash: HASH_A, timestamp: 0 }),
        getBlockData: async () => ({
            block: { chainId: 10, number: 0, hash: HASH_A, parentHash: HASH_A, timestamp: 0 },
            transactions: [],
            logs: [],
        }),
    };

    const worker = await SequencerWorker.create({
        logLevel: "error",
        ...config,
        sourceConfig: { chainId: 10, source },
        overrides: {
            chainCursorRepository: { ...createNoopChainCursorRepository(), get: getCursor },
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            blockJobsRepository: createNoopBlockJobsRepository(),
            workerCursorsRepository: createNoopWorkerCursorsRepository(),
            transactionManager,
            leaderLock,
        },
    });

    await invokeTick(worker);

    expect(getCursor).toHaveBeenCalledWith(10);
    expect(invokeStartLogMeta(worker)).toEqual({
        chainId: 10,
        maxBlocksPerTick: 1,
    });
});

test.each([
    { option: { maxBlocksPerTick: 0 }, error: "Sequencer maxBlocksPerTick must be a positive safe integer" },
    { option: { maxBlocksPerTick: Number.NaN }, error: "Sequencer maxBlocksPerTick must be a positive safe integer" },
    {
        option: { delayBetweenTicksMs: 1.5 },
        error: "Sequencer delayBetweenTicksMs must be a non-negative safe integer",
    },
    { option: { chainId: -1 }, error: "Sequencer chainId must be a positive safe integer" },
])("sequencer worker create rejects $option", async ({ option, error }) => {
    const { chainId = 10, ...numericOptions } = option;
    const source: BlockSource = {
        getLatestBlockNumber: async () => { throw new Error("not expected"); },
        getLatestBlock: async () => { throw new Error("not expected"); },
        getBlock: async () => { throw new Error("not expected"); },
        getBlockData: async () => { throw new Error("not expected"); },
    };

    await expect(SequencerWorker.create({
        logLevel: "error",
        delayBetweenTicksMs: 1000,
        maxBlocksPerTick: 1,
        ...numericOptions,
        sourceConfig: { chainId, source },
        overrides: {
            chainCursorRepository: createNoopChainCursorRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            blockJobsRepository: createNoopBlockJobsRepository(),
            workerCursorsRepository: createNoopWorkerCursorsRepository(),
            transactionManager,
            leaderLock,
        },
    })).rejects.toThrow(error);
});
