import {
    afterAll,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test,
} from "vitest";

import { PostgresEventsRepository } from "../../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../../src/repositories/postgres/transactions-repository.js";
import type { PipelineEvent, PipelineTransaction } from "../../../src/interfaces/pipeline.js";
import { asAddress, asHexData } from "../../../src/utils/hex.js";
import { CHAIN_ID, hashFromNumber } from "../helpers/fixtures.js";
import type { IsolatedDbContext } from "../helpers/test-db.js";
import { createIsolatedDbContext, getRequiredDatabaseUrl } from "../helpers/test-db.js";

const END = 2147483647;
const address = (value: number) => asAddress(`0x${value.toString(16).padStart(40, "0")}`);
const topic = (value: number) => hashFromNumber(value);
const PAIR = address(0xa1);
const OTHER = address(0xa2);
const ROUTER = address(0xa3);
const WALLET = address(0xa4);

const event = (
    blockNumber: number,
    index: number,
    eventAddress: ReturnType<typeof address>,
    topics: readonly number[],
): PipelineEvent => ({
    chainId: CHAIN_ID,
    blockNumber,
    blockHash: hashFromNumber(blockNumber),
    transactionIndex: index,
    transactionHash: hashFromNumber(blockNumber * 1000 + index),
    index,
    address: eventAddress,
    topics: topics.map(topic),
    data: asHexData("0x"),
});

const transaction = (
    blockNumber: number,
    index: number,
    fields: Partial<Pick<PipelineTransaction, "from" | "to" | "data">>,
): PipelineTransaction => ({
    chainId: CHAIN_ID,
    blockNumber,
    blockHash: hashFromNumber(blockNumber),
    index,
    hash: hashFromNumber(blockNumber * 1000 + index),
    from: fields.from ?? OTHER,
    to: fields.to === undefined ? OTHER : fields.to,
    value: "0",
    data: fields.data ?? asHexData("0x1234"),
});

describe("integration repositories: stream conditions", () => {
    let db: IsolatedDbContext;
    let events: PostgresEventsRepository;
    let transactions: PostgresTransactionsRepository;

    beforeAll(async () => {
        db = await createIsolatedDbContext(getRequiredDatabaseUrl());
        events = new PostgresEventsRepository(db.pool);
        transactions = new PostgresTransactionsRepository(db.pool);
    });

    beforeEach(async () => {
        await db.truncatePipelineTables();
        await db.createDataPartitions(CHAIN_ID, 0, 999);
    });

    afterAll(async () => {
        await db.close();
    });

    const readEvents = async (
        conditions: Parameters<PostgresEventsRepository["listAfterPosition"]>[6],
        limit = 100,
        after: readonly [number, number, number] = [99, -1, -1],
    ) => (await events.listAfterPosition(CHAIN_ID, 200, after[0], after[1], after[2], limit, conditions))
        .map((item) => `${String(item.blockNumber)}:${String(item.index)}`);

    const readTransactions = async (conditions: Parameters<PostgresTransactionsRepository["listAfterPosition"]>[5]) => (
        await transactions.listAfterPosition(CHAIN_ID, 200, 99, -1, 100, conditions)
    ).map((item) => item.index);

    test("applies conditions before the limit in stream order", async () => {
        await events.insertMany(Array.from({ length: 10 }, (_, index) => (
            event(100, index, PAIR, [index % 3 === 0 ? 1 : 2])
        )));

        await expect(readEvents([{ topic0: [topic(1)] }], 2)).resolves.toEqual(["100:0", "100:3"]);
        await expect(readEvents([{ topic0: [topic(1)] }])).resolves.toEqual(["100:0", "100:3", "100:6", "100:9"]);
    });

    test("matches each topic position, skipped positions and short topic lists", async () => {
        await events.insertMany([
            event(100, 0, PAIR, [1, 2, 3, 4]),
            event(100, 1, PAIR, [1, 5, 3]),
            event(100, 2, PAIR, [1, 2]),
            event(100, 3, PAIR, []),
        ]);

        await expect(readEvents([{ topic0: [topic(1)] }])).resolves.toEqual(["100:0", "100:1", "100:2"]);
        await expect(readEvents([{ topic1: [topic(2)] }])).resolves.toEqual(["100:0", "100:2"]);
        await expect(readEvents([{ topic2: [topic(3)] }])).resolves.toEqual(["100:0", "100:1"]);
        await expect(readEvents([{ topic3: [topic(4)] }])).resolves.toEqual(["100:0"]);
        await expect(readEvents([{ topic0: [topic(1)], topic2: [topic(3)] }])).resolves.toEqual(["100:0", "100:1"]);
        await expect(readEvents([{ topic2: [topic(4)] }])).resolves.toEqual([]);
    });

    test("combines address and topics with AND and conditions with OR", async () => {
        await events.insertMany([
            event(100, 0, PAIR, [1, 7]),
            event(100, 1, OTHER, [1, 7]),
            event(100, 2, OTHER, [1, 8, 7]),
            event(100, 3, OTHER, [9]),
        ]);

        await expect(readEvents([{ topic0: [topic(1)], address: [PAIR] }])).resolves.toEqual(["100:0"]);
        await expect(readEvents([
            { topic0: [topic(1)], topic1: [topic(7)] },
            { topic0: [topic(1)], topic2: [topic(7)] },
        ])).resolves.toEqual(["100:0", "100:1", "100:2"]);
        await expect(readEvents([{}])).resolves.toEqual(["100:0", "100:1", "100:2", "100:3"]);
        await expect(readEvents([])).resolves.toEqual([]);
    });

    test("starts after a whole block when the position is at its end", async () => {
        await events.insertMany([event(100, 0, PAIR, [1]), event(101, 0, PAIR, [1])]);
        await transactions.insertMany([transaction(100, 0, {}), transaction(101, 0, {})]);

        await expect(readEvents(undefined, 100, [100, END, END])).resolves.toEqual(["101:0"]);
        await expect(transactions.listAfterPosition(CHAIN_ID, 200, 100, END, 100, undefined))
            .resolves.toEqual([expect.objectContaining({ blockNumber: 101, index: 0 })]);
    });

    test("matches selectors without case and skips empty data", async () => {
        await transactions.insertMany([
            transaction(100, 0, { data: asHexData("0xA9059CBB0000") }),
            transaction(100, 1, { data: asHexData("0x095ea7b3") }),
            transaction(100, 2, { data: asHexData("0x") }),
            transaction(100, 3, { data: asHexData("0xa9059cbb") }),
        ]);

        await expect(readTransactions([{ selectors: ["0xa9059cbb"] }])).resolves.toEqual([0, 3]);
    });

    test("matches senders, recipients and contract creation", async () => {
        await transactions.insertMany([
            transaction(100, 0, { from: WALLET }),
            transaction(100, 1, { to: WALLET }),
            transaction(100, 2, { to: ROUTER }),
            transaction(100, 3, { to: null }),
        ]);

        await expect(readTransactions([{ from: [WALLET] }])).resolves.toEqual([0]);
        await expect(readTransactions([{ to: [null] }])).resolves.toEqual([3]);
        await expect(readTransactions([{ to: [ROUTER, null] }])).resolves.toEqual([2, 3]);
        await expect(readTransactions([{ from: [WALLET] }, { to: [WALLET] }])).resolves.toEqual([0, 1]);
        await expect(readTransactions([{ from: [WALLET], to: [WALLET] }])).resolves.toEqual([]);
    });

    test("filters by thousands of addresses in one parameter", async () => {
        await events.insertMany(Array.from({ length: 200 }, (_, index) => event(100, index, address(index + 1), [1])));
        const addresses = Array.from({ length: 5000 }, (_, index) => address(index * 2 + 1));

        const startedAt = Date.now();
        const result = await readEvents([{ address: addresses, topic0: [topic(1)] }], 1000);

        expect(result).toHaveLength(100);
        expect(result[0]).toBe("100:0");
        expect(Date.now() - startedAt).toBeLessThan(2000);
    });
});
