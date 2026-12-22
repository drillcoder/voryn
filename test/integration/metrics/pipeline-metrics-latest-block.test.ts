import { afterAll, beforeAll, expect, test } from "vitest";

import { noopLogger } from "../../../src/interfaces/logger.js";
import { PipelineMetrics } from "../../../src/metrics/pipeline-metrics.js";
import { PostgresBlockJobsRepository } from "../../../src/repositories/postgres/block-jobs-repository.js";
import { PostgresBlocksRepository } from "../../../src/repositories/postgres/blocks-repository.js";
import { PostgresChainCursorRepository } from "../../../src/repositories/postgres/chain-cursor-repository.js";
import { PostgresWorkerCursorsRepository } from "../../../src/repositories/postgres/worker-cursors-repository.js";
import { CHAIN_ID, hashFromNumber } from "../helpers/fixtures.js";
import { startLatestBlockRpcServer } from "../helpers/latest-block-rpc-server.js";
import type { IsolatedDbContext } from "../helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../helpers/test-db.js";

const SNAPSHOT_COUNT = 20;
let db: IsolatedDbContext;

beforeAll(async () => {
    db = await createIsolatedDbContext(getRequiredDatabaseUrl());
});

afterAll(async () => {
    await db.close();
});

test("metrics report the highest latest block when one endpoint lags", async () => {
    const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
    await chainCursorRepository.insert({
        chainId: CHAIN_ID,
        lastEnqueuedBlock: 42,
        lastCommittedBlock: 42,
        lastCommittedHash: hashFromNumber(42),
        reorgVersion: 0,
    });
    const servers = await Promise.all([
        startLatestBlockRpcServer({ blockNumber: 37 }),
        startLatestBlockRpcServer({ blockNumber: 42 }),
    ]);
    const metrics = await PipelineMetrics.create({
        logger: noopLogger,
        sourceConfig: { networks: [{ chainId: CHAIN_ID, rpcUrls: servers.map(({ url }) => url) }] },
        overrides: {
            chainCursorRepository,
            blockJobsRepository: new PostgresBlockJobsRepository(db.pool),
            blocksRepository: new PostgresBlocksRepository(db.pool),
            workerCursorsRepository: new PostgresWorkerCursorsRepository(db.pool),
        },
    });

    try {
        for (let index = 0; index < SNAPSHOT_COUNT; index += 1) {
            const { chains } = await metrics.get();
            expect(chains).toHaveLength(1);
            expect(chains[0]).toMatchObject({
                latestBlock: 42,
                stages: { head: { block: 42, lagBlocks: 0 } },
            });
        }
    } finally {
        await metrics.close();
        await Promise.all(servers.map(async (server) => server.close()));
    }
});
