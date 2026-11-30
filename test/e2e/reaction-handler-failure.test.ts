import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
} from "vitest";

import type { EventReactionHandler } from "../../src/interfaces/reaction.js";
import { PostgresTransactionManager } from "../../src/postgres/transaction-manager.js";
import { PostgresBlocksRepository } from "../../src/repositories/postgres/blocks-repository.js";
import { PostgresChainCursorRepository } from "../../src/repositories/postgres/chain-cursor-repository.js";
import { PostgresEventsRepository } from "../../src/repositories/postgres/events-repository.js";
import { PostgresWorkerCursorsRepository } from "../../src/repositories/postgres/worker-cursors-repository.js";
import { EventReactionWorker } from "../../src/workers/event-reaction-worker.js";
import { buildFetchedBlock, CHAIN_ID, createLeaderLock, hashFromNumber } from "../integration/helpers/fixtures.js";
import type { IsolatedDbContext } from "../integration/helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../integration/helpers/test-db.js";
import { stopWorkers, waitFor } from "./helpers/async.js";

const DATABASE_URL = getRequiredDatabaseUrl();

describe("e2e reaction handler failure", () => {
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

    test("event cursor does not skip failed event and continues on next tick", async () => {
        const chainCursorRepository = new PostgresChainCursorRepository(db.pool);
        const eventsRepository = new PostgresEventsRepository(db.pool);
        const workerCursorsRepository = new PostgresWorkerCursorsRepository(db.pool);
        const transactionManager = new PostgresTransactionManager(db.pool);

        const block = buildFetchedBlock(100, hashFromNumber(99), 3);
        await chainCursorRepository.insert({
            chainId: CHAIN_ID,
            lastEnqueuedBlock: block.block.number,
            lastCommittedBlock: block.block.number,
            lastCommittedHash: block.block.hash,
            reorgVersion: 0,
        });
        await eventsRepository.insertMany(block.logs);
        await workerCursorsRepository.insert(
            "reaction-event-failure",
            CHAIN_ID,
            "event",
            { lastBlockNumber: 99, lastTransactionIndex: -1, lastLogIndex: -1 },
            0,
        );

        await db.pool.query("CREATE TABLE reaction_effects (item_index integer PRIMARY KEY, total integer NOT NULL)");
        const handled: number[] = [];
        let failures = 0;

        const handler: EventReactionHandler = async (event, executor): Promise<void> => {
            await executor.query("INSERT INTO reaction_effects (item_index, total) VALUES ($1, 1) "
                + "ON CONFLICT (item_index) DO UPDATE SET total = reaction_effects.total + 1", [event.index]);
            if (event.index === 1 && failures === 0) {
                failures += 1;
                throw new Error("handler temporary failure");
            }

            handled.push(event.index);

            return;
        };

        const worker = await EventReactionWorker.create({
            logLevel: "error",
            chainId: CHAIN_ID,
            delayBetweenTicksMs: 5,
            workerName: "reaction-event-failure",
            batchSize: 2,
            confirmations: 0,
            filter: () => true,
            handler,
            overrides: {
                chainCursorRepository,
                blocksRepository: new PostgresBlocksRepository(db.pool),
                eventsRepository,
                workerCursorsRepository,
                transactionManager,
                leaderLock: createLeaderLock(),
            },
        });

        try {
            await worker.start();

            await waitFor(async () => failures === 1);

            await waitFor(async () => {
                const cursor = await workerCursorsRepository.get("reaction-event-failure", CHAIN_ID, "event");
                return cursor?.position.lastBlockNumber === 100
                    && cursor.position.lastTransactionIndex === 2
                    && cursor.position.lastLogIndex === 2;
            });

            expect(failures).toBe(1);
            expect(handled).toEqual([0, 1, 2]);
            await worker.stop();
            const effects = await db.pool.query<{ item_index: number; total: number }>(
                "SELECT item_index, total FROM reaction_effects ORDER BY item_index",
            );
            expect(effects.rows).toEqual([0, 1, 2].map((item_index) => ({ item_index, total: 1 })));
        } finally {
            await stopWorkers([worker]);
        }
    }, 15_000);
});
