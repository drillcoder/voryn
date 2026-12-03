import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
} from "vitest";

import type { DbExecutor, DbQueryResult } from "../../../src/interfaces/db.js";
import { PostgresTransactionManager } from "../../../src/postgres/transaction-manager.js";
import { PostgresEventsRepository } from "../../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../../src/repositories/postgres/transactions-repository.js";
import { buildFetchedBlock, CHAIN_ID, hashFromNumber } from "../helpers/fixtures.js";
import type { IsolatedDbContext } from "../helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../helpers/test-db.js";

const DATABASE_URL = getRequiredDatabaseUrl();
const OTHER_CHAIN_ID = 56;

describe("integration repositories: postgres partitions", () => {
    let db: IsolatedDbContext;
    let eventsRepository: PostgresEventsRepository;
    let transactionsRepository: PostgresTransactionsRepository;
    let transactionManager: PostgresTransactionManager;

    beforeAll(async () => {
        db = await createIsolatedDbContext(DATABASE_URL);
        eventsRepository = new PostgresEventsRepository(db.pool);
        transactionsRepository = new PostgresTransactionsRepository(db.pool);
        transactionManager = new PostgresTransactionManager(db.pool);
    });

    beforeEach(async () => {
        await db.truncatePipelineTables();
    });

    afterAll(async () => {
        await db.close();
    });

    const ensureCovered = (chainId: number, fromBlock: number, toBlock: number, partitionSizeBlocks = 1000) => (
        transactionManager.run(async (transaction) => {
            const transactionRanges = await transactionsRepository.ensurePartitions(
                chainId,
                fromBlock,
                toBlock,
                partitionSizeBlocks,
                transaction,
            );
            const eventRanges = await eventsRepository.ensurePartitions(
                chainId,
                fromBlock,
                toBlock,
                partitionSizeBlocks,
                transaction,
            );
            expect(eventRanges).toEqual(transactionRanges);
            return eventRanges;
        })
    );

    const dropThrough = (chainId: number, throughBlock: number) => (
        transactionManager.run(async (transaction) => ({
            transactionPartitions: await transactionsRepository.dropPartitionsThrough(
                chainId,
                throughBlock,
                transaction,
            ),
            eventPartitions: await eventsRepository.dropPartitionsThrough(chainId, throughBlock, transaction),
        }))
    );

    test("ensureCovered creates the same named ranges in both tables and is idempotent", async () => {
        await expect(eventsRepository.listPartitionRanges(CHAIN_ID)).resolves.toEqual([]);

        await expect(ensureCovered(CHAIN_ID, 21_000_500, 21_001_010)).resolves.toEqual([
            { fromBlock: 21_000_000, toBlockExclusive: 21_001_000 },
            { fromBlock: 21_001_000, toBlockExclusive: 21_002_000 },
        ]);
        await expect(ensureCovered(CHAIN_ID, 21_000_000, 21_001_999)).resolves.toEqual([]);

        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toEqual([
            "voryn_events_c1_b21000000",
            "voryn_events_c1_b21001000",
        ]);
        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toEqual([
            "voryn_transactions_c1_b21000000",
            "voryn_transactions_c1_b21001000",
        ]);
        await expect(eventsRepository.listPartitionRanges(CHAIN_ID)).resolves.toEqual([
            { fromBlock: 21_000_000, toBlockExclusive: 21_001_000 },
            { fromBlock: 21_001_000, toBlockExclusive: 21_002_000 },
        ]);
        await expect(transactionsRepository.listPartitionRanges(CHAIN_ID)).resolves.toEqual([
            { fromBlock: 21_000_000, toBlockExclusive: 21_001_000 },
            { fromBlock: 21_001_000, toBlockExclusive: 21_002_000 },
        ]);
    });

    test("dropThrough removes whole partitions of one chain only", async () => {
        await ensureCovered(CHAIN_ID, 0, 2999);
        await ensureCovered(OTHER_CHAIN_ID, 0, 2999);
        const otherBlock = buildFetchedBlock(100, hashFromNumber(99));
        await eventsRepository.insertMany(
            otherBlock.logs.map((event) => ({ ...event, chainId: OTHER_CHAIN_ID })),
        );

        await expect(dropThrough(CHAIN_ID, 1500)).resolves.toEqual({
            transactionPartitions: 1,
            eventPartitions: 1,
        });
        await expect(eventsRepository.listPartitionRanges(CHAIN_ID)).resolves.toEqual([
            { fromBlock: 1000, toBlockExclusive: 2000 },
            { fromBlock: 2000, toBlockExclusive: 3000 },
        ]);

        await expect(dropThrough(CHAIN_ID, 2999)).resolves.toEqual({
            transactionPartitions: 2,
            eventPartitions: 2,
        });
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toEqual([]);
        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toEqual([]);
        await expect(eventsRepository.listPartitionRanges(OTHER_CHAIN_ID)).resolves.toHaveLength(3);
        await expect(db.countRows("voryn_events", `chain_id = ${String(OTHER_CHAIN_ID)}`)).resolves.toBe(1);
    });

    test("inserting a block without a partition fails", async () => {
        await ensureCovered(CHAIN_ID, 0, 999);
        const block = buildFetchedBlock(5000, hashFromNumber(4999));

        await expect(eventsRepository.insertMany(block.logs)).rejects.toThrow("no partition of relation");
        await expect(transactionsRepository.insertMany(block.transactions)).rejects.toThrow("no partition of relation");
        await expect(eventsRepository.listPartitionRanges(CHAIN_ID)).resolves.toEqual([
            { fromBlock: 0, toBlockExclusive: 1000 },
        ]);
    });

    test.each([
        ["without conditions", undefined, undefined],
        ["with conditions", [{ address: ["0x" + "c".repeat(40)] }], [{ to: ["0x" + "b".repeat(40), null] }]],
    ] as const)("stream reads skip partitions below the read position %s", async (
        _name, eventConditions, transactionConditions,
    ) => {
        await ensureCovered(CHAIN_ID, 0, 2999);
        for (const blockNumber of [500, 1500, 2100, 2200]) {
            const block = buildFetchedBlock(blockNumber, hashFromNumber(blockNumber - 1));
            await eventsRepository.insertMany(block.logs);
            await transactionsRepository.insertMany(block.transactions);
        }
        const capturedQueries: Array<{ text: string; params: readonly unknown[] | undefined }> = [];
        const poolExecutor: DbExecutor = db.pool;
        const capturingExecutor: DbExecutor = {
            async query<TRow>(text: string, params?: readonly unknown[]): Promise<DbQueryResult<TRow>> {
                capturedQueries.push({ text, params });
                return poolExecutor.query<TRow>(text, params);
            },
        };

        const events = await new PostgresEventsRepository(capturingExecutor)
            .listAfterPosition(CHAIN_ID, 2999, 2100, 0, 0, 10, eventConditions);
        const transactions = await new PostgresTransactionsRepository(capturingExecutor)
            .listAfterPosition(CHAIN_ID, 2999, 2100, 0, 10, transactionConditions);

        expect(events.map((event) => event.blockNumber)).toEqual([2200]);
        expect(transactions.map((transaction) => transaction.blockNumber)).toEqual([2200]);
        expect(capturedQueries).toHaveLength(2);
        for (const capturedQuery of capturedQueries) {
            const plan = await db.pool.query<{ "QUERY PLAN": unknown }>(
                `EXPLAIN (FORMAT JSON) ${capturedQuery.text}`,
                capturedQuery.params === undefined ? undefined : [...capturedQuery.params],
            );
            const relationNames = collectRelationNames(plan.rows[0]?.["QUERY PLAN"]);
            expect(relationNames).toHaveLength(1);
            expect(relationNames[0]).toMatch(/^voryn_(events|transactions)_c1_b2000$/);
        }
    });

    test("dropThrough fails after the lock timeout and rolls back the whole transaction", async () => {
        await ensureCovered(CHAIN_ID, 0, 1999);
        const lockingClient = await db.pool.connect();

        try {
            await lockingClient.query("BEGIN");
            await lockingClient.query("SELECT * FROM voryn_events WHERE chain_id = $1 LIMIT 1", [CHAIN_ID]);

            const startedAt = Date.now();
            await expect(dropThrough(CHAIN_ID, 1999)).rejects.toThrow("lock timeout");
            expect(Date.now() - startedAt).toBeGreaterThanOrEqual(4_900);
        } finally {
            await lockingClient.query("ROLLBACK");
            lockingClient.release();
        }

        await expect(db.listDataPartitions("voryn_transactions", CHAIN_ID)).resolves.toEqual([
            "voryn_transactions_c1_b0",
            "voryn_transactions_c1_b1000",
        ]);
        await expect(db.listDataPartitions("voryn_events", CHAIN_ID)).resolves.toEqual([
            "voryn_events_c1_b0",
            "voryn_events_c1_b1000",
        ]);
    }, 20_000);
});

function collectRelationNames(node: unknown): string[] {
    if (typeof node !== "object" || node === null) {
        return [];
    }
    if (Array.isArray(node)) {
        return node.flatMap((child: unknown) => collectRelationNames(child));
    }

    return Object.entries(node).flatMap(([key, value]: [string, unknown]) => (
        key === "Relation Name" && typeof value === "string" ? [value] : collectRelationNames(value)
    ));
}
