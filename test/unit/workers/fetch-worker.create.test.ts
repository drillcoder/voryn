import { expect, test, vi } from "vitest";

import type { BlockSource } from "../../../src/interfaces/block-source.js";
import type { FetchWorkerOptions } from "../../../src/workers/fetch-worker.js";
import { FetchWorker } from "../../../src/workers/fetch-worker.js";
import {
    createNoopBlockJobsRepository,
    createNoopBlocksRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    invokeStartLogMeta,
    invokeTick,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

test("fetch worker create wires service execution", async () => {
    const claimForFetch = vi.fn(async () => null);
    const config: Pick<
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
    const source: BlockSource = {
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
        ...config,
        sourceConfig: { chainId: 1, source },
        overrides: {
            blockJobsRepository: { ...createNoopBlockJobsRepository(), claimForFetch },
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
        },
    });

    await invokeTick(worker);

    expect(claimForFetch).toHaveBeenCalledWith(1, expect.any(String), expect.any(Date));
    const startLogMeta = invokeStartLogMeta(worker);
    expect(typeof startLogMeta.instanceId).toBe("string");
    expect(startLogMeta).toMatchObject({
        chainId: 1,
        fetchBatchSize: 1,
        fetchConcurrency: 1,
        fetchClaimTtlMs: 1000,
        retryMaxAttempts: 3,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1000,
    });
});

const FETCH_ERROR_POSITIVE = "must be a positive safe integer";

test.each([
    { option: { fetchBatchSize: 0 }, error: `Fetch fetchBatchSize ${FETCH_ERROR_POSITIVE}` },
    { option: { fetchConcurrency: Number.NaN }, error: `Fetch fetchConcurrency ${FETCH_ERROR_POSITIVE}` },
    { option: { fetchClaimTtlMs: 0 }, error: `Fetch fetchClaimTtlMs ${FETCH_ERROR_POSITIVE}` },
    { option: { retryMaxAttempts: 0 }, error: `Fetch retryMaxAttempts ${FETCH_ERROR_POSITIVE}` },
    { option: { retryBaseDelayMs: 0 }, error: `Fetch retryBaseDelayMs ${FETCH_ERROR_POSITIVE}` },
    { option: { retryMaxDelayMs: -1 }, error: `Fetch retryMaxDelayMs ${FETCH_ERROR_POSITIVE}` },
    {
        option: { retryBaseDelayMs: 1000, retryMaxDelayMs: 100 },
        error: "Fetch retryMaxDelayMs must not be less than retryBaseDelayMs",
    },
    { option: { delayBetweenTicksMs: -1 }, error: "Fetch delayBetweenTicksMs must be a non-negative safe integer" },
    { option: { chainId: 0 }, error: `Fetch chainId ${FETCH_ERROR_POSITIVE}` },
])("fetch worker create rejects $option", async ({ option, error }) => {
    const { chainId = 1, ...numericOptions } = option;
    const source: BlockSource = {
        getLatestBlockNumber: async () => { throw new Error("not expected"); },
        getLatestBlock: async () => { throw new Error("not expected"); },
        getBlock: async () => { throw new Error("not expected"); },
        getBlockData: async () => { throw new Error("not expected"); },
    };

    await expect(FetchWorker.create({
        logLevel: "error",
        delayBetweenTicksMs: 1000,
        fetchBatchSize: 1,
        fetchConcurrency: 1,
        fetchClaimTtlMs: 1000,
        retryMaxAttempts: 3,
        retryBaseDelayMs: 100,
        retryMaxDelayMs: 1000,
        ...numericOptions,
        sourceConfig: { chainId, source },
        overrides: {
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
        },
    })).rejects.toThrow(error);
});
