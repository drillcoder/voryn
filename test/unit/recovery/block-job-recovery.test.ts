import { beforeEach, expect, test, vi } from "vitest";

import { Pool } from "pg";

import type { BlockJobsRepository } from "../../../src/interfaces/repositories.js";
import { validatePostgresSchema } from "../../../src/postgres/schema.js";
import { BlockJobRecovery } from "../../../src/recovery/block-job-recovery.js";
import { PostgresBlockJobsRepository } from "../../../src/repositories/postgres/block-jobs-repository.js";
import { createNoopBlockJobsRepository } from "../helpers/pipeline-test-helpers.js";

vi.mock("../../../src/postgres/schema.js", () => ({
    validatePostgresSchema: vi.fn(async () => undefined),
}));

interface BlockJobRecoveryInternals {
    service: {
        blockJobsRepository: BlockJobsRepository;
    };
}

beforeEach(() => {
    vi.clearAllMocks();
});

test("block job recovery create wires retry execution", async () => {
    const retryFailed = vi.fn(async () => 2);
    const blockJobsRepository: BlockJobsRepository = {
        ...createNoopBlockJobsRepository(),
        retryFailed,
    };
    const recovery = await BlockJobRecovery.create({
        logLevel: "error",
         chainId: 7 ,
        overrides: { blockJobsRepository },
    });

    const result = await recovery.retryFailedBlockRange(10, 11);

    await recovery.close();

    expect(retryFailed).toHaveBeenCalledWith(7, 10, 11);
    expect(result.retried).toBe(2);
});

test("block job recovery retries one block", async () => {
    const retryFailed = vi.fn(async () => 1);
    const blockJobsRepository: BlockJobsRepository = {
        ...createNoopBlockJobsRepository(),
        retryFailed,
    };
    const recovery = await BlockJobRecovery.create({
        logLevel: "error",
         chainId: 7 ,
        overrides: { blockJobsRepository },
    });

    const result = await recovery.retryFailedBlock(10);

    await recovery.close();

    expect(retryFailed).toHaveBeenCalledWith(7, 10, 10);
    expect(result.retried).toBe(1);
});

test("block job recovery retries all failed blocks", async () => {
    const retryAllFailed = vi.fn(async () => 4);
    const blockJobsRepository: BlockJobsRepository = {
        ...createNoopBlockJobsRepository(),
        retryAllFailed,
    };
    const recovery = await BlockJobRecovery.create({
        logLevel: "error",
         chainId: 7 ,
        overrides: { blockJobsRepository },
    });

    const result = await recovery.retryAllFailedBlocks();

    await recovery.close();

    expect(retryAllFailed).toHaveBeenCalledWith(7);
    expect(result.retried).toBe(4);
});

test("block job recovery merges db defaults with overrides and returns disposer", async () => {
    const blockJobsRepository = createNoopBlockJobsRepository();
    const endSpy = vi.spyOn(Pool.prototype, "end");
    const recovery = await BlockJobRecovery.create({
        logLevel: "error",
         chainId: 7 ,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
        overrides: {
            blockJobsRepository,
        },
    });
    const recoveryInternals = recovery as unknown as BlockJobRecoveryInternals;

    expect(recoveryInternals.service.blockJobsRepository).toBe(blockJobsRepository);
    expect(validatePostgresSchema).toHaveBeenCalledTimes(1);

    await recovery.close();

    expect(endSpy).toHaveBeenCalledTimes(1);
    endSpy.mockRestore();
});

test("block job recovery builds postgres repository by default with db url", async () => {
    const endSpy = vi.spyOn(Pool.prototype, "end");
    const recovery = await BlockJobRecovery.create({
        logLevel: "error",
         chainId: 7 ,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
    });
    const recoveryInternals = recovery as unknown as BlockJobRecoveryInternals;

    expect(recoveryInternals.service.blockJobsRepository).toBeInstanceOf(PostgresBlockJobsRepository);

    await recovery.close();

    endSpy.mockRestore();
});

test.each([0, -1, 1.5, Number.NaN])("block job recovery create rejects chain id %p before creating its pool", async (
    chainId,
) => {
    await expect(BlockJobRecovery.create({
        logLevel: "error",
        chainId,
        dbUrl: "postgresql://voryn:voryn@127.0.0.1:5432/voryn",
    })).rejects.toThrow("BlockJobRecovery chainId must be a positive safe integer");
    expect(validatePostgresSchema).not.toHaveBeenCalled();
});
