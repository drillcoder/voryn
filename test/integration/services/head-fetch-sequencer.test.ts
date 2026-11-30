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
import { PostgresWorkerCursorsRepository } from "../../../src/repositories/postgres/worker-cursors-repository.js";
import { FetchService } from "../../../src/services/fetch-service.js";
import { HeadService } from "../../../src/services/head-service.js";
import { SequencerService } from "../../../src/services/sequencer-service.js";
import {
    buildFetchedBlock,
    CHAIN_ID,
    createMapBlockSource,
    FETCH_INSTANCE_ID,
    hashFromNumber,
} from "../helpers/fixtures.js";
import type { IsolatedDbContext } from "../helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../helpers/test-db.js";

const DATABASE_URL = getRequiredDatabaseUrl();

describe("integration services: head/fetch/sequencer", () => {
    let db: IsolatedDbContext;

    beforeAll(async () => {
        db = await createIsolatedDbContext(DATABASE_URL);
    });

    beforeEach(async () => {
        await db.truncatePipelineTables();
        await db.createDataPartitions(CHAIN_ID, 0, 999);
    });

    afterAll(async () => {
        await db.close();
    });

    test("head initializes a new chain from initialBlock inclusively", async () => {
        const transactionManager = new PostgresTransactionManager(db.pool);
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const blockJobsRepository = new PostgresBlockJobsRepository(db.pool);
        const firstBlock = buildFetchedBlock(18, hashFromNumber(17));
        const secondBlock = buildFetchedBlock(19, firstBlock.block.hash);
        const latestBlock = buildFetchedBlock(20, secondBlock.block.hash);
        const service = new HeadService(
            { chainId: CHAIN_ID, delayBetweenTicksMs: 1, depthBlocks: 5, partitionSizeBlocks: 1000, initialBlock: 18 },
            createMapBlockSource(20, [firstBlock, secondBlock, latestBlock]),
            chainCursorRepository,
            blockJobsRepository,
            new PostgresBlocksRepository(db.pool),
            new PostgresTransactionsRepository(db.pool),
            new PostgresEventsRepository(db.pool),
            transactionManager,
        );

        await service.execute();

        await expect(chainCursorRepository.get(CHAIN_ID)).resolves.toMatchObject({
            lastCommittedBlock: 17,
            lastCommittedHash: hashFromNumber(17),
            lastEnqueuedBlock: 17,
        });
        await expect(db.countRows("voryn_block_jobs")).resolves.toBe(0);

        await service.execute();

        await expect(db.countRows("voryn_block_jobs")).resolves.toBe(3);
        await expect(blockJobsRepository.get(CHAIN_ID, 18)).resolves.toMatchObject({ status: "pending" });
    });

    test("head -> fetch -> sequencer commits a contiguous block range", async () => {
        const transactionManager = new PostgresTransactionManager(db.pool);
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const blockJobsRepository = new PostgresBlockJobsRepository(db.pool);
        const blocksRepository = new PostgresBlocksRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        const workerCursorsRepository = new PostgresWorkerCursorsRepository(db.pool);

        const committedHash = hashFromNumber(9);
        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: 9,
            lastCommittedBlock: 9,
            lastCommittedHash: committedHash,
            reorgVersion: 0,
        });

        const block10 = buildFetchedBlock(10, committedHash);
        const block11 = buildFetchedBlock(11, block10.block.hash);
        const block12 = buildFetchedBlock(12, block11.block.hash);
        const source = createMapBlockSource(12, [block10, block11, block12]);

        const headService = new HeadService(
            {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                depthBlocks: 64,
                partitionSizeBlocks: 1000,
            },
            source,
            chainCursorRepository,
            blockJobsRepository,
            blocksRepository,
            transactionsRepository,
            eventsRepository,
            transactionManager,
        );

        const fetchService = new FetchService(
            {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                instanceId: FETCH_INSTANCE_ID,
                fetchBatchSize: 10,
                fetchConcurrency: 1,
                fetchClaimTtlMs: 60_000,
                retryMaxAttempts: 3,
                retryBaseDelayMs: 10,
                retryMaxDelayMs: 1_000,
            },
            source,
            blockJobsRepository,
            blocksRepository,
            transactionsRepository,
            eventsRepository,
            transactionManager,
        );

        const sequencerService = new SequencerService(
            {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                maxBlocksPerTick: 10,
            },
            source,
            chainCursorRepository,
            blocksRepository,
            transactionsRepository,
            eventsRepository,
            blockJobsRepository,
            workerCursorsRepository,
            transactionManager,
        );

        await headService.execute();
        await fetchService.execute();
        await sequencerService.execute();

        const cursor = await chainCursorRepository.get(CHAIN_ID);
        expect(cursor?.lastCommittedBlock).toBe(12);
        expect(cursor?.lastCommittedHash).toBe(block12.block.hash);

        await expect(db.countRows("voryn_block_jobs", "status = 'committed'")).resolves.toBe(3);
        await expect(db.countRows("voryn_blocks")).resolves.toBe(3);
        await expect(db.countRows("voryn_transactions")).resolves.toBe(3);
        await expect(db.countRows("voryn_events")).resolves.toBe(3);
    });

    test("head rebase deletes old rows but keeps their partitions", async () => {
        await db.truncatePipelineTables();
        await db.createDataPartitions(CHAIN_ID, 85, 99, 5);
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const blocksRepository = new PostgresBlocksRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        const blocks = [buildFetchedBlock(88, hashFromNumber(87))];
        for (let blockNumber = 89; blockNumber <= 100; blockNumber += 1) {
            blocks.push(buildFetchedBlock(blockNumber, blocks[blocks.length - 1]?.block.hash ?? hashFromNumber(0)));
        }
        for (const block of blocks.filter((item) => item.block.number <= 97)) {
            await blocksRepository.insert({
                chainId: CHAIN_ID,
                blockNumber: block.block.number,
                blockHash: block.block.hash,
                parentHash: block.block.parentHash,
                blockTimestamp: block.block.timestamp,
                fetchedAt: new Date(),
            });
            await transactionsRepository.insertMany(block.transactions);
            await eventsRepository.insertMany(block.logs);
        }
        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: 99,
            lastCommittedBlock: 90,
            lastCommittedHash: hashFromNumber(90),
            reorgVersion: 0,
        });

        await new HeadService(
            { chainId: CHAIN_ID, delayBetweenTicksMs: 1, depthBlocks: 5, partitionSizeBlocks: 5 },
            createMapBlockSource(100, blocks),
            chainCursorRepository,
            new PostgresBlockJobsRepository(db.pool),
            blocksRepository,
            transactionsRepository,
            eventsRepository,
            new PostgresTransactionManager(db.pool),
        ).execute();

        await expect(chainCursorRepository.get(CHAIN_ID)).resolves.toMatchObject({
            lastCommittedBlock: 95,
            lastEnqueuedBlock: 100,
        });
        await expect(db.countRows("voryn_events", "block_number <= 95")).resolves.toBe(0);
        await expect(db.countRows("voryn_transactions", "block_number <= 95")).resolves.toBe(0);
        await expect(db.countRows("voryn_events", "block_number > 95")).resolves.toBe(2);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toEqual([
            "voryn_events_c1_b100",
            "voryn_events_c1_b85",
            "voryn_events_c1_b90",
            "voryn_events_c1_b95",
        ]);
        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toEqual([
            "voryn_transactions_c1_b100",
            "voryn_transactions_c1_b85",
            "voryn_transactions_c1_b90",
            "voryn_transactions_c1_b95",
        ]);
    });

    test("head rebase creates partitions for a new window outside existing partitions", async () => {
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const blockJobsRepository = new PostgresBlockJobsRepository(db.pool);
        const floorBlock = buildFetchedBlock(4996, hashFromNumber(4995));
        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: 12,
            lastCommittedBlock: 10,
            lastCommittedHash: hashFromNumber(10),
            reorgVersion: 0,
        });

        await new HeadService(
            { chainId: CHAIN_ID, delayBetweenTicksMs: 1, depthBlocks: 5, partitionSizeBlocks: 1000 },
            createMapBlockSource(5000, [floorBlock]),
            chainCursorRepository,
            blockJobsRepository,
            new PostgresBlocksRepository(db.pool),
            new PostgresTransactionsRepository(db.pool),
            new PostgresEventsRepository(db.pool),
            new PostgresTransactionManager(db.pool),
        ).execute();

        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toEqual([
            "voryn_events_c1_b0",
            "voryn_events_c1_b4000",
            "voryn_events_c1_b5000",
        ]);
        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toEqual([
            "voryn_transactions_c1_b0",
            "voryn_transactions_c1_b4000",
            "voryn_transactions_c1_b5000",
        ]);
        await expect(db.countRows("voryn_block_jobs", "block_number BETWEEN 4996 AND 5000")).resolves.toBe(5);
    });

    test("sequencer rolls back fetched data on parent hash mismatch", async () => {
        const transactionManager = new PostgresTransactionManager(db.pool);
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const blocksRepository = new PostgresBlocksRepository(db.pool);
        const blockJobsRepository = new PostgresBlockJobsRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        const workerCursorsRepository = new PostgresWorkerCursorsRepository(db.pool);
        const committedHash = hashFromNumber(399);
        const wrongParentHash = hashFromNumber(12345);
        const committedBlock = buildFetchedBlock(399, hashFromNumber(398));
        const block = buildFetchedBlock(400, wrongParentHash);
        const source = createMapBlockSource(400, [committedBlock, block]);

        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: 400,
            lastCommittedBlock: 399,
            lastCommittedHash: committedHash,
            reorgVersion: 0,
        });
        await db.pool.query(
            `INSERT INTO voryn_block_jobs (chain_id, block_number, status)
             VALUES ($1, $2, 'fetched')`,
            [CHAIN_ID, 400],
        );
        await blocksRepository.insert({
            chainId: CHAIN_ID,
            blockNumber: committedBlock.block.number,
            blockHash: committedBlock.block.hash,
            parentHash: committedBlock.block.parentHash,
            blockTimestamp: committedBlock.block.timestamp,
            fetchedAt: new Date(),
        });
        await blocksRepository.insert({
            chainId: CHAIN_ID,
            blockNumber: 400,
            blockHash: block.block.hash,
            parentHash: block.block.parentHash,
            blockTimestamp: block.block.timestamp,
            fetchedAt: new Date(),
        });
        await transactionsRepository.insertMany(block.transactions);
        await eventsRepository.insertMany(block.logs);

        const sequencerService = new SequencerService(
            {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                maxBlocksPerTick: 1,
            },
            source,
            chainCursorRepository,
            blocksRepository,
            transactionsRepository,
            eventsRepository,
            blockJobsRepository,
            workerCursorsRepository,
            transactionManager,
        );

        await expect(sequencerService.execute()).resolves.toBeUndefined();

        const cursor = await chainCursorRepository.get(CHAIN_ID);
        expect(cursor?.lastCommittedBlock).toBe(399);
        expect(cursor?.lastCommittedHash).toBe(committedHash);
        await expect(db.countRows("voryn_blocks")).resolves.toBe(1);
        await expect(db.countRows("voryn_transactions")).resolves.toBe(0);
        await expect(db.countRows("voryn_events")).resolves.toBe(0);
        await expect(db.countRows("voryn_block_jobs", "status = 'pending'")).resolves.toBe(0);
    });
});
