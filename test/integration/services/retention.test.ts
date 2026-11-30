import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
} from "vitest";

import { PostgresTransactionManager } from "../../../src/postgres/transaction-manager.js";
import { PostgresBlockJobsRepository } from "../../../src/repositories/postgres/block-jobs-repository.js";
import { PostgresBlocksRepository } from "../../../src/repositories/postgres/blocks-repository.js";
import { PostgresChainCursorRepository } from "../../../src/repositories/postgres/chain-cursor-repository.js";
import { PostgresEventsRepository } from "../../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../../src/repositories/postgres/transactions-repository.js";
import { RetentionService } from "../../../src/services/retention-service.js";
import { buildFetchedBlock, CHAIN_ID, hashFromNumber } from "../helpers/fixtures.js";
import type { IsolatedDbContext } from "../helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../helpers/test-db.js";

const DATABASE_URL = getRequiredDatabaseUrl();
const PARTITION_SIZE_BLOCKS = 5;

describe("integration services: retention", () => {
    let db: IsolatedDbContext;

    beforeAll(async () => {
        db = await createIsolatedDbContext(DATABASE_URL);
    });

    beforeEach(async () => {
        await db.truncatePipelineTables();
        await db.createDataPartitions(CHAIN_ID, 80, 104, PARTITION_SIZE_BLOCKS);
    });

    afterAll(async () => {
        await db.close();
    });

    const insertCursor = async (lastCommittedBlock: number): Promise<void> => {
        await new PostgresChainCursorRepository(db.pool).insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: lastCommittedBlock,
            lastCommittedBlock,
            lastCommittedHash: hashFromNumber(lastCommittedBlock),
            reorgVersion: 0,
        });
    };

    const insertBlockData = async (fromBlock: number, toBlock: number): Promise<void> => {
        const blocksRepository = new PostgresBlocksRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        await new PostgresBlockJobsRepository(db.pool).enqueueRange(CHAIN_ID, fromBlock, toBlock);
        for (let blockNumber = fromBlock; blockNumber <= toBlock; blockNumber += 1) {
            const payload = buildFetchedBlock(blockNumber, hashFromNumber(blockNumber - 1));
            await blocksRepository.insert({
                chainId: CHAIN_ID,
                blockNumber,
                blockHash: payload.block.hash,
                parentHash: payload.block.parentHash,
                blockTimestamp: payload.block.timestamp,
                fetchedAt: new Date(),
            });
            await transactionsRepository.insertMany(payload.transactions);
            await eventsRepository.insertMany(payload.logs);
        }
    };

    const expectRowsFrom = async (firstKeptBlock: number, lastBlock: number): Promise<void> => {
        const keptBlocks = lastBlock - firstKeptBlock + 1;
        for (const tableName of ["voryn_block_jobs", "voryn_blocks", "voryn_transactions", "voryn_events"] as const) {
            await expect(db.countRows(tableName, `block_number < ${String(firstKeptBlock)}`)).resolves.toBe(0);
            await expect(db.countRows(tableName)).resolves.toBe(keptBlocks);
        }
    };

    test("retention purges up to the end of the last complete partition", async () => {
        await insertCursor(100);
        await insertBlockData(80, 100);

        await createRetentionService(db, 10).execute();

        await expectRowsFrom(90, 100);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toEqual([
            "voryn_events_c1_b100",
            "voryn_events_c1_b90",
            "voryn_events_c1_b95",
        ]);
        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toEqual([
            "voryn_transactions_c1_b100",
            "voryn_transactions_c1_b90",
            "voryn_transactions_c1_b95",
        ]);
    });

    test("retention keeps a boundary partition that is not fully outdated", async () => {
        await insertCursor(92);
        await insertBlockData(80, 92);

        await createRetentionService(db, 10).execute();

        await expectRowsFrom(80, 92);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toHaveLength(5);
    });

    test("retention skips purge when oldest block is after purge boundary", async () => {
        await insertCursor(100);
        await insertBlockData(91, 100);

        await createRetentionService(db, 10).execute();

        await expectRowsFrom(91, 100);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toHaveLength(5);
    });

    test("retention keeps block jobs when oldest block is missing", async () => {
        await insertCursor(100);
        await new PostgresBlockJobsRepository(db.pool).enqueueRange(CHAIN_ID, 80, 82);

        await createRetentionService(db, 10).execute();

        await expect(db.countRows("voryn_block_jobs")).resolves.toBe(3);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toHaveLength(5);
    });

    test("retention rolls back the whole cycle when a partition lock is not acquired", async () => {
        await insertCursor(100);
        await insertBlockData(80, 100);
        const lockingClient = await db.pool.connect();

        try {
            await lockingClient.query("BEGIN");
            await lockingClient.query("SELECT * FROM voryn_events WHERE chain_id = $1 LIMIT 1", [CHAIN_ID]);

            await expect(createRetentionService(db, 10).execute()).rejects.toThrow("lock timeout");
        } finally {
            await lockingClient.query("ROLLBACK");
            lockingClient.release();
        }

        await expectRowsFrom(80, 100);
        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toHaveLength(5);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toHaveLength(5);

        await createRetentionService(db, 10).execute();

        await expectRowsFrom(90, 100);
    }, 20_000);
});

function createRetentionService(dbContext: IsolatedDbContext, retentionDepthBlocks: number): RetentionService {
    return new RetentionService(
        {
            chainId: CHAIN_ID,
            delayBetweenTicksMs: 1,
            retentionDepthBlocks,
        },
        new PostgresChainCursorRepository(dbContext.pool),
        new PostgresBlockJobsRepository(dbContext.pool),
        new PostgresBlocksRepository(dbContext.pool),
        new PostgresTransactionsRepository(dbContext.pool),
        new PostgresEventsRepository(dbContext.pool),
        new PostgresTransactionManager(dbContext.pool),
    );
}
