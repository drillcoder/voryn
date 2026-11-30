import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
} from "vitest";

import { PostgresLeaderLock } from "../../src/postgres/leader-lock.js";
import { PostgresTransactionManager } from "../../src/postgres/transaction-manager.js";
import type { EventReactionHandler, TransactionReactionHandler } from "../../src/interfaces/reaction.js";
import { PostgresBlockJobsRepository } from "../../src/repositories/postgres/block-jobs-repository.js";
import { PostgresBlocksRepository } from "../../src/repositories/postgres/blocks-repository.js";
import { PostgresChainCursorRepository } from "../../src/repositories/postgres/chain-cursor-repository.js";
import { PostgresEventsRepository } from "../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../src/repositories/postgres/transactions-repository.js";
import { PostgresWorkerCursorsRepository } from "../../src/repositories/postgres/worker-cursors-repository.js";
import { EventReactionWorker } from "../../src/workers/event-reaction-worker.js";
import { FetchWorker } from "../../src/workers/fetch-worker.js";
import { HeadWorker } from "../../src/workers/head-worker.js";
import { RetentionWorker } from "../../src/workers/retention-worker.js";
import { SequencerWorker } from "../../src/workers/sequencer-worker.js";
import { TransactionReactionWorker } from "../../src/workers/transaction-reaction-worker.js";
import { buildFetchedBlock, CHAIN_ID, createMapBlockSource, hashFromNumber } from "../integration/helpers/fixtures.js";
import type { IsolatedDbContext } from "../integration/helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../integration/helpers/test-db.js";

const DATABASE_URL = getRequiredDatabaseUrl();
const REACTION_WORKER_EVENT = "reaction-event-e2e";
const REACTION_WORKER_TRANSACTION = "reaction-transaction-e2e";

describe("e2e pipeline", () => {
    let db: IsolatedDbContext;

    beforeAll(async () => {
        db = await createIsolatedDbContext(DATABASE_URL);
    });

    beforeEach(async () => {
        await db.truncatePipelineTables();
    });

    afterAll(async () => {
        await db.close();
    });

    test("runs full ingestion and reaction flow via worker lifecycle", async () => {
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

        const block10 = buildFetchedBlock(10, committedHash, 2);
        const block11 = buildFetchedBlock(11, block10.block.hash, 1);
        const block12 = buildFetchedBlock(12, block11.block.hash, 2);
        const block13 = buildFetchedBlock(13, block12.block.hash, 1);
        const source = createMapBlockSource(13, [block10, block11, block12, block13]);
        const expectedItemCount = 6;

        const handledEvents: string[] = [];
        const handledTransactions: string[] = [];

        const eventHandler: EventReactionHandler = async (event): Promise<void> => {
            handledEvents.push(`${String(event.blockNumber)}:${String(event.index)}`);

            return;
        };
        const transactionHandler: TransactionReactionHandler = async (transaction): Promise<void> => {
            handledTransactions.push(`${String(transaction.blockNumber)}:${String(transaction.index)}`);

            return;
        };

        const eventWorker = await EventReactionWorker.create({
            logLevel: "error",
            chainId: CHAIN_ID,
            delayBetweenTicksMs: 5,
            workerName: REACTION_WORKER_EVENT,
            batchSize: 2,
            confirmations: 0,
            filter: () => true,
            handler: eventHandler,
            overrides: {
                chainCursorRepository,
                blocksRepository,
                eventsRepository,
                workerCursorsRepository,
                transactionManager,
                leaderLock: new PostgresLeaderLock(db.pool, 30_000_001n),
            },
        });

        const transactionWorker = await TransactionReactionWorker.create({
            logLevel: "error",
            chainId: CHAIN_ID,
            delayBetweenTicksMs: 5,
            workerName: REACTION_WORKER_TRANSACTION,
            batchSize: 2,
            confirmations: 0,
            filter: () => true,
            handler: transactionHandler,
            overrides: {
                chainCursorRepository,
                blocksRepository,
                transactionsRepository,
                workerCursorsRepository,
                transactionManager,
                leaderLock: new PostgresLeaderLock(db.pool, 30_000_002n),
            },
        });

        const headWorker = await HeadWorker.create({
            logLevel: "error",
            sourceConfig: { chainId: CHAIN_ID, source },
            delayBetweenTicksMs: 5,
            depthBlocks: 64,
            partitionSizeBlocks: 2,
            overrides: {
                chainCursorRepository,
                blockJobsRepository,
                blocksRepository,
                transactionsRepository,
                eventsRepository,
                transactionManager,
                leaderLock: new PostgresLeaderLock(db.pool, 30_000_003n),
            },
        });

        const fetchWorker = await FetchWorker.create({
            logLevel: "error",
            sourceConfig: { chainId: CHAIN_ID, source },
            delayBetweenTicksMs: 5,
            fetchBatchSize: 2,
            fetchConcurrency: 1,
            fetchClaimTtlMs: 60_000,
            retryMaxAttempts: 3,
            retryBaseDelayMs: 10,
            retryMaxDelayMs: 100,
            overrides: {
                blockJobsRepository,
                blocksRepository,
                transactionsRepository,
                eventsRepository,
                transactionManager,
            },
        });

        const sequencerWorker = await SequencerWorker.create({
            logLevel: "error",
            sourceConfig: { chainId: CHAIN_ID, source },
            delayBetweenTicksMs: 5,
            maxBlocksPerTick: 2,
            overrides: {
                chainCursorRepository,
                blocksRepository,
                transactionsRepository,
                eventsRepository,
                blockJobsRepository,
                workerCursorsRepository,
                transactionManager,
                leaderLock: new PostgresLeaderLock(db.pool, 30_000_004n),
            },
        });

        const retentionWorker = await RetentionWorker.create({
            logLevel: "error",
            chainId: CHAIN_ID,
            delayBetweenTicksMs: 5,
            retentionDepthBlocks: 2,
            overrides: {
                chainCursorRepository,
                blockJobsRepository,
                blocksRepository,
                transactionsRepository,
                eventsRepository,
                transactionManager,
                leaderLock: new PostgresLeaderLock(db.pool, 30_000_005n),
            },
        });

        try {
            await eventWorker.start();
            await transactionWorker.start();
            await headWorker.start();
            await fetchWorker.start();
            await sequencerWorker.start();

            await waitFor(async () => {
                const cursor = await chainCursorRepository.get(CHAIN_ID);
                if (cursor?.lastCommittedBlock !== 13) {
                    return false;
                }

                if (handledEvents.length !== expectedItemCount || handledTransactions.length !== expectedItemCount) {
                    return false;
                }

                const committedJobs = await db.countRows("voryn_block_jobs", "status = 'committed'");
                return committedJobs === 4;
            });

            await sequencerWorker.stop();
            await fetchWorker.stop();
            await headWorker.stop();
            await eventWorker.stop();
            await transactionWorker.stop();

            expect(handledEvents).toEqual(["10:0", "10:1", "11:0", "12:0", "12:1", "13:0"]);
            expect(handledTransactions).toEqual(["10:0", "10:1", "11:0", "12:0", "12:1", "13:0"]);

            await retentionWorker.start();
            await waitFor(async () => {
                const oldRows = await db.countRows("voryn_blocks", "block_number <= 11");
                return oldRows === 0;
            });
            await retentionWorker.stop();

            await expect(db.countRows("voryn_blocks", "block_number <= 11")).resolves.toBe(0);
            await expect(db.countRows("voryn_transactions", "block_number <= 11")).resolves.toBe(0);
            await expect(db.countRows("voryn_events", "block_number <= 11")).resolves.toBe(0);
            await expect(db.countRows("voryn_block_jobs", "block_number <= 11")).resolves.toBe(0);
            await expect(db.countRows("voryn_blocks", "block_number >= 12")).resolves.toBe(2);
            await expect(db.countRows("voryn_transactions", "block_number >= 12")).resolves.toBe(3);
            await expect(db.countRows("voryn_events", "block_number >= 12")).resolves.toBe(3);
        } finally {
            await Promise.all([
                eventWorker.stop(),
                transactionWorker.stop(),
                headWorker.stop(),
                fetchWorker.stop(),
                sequencerWorker.stop(),
                retentionWorker.stop(),
            ]);
        }
    });
});

async function waitFor(
    condition: () => Promise<boolean>,
    timeoutMs = 8_000,
    intervalMs = 25,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (await condition()) {
            return;
        }

        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    throw new Error(`Condition was not met within ${String(timeoutMs)}ms`);
}
