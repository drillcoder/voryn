import { expect, test, vi } from "vitest";

import type { RetentionWorkerOptions } from "../../../src/workers/retention-worker.js";
import { RetentionWorker } from "../../../src/workers/retention-worker.js";
import {
    createNoopBlockJobsRepository,
    createNoopChainCursorRepository,
    createNoopBlocksRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    invokeStartLogMeta,
    invokeTick,
    leaderLock,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

test("retention worker create wires service execution", async () => {
    const getCursor = vi.fn(async () => null);
    const config: Pick<RetentionWorkerOptions, "chainId" | "delayBetweenTicksMs" | "retentionDepthBlocks"> = {
        chainId: 11,
        delayBetweenTicksMs: 1000,
        retentionDepthBlocks: 100,
    };

    const worker = await RetentionWorker.create({
        logLevel: "error",
        ...config,
        overrides: {
            chainCursorRepository: { ...createNoopChainCursorRepository(), getForUpdate: getCursor },
            blockJobsRepository: createNoopBlockJobsRepository(),
            blocksRepository: createNoopBlocksRepository(),
            transactionsRepository: createNoopTransactionsRepository(),
            eventsRepository: createNoopEventsRepository(),
            transactionManager,
            leaderLock,
        },
    });

    await invokeTick(worker);

    expect(getCursor).toHaveBeenCalledWith(11, expect.anything());
    expect(invokeStartLogMeta(worker)).toEqual({
        chainId: 11,
        retentionDepthBlocks: 100,
    });
});

const RETENTION_DEPTH_ERROR = "Retention retentionDepthBlocks must be a positive safe integer";

test.each([
    { option: { retentionDepthBlocks: 0 }, error: RETENTION_DEPTH_ERROR },
    { option: { retentionDepthBlocks: Number.NaN }, error: RETENTION_DEPTH_ERROR },
    { option: { delayBetweenTicksMs: -1 }, error: "Retention delayBetweenTicksMs must be a non-negative safe integer" },
    { option: { chainId: 0 }, error: "Retention chainId must be a positive safe integer" },
])("retention worker create rejects $option", async ({ option, error }) => {
    await expect(RetentionWorker.create({
        logLevel: "error",
        chainId: 11,
        delayBetweenTicksMs: 1000,
        retentionDepthBlocks: 100,
        ...option,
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
