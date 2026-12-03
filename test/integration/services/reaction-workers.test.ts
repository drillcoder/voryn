import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
} from "vitest";

import type { EventReactionHandler, TransactionReactionHandler } from "../../../src/interfaces/reaction.js";
import { PostgresTransactionManager } from "../../../src/postgres/transaction-manager.js";
import { PostgresBlocksRepository } from "../../../src/repositories/postgres/blocks-repository.js";
import { PostgresChainCursorRepository } from "../../../src/repositories/postgres/chain-cursor-repository.js";
import { PostgresEventsRepository } from "../../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../../src/repositories/postgres/transactions-repository.js";
import { PostgresWorkerCursorsRepository } from "../../../src/repositories/postgres/worker-cursors-repository.js";
import { ReactionService } from "../../../src/services/reaction-service.js";
import {
    buildFetchedBlock,
    CHAIN_ID,
    hashFromNumber,
    REACTION_WORKER_EVENT,
    REACTION_WORKER_TRANSACTION,
} from "../helpers/fixtures.js";
import type { IsolatedDbContext } from "../helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../helpers/test-db.js";

const DATABASE_URL = getRequiredDatabaseUrl();
const END = 2147483647;

describe("integration services: reaction", () => {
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

    test("event and transaction reaction services process batches and advance cursors", async () => {
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        const workerCursorsRepository = new PostgresWorkerCursorsRepository(db.pool);
        const transactionManager = new PostgresTransactionManager(db.pool);
        const block = buildFetchedBlock(500, hashFromNumber(499), 3);
        const handledEventIndexes: number[] = [];
        const handledTxIndexes: number[] = [];

        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: block.block.number,
            lastCommittedBlock: block.block.number,
            lastCommittedHash: block.block.hash,
            reorgVersion: 0,
        });
        await transactionsRepository.insertMany(block.transactions);
        await eventsRepository.insertMany(block.logs);
        await workerCursorsRepository.insert(
            REACTION_WORKER_EVENT,
            CHAIN_ID,
            "event",
            { lastBlockNumber: 499, lastTransactionIndex: -1, lastLogIndex: -1 },
            0,
        );
        await workerCursorsRepository.insert(
            REACTION_WORKER_TRANSACTION,
            CHAIN_ID,
            "transaction",
            { lastBlockNumber: 499, lastTransactionIndex: -1, lastLogIndex: -1 },
            0,
        );

        const eventHandler: EventReactionHandler = async (event): Promise<void> => {
            handledEventIndexes.push(event.index);

            return;
        };
        const transactionHandler: TransactionReactionHandler = async (transaction): Promise<void> => {
            handledTxIndexes.push(transaction.index);

            return;
        };

        const eventService = new ReactionService({
            config: {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                workerName: REACTION_WORKER_EVENT,
                batchSize: 2,
                confirmations: 0,
            },
            streamType: "event",
            filter: () => true,
            handler: eventHandler,
            blocksRepository: new PostgresBlocksRepository(db.pool),
            chainCursorRepository,
            eventsRepository,
            workerCursorsRepository,
            transactionManager,
        });
        const transactionService = new ReactionService({
            config: {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                workerName: REACTION_WORKER_TRANSACTION,
                batchSize: 2,
                confirmations: 0,
            },
            streamType: "transaction",
            filter: () => true,
            handler: transactionHandler,
            blocksRepository: new PostgresBlocksRepository(db.pool),
            chainCursorRepository,
            transactionsRepository,
            workerCursorsRepository,
            transactionManager,
        });

        await eventService.execute();
        await eventService.execute();
        await transactionService.execute();
        await transactionService.execute();

        expect(handledEventIndexes).toEqual([0, 1, 2]);
        expect(handledTxIndexes).toEqual([0, 1, 2]);

        const eventCursor = await workerCursorsRepository.get(REACTION_WORKER_EVENT, CHAIN_ID, "event");
        const transactionCursor = await workerCursorsRepository.get(
            REACTION_WORKER_TRANSACTION,
            CHAIN_ID,
            "transaction",
        );
        expect(eventCursor?.position).toEqual({
            lastBlockNumber: 500,
            lastTransactionIndex: 2,
            lastLogIndex: 2,
        });
        expect(transactionCursor?.position).toEqual({
            lastBlockNumber: 500,
            lastTransactionIndex: 2,
            lastLogIndex: -1,
        });
    });

    test("transaction reaction receives a replacement branch at the same position", async () => {
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const workerCursorsRepository = new PostgresWorkerCursorsRepository(db.pool);
        const transactionManager = new PostgresTransactionManager(db.pool);
        const oldBlock = buildFetchedBlock(501, hashFromNumber(500));
        const handledHashes: string[] = [];

        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: 501,
            lastCommittedBlock: 501,
            lastCommittedHash: oldBlock.block.hash,
            reorgVersion: 0,
        });
        await transactionsRepository.insertMany(oldBlock.transactions);
        await workerCursorsRepository.insert(
            REACTION_WORKER_TRANSACTION,
            CHAIN_ID,
            "transaction",
            { lastBlockNumber: 500, lastTransactionIndex: -1, lastLogIndex: -1 },
            0,
        );

        const service = new ReactionService({
            config: {
                chainId: CHAIN_ID,
                delayBetweenTicksMs: 1,
                workerName: REACTION_WORKER_TRANSACTION,
                batchSize: 10,
                confirmations: 0,
            },
            streamType: "transaction",
            filter: () => true,
            handler: async (transaction) => {
                handledHashes.push(transaction.hash);
                return;
            },
            blocksRepository: new PostgresBlocksRepository(db.pool),
            chainCursorRepository,
            transactionsRepository,
            workerCursorsRepository,
            transactionManager,
        });

        await service.execute();

        await transactionManager.run(async (transaction) => {
            await transactionsRepository.deleteBlockNumberRange(CHAIN_ID, 501, 501, transaction);
            const reorgVersion = await chainCursorRepository.setPositionsAndIncrementReorgVersion(
                CHAIN_ID,
                500,
                hashFromNumber(500),
                500,
                transaction,
            );
            await workerCursorsRepository.rewindForReorg(CHAIN_ID, 501, reorgVersion, transaction);
        });

        const replacementBlockHash = hashFromNumber(50_001);
        const replacementTransactionHash = hashFromNumber(50_100);
        await transactionsRepository.insertMany(oldBlock.transactions.map((transaction) => ({
            ...transaction,
            blockHash: replacementBlockHash,
            hash: replacementTransactionHash,
        })));
        await chainCursorRepository.setPositions(CHAIN_ID, 501, replacementBlockHash, 501);

        await service.execute();

        expect(handledHashes).toEqual([
            oldBlock.transactions[0]?.hash,
            replacementTransactionHash,
        ]);
        await expect(
            workerCursorsRepository.get(REACTION_WORKER_TRANSACTION, CHAIN_ID, "transaction"),
        ).resolves.toMatchObject({
            position: { lastBlockNumber: 501, lastTransactionIndex: 0, lastLogIndex: -1 },
            reorgVersion: 1,
        });
    });
    const matchFixture = async () => {
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const blocksRepository = new PostgresBlocksRepository(db.pool);
        const transactionsRepository = new PostgresTransactionsRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        const workerCursorsRepository = new PostgresWorkerCursorsRepository(db.pool);
        const transactionManager = new PostgresTransactionManager(db.pool);
        const block = buildFetchedBlock(500, hashFromNumber(499), 3);
        await chainCursorRepository.insert({ chainId: CHAIN_ID, lastEnqueuedBlock: 500, lastCommittedBlock: 500,
            lastCommittedHash: block.block.hash, reorgVersion: 0 });
        for (const blockNumber of [499, 500]) {
            await blocksRepository.insert({ chainId: CHAIN_ID, blockNumber, blockHash: hashFromNumber(blockNumber),
                parentHash: hashFromNumber(blockNumber - 1), blockTimestamp: blockNumber, fetchedAt: new Date() });
        }
        await eventsRepository.insertMany(block.logs.map((log, index) => ({
            ...log, topics: [hashFromNumber(index === 1 ? 7 : 8)],
        })));
        await transactionsRepository.insertMany(block.transactions.map((transaction, index) => ({
            ...transaction, to: index === 2 ? null : transaction.to,
        })));
        for (const [workerName, streamType] of [
            [REACTION_WORKER_EVENT, "event"], [REACTION_WORKER_TRANSACTION, "transaction"],
        ] as const) {
            await workerCursorsRepository.insert(
                workerName,
                CHAIN_ID,
                streamType,
                { lastBlockNumber: 499, lastTransactionIndex: -1, lastLogIndex: -1 },
                0,
            );
        }
        const handledEvents: number[] = [];
        const handledTransactions: number[] = [];
        const common = {
            blocksRepository, chainCursorRepository, workerCursorsRepository, transactionManager,
        };
        const config = (workerName: string) => ({
            chainId: CHAIN_ID, delayBetweenTicksMs: 1, workerName, batchSize: 10, confirmations: 0,
        });
        const createEventService = (match: (topic: string | undefined) => object) => new ReactionService({
            ...common,
            config: config(REACTION_WORKER_EVENT),
            streamType: "event",
            eventsRepository,
            prepare: async () => hashFromNumber(7),
            match,
            handler: async (event, _db, _name, topic) => {
                expect(topic).toBe(hashFromNumber(7));
                handledEvents.push(event.index);
            },
        });
        const createTransactionService = (match: () => object) => new ReactionService({
            ...common,
            config: config(REACTION_WORKER_TRANSACTION),
            streamType: "transaction",
            transactionsRepository,
            match,
            handler: async (transaction) => { handledTransactions.push(transaction.index); },
        });
        const cursor = (workerName: string, streamType: "event" | "transaction") => (
            workerCursorsRepository.get(workerName, CHAIN_ID, streamType)
        );
        return {
            chainCursorRepository, workerCursorsRepository, transactionManager, block,
            createEventService, createTransactionService, handledEvents, handledTransactions, cursor,
        };
    };

    test("reactions with match receive only matching items and move to the window end", async () => {
        const f = await matchFixture();

        await f.createEventService((topic) => ({ topic0: topic === undefined ? [] : [topic] })).execute();
        await f.createTransactionService(() => ({ to: [null] })).execute();

        expect(f.handledEvents).toEqual([1]);
        expect(f.handledTransactions).toEqual([2]);
        await expect(f.cursor(REACTION_WORKER_EVENT, "event")).resolves.toMatchObject({
            position: { lastBlockNumber: 500, lastTransactionIndex: END, lastLogIndex: END },
        });
        await expect(f.cursor(REACTION_WORKER_TRANSACTION, "transaction")).resolves.toMatchObject({
            position: { lastBlockNumber: 500, lastTransactionIndex: END, lastLogIndex: END },
        });
    });

    test("empty conditions move cursors to the window end and reorg rewinds them", async () => {
        const f = await matchFixture();

        await f.createEventService(() => []).execute();
        await f.createTransactionService(() => ({ from: [] })).execute();

        expect(f.handledEvents).toEqual([]);
        expect(f.handledTransactions).toEqual([]);
        await expect(f.cursor(REACTION_WORKER_EVENT, "event")).resolves.toMatchObject({
            position: { lastBlockNumber: 500, lastTransactionIndex: END, lastLogIndex: END },
        });

        await f.transactionManager.run(async (transaction) => {
            const version = await f.chainCursorRepository.setPositionsAndIncrementReorgVersion(
                CHAIN_ID, 499, hashFromNumber(499), 499, transaction,
            );
            await f.workerCursorsRepository.rewindForReorg(CHAIN_ID, 500, version, transaction);
        });
        await f.chainCursorRepository.setPositions(CHAIN_ID, 500, f.block.block.hash, 500);

        await expect(f.cursor(REACTION_WORKER_EVENT, "event")).resolves.toMatchObject({
            position: { lastBlockNumber: 500, lastTransactionIndex: -1, lastLogIndex: -1 }, reorgVersion: 1,
        });
        await expect(f.cursor(REACTION_WORKER_TRANSACTION, "transaction")).resolves.toMatchObject({
            position: { lastBlockNumber: 500, lastTransactionIndex: -1, lastLogIndex: -1 }, reorgVersion: 1,
        });
        await f.createEventService(() => ({})).execute();
        await f.createTransactionService(() => [{ to: [null] }, { from: [f.block.transactions[0]?.from ?? ""] }])
            .execute();
        expect(f.handledEvents).toEqual([0, 1, 2]);
        expect(f.handledTransactions).toEqual([0, 1, 2]);
    });
});
