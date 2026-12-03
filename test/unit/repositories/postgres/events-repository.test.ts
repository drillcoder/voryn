import type { Mock } from "vitest";
import { expect, test, vi } from "vitest";

import { PostgresEventsRepository } from "../../../../src/repositories/postgres/events-repository.js";
import { bound, createPartitionsExecutor } from "../../helpers/partitions-executor.js";
import type { DbExecutor } from "../../../../src/interfaces/db.js";
import { asAddress, asHash32, asHexData } from "../../../../src/utils/hex.js";

const HASH_A = asHash32("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
const TX_HASH = asHash32("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
const ADDRESS = asAddress("0x1111111111111111111111111111111111111111");
const TOPIC = asHash32("0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc");
const DATA = asHexData("0x01");

const createExecutor = (query: Mock): DbExecutor => ({ query: query as never });

test("listAfterPosition returns empty result when limit is zero", async () => {
    const query = vi.fn();
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.listAfterPosition(1, 10, 9, 0, 0, 0, undefined)).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
});

test("listAfterPosition maps event rows", async () => {
    const query = vi.fn(async () => ({
        rows: [{
            chain_id: 1,
            block_number: "10",
            block_hash: HASH_A,
            transaction_index: 0,
            transaction_hash: TX_HASH,
            log_index: 1,
            address: ADDRESS,
            topics: [TOPIC],
            data: DATA,
        }],
        rowCount: 1,
    }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.listAfterPosition(1, 10, 9, 0, 0, 5, undefined)).resolves.toMatchObject([
        {
            chainId: 1,
            blockNumber: 10,
            blockHash: HASH_A,
            transactionIndex: 0,
            transactionHash: TX_HASH,
            index: 1,
            address: ADDRESS,
            topics: [TOPIC],
            data: DATA,
        },
    ]);

    const calls = query.mock.calls as unknown as Array<[string, readonly unknown[] | undefined]>;
    expect(calls[0]?.[0]).toContain("block_number <= $2");
    expect(calls[0]?.[0]).toContain("block_number >= $3");
    expect(calls[0]?.[0]).toContain("(block_number, transaction_index, log_index) > ($3, $4, $5)");
    expect(calls[0]?.[1]).toEqual([1, 10, 9, 0, 0, 5]);
});

test("insertMany skips when logs list is empty", async () => {
    const query = vi.fn();
    const repository = new PostgresEventsRepository(createExecutor(query));

    await repository.insertMany([]);

    expect(query).not.toHaveBeenCalled();
});

test("insertMany writes one batch for small input", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await repository.insertMany([
        {
            chainId: 1,
            blockNumber: 10,
            blockHash: HASH_A,
            transactionIndex: 0,
            transactionHash: TX_HASH,
            index: 0,
            address: ADDRESS,
            topics: [TOPIC],
            data: DATA,
        },
    ]);

    expect(query).toHaveBeenCalledTimes(1);
    const calls = query.mock.calls as unknown as Array<[string, readonly unknown[] | undefined]>;
    expect(calls[0]?.[0]).toContain("INSERT INTO voryn_events");
    expect(calls[0]?.[1]).toEqual([1, 10, HASH_A, 0, TX_HASH, 0, ADDRESS, [TOPIC], DATA]);
});

test("listAfterPosition throws when topics payload is invalid", async () => {
    const query = vi.fn(async () => ({
        rows: [{
            chain_id: 1,
            block_number: "10",
            block_hash: HASH_A,
            transaction_index: 0,
            transaction_hash: TX_HASH,
            log_index: 1,
            address: ADDRESS,
            topics: "bad-topics-shape",
            data: DATA,
        }],
        rowCount: 1,
    }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.listAfterPosition(1, 10, 9, 0, 0, 5, undefined)).rejects.toThrow(
        "invalid topics: expected array of hashes",
    );
});

test("deleteBlockNumberRange deletes events in block number range", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 5 }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.deleteBlockNumberRange(1, 10, 12)).resolves.toBe(5);

    const calls = query.mock.calls as unknown as Array<[string, readonly unknown[] | undefined]>;
    expect(calls[0]?.[0]).toContain("block_number BETWEEN $2 AND $3");
    expect(calls[0]?.[1]).toEqual([1, 10, 12]);
});

test("deleteBlockNumberRange skips query when range is empty", async () => {
    const query = vi.fn();
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.deleteBlockNumberRange(1, 12, 10)).resolves.toBe(0);

    expect(query).not.toHaveBeenCalled();
});

test("deleteBlockNumberRange returns zero when rowCount is null", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: null }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.deleteBlockNumberRange(1, 10, 12)).resolves.toBe(0);
});

test("deleteByBlockNumber deletes events for one block", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 3 }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.deleteByBlockNumber(1, 10)).resolves.toBe(3);

    const calls = query.mock.calls as unknown as Array<[string, readonly unknown[] | undefined]>;
    expect(calls[0]?.[0]).toContain("block_number = $2");
    expect(calls[0]?.[1]).toEqual([1, 10]);
});

test("deleteByBlockNumber returns zero when rowCount is null", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: null }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.deleteByBlockNumber(1, 10)).resolves.toBe(0);
});

test("listPartitionRanges reads voryn_events partitions through the pool or the transaction", async () => {
    const partitions = { voryn_events_c1: [{ name: "voryn_events_c1_b0", bound: bound(0, 1000) }] };
    const pool = createPartitionsExecutor({ partitions });
    const transaction = createPartitionsExecutor({ partitions });
    const repository = new PostgresEventsRepository(pool.executor);

    await expect(repository.listPartitionRanges(1)).resolves.toEqual([{ fromBlock: 0, toBlockExclusive: 1000 }]);
    await expect(repository.listPartitionRanges(1, transaction.executor)).resolves.toEqual([
        { fromBlock: 0, toBlockExclusive: 1000 },
    ]);
    expect(pool.sql).toHaveLength(1);
    expect(transaction.sql).toHaveLength(1);
});

test("ensurePartitions creates voryn_events partitions in the transaction", async () => {
    const pool = createPartitionsExecutor();
    const transaction = createPartitionsExecutor();
    const repository = new PostgresEventsRepository(pool.executor);

    await expect(repository.ensurePartitions(1, 0, 10, 1000, transaction.executor)).resolves.toEqual([
        { fromBlock: 0, toBlockExclusive: 1000 },
    ]);
    expect(pool.sql).toEqual([]);
    expect(transaction.sql).toContain("CREATE TABLE voryn_events_c1_b0 (LIKE voryn_events_c1 INCLUDING ALL)");
});

test("dropPartitionsThrough drops voryn_events partitions in the transaction", async () => {
    const pool = createPartitionsExecutor();
    const transaction = createPartitionsExecutor({
        partitions: { voryn_events_c1: [{ name: "voryn_events_c1_b0", bound: bound(0, 1000) }] },
    });
    const repository = new PostgresEventsRepository(pool.executor);

    await expect(repository.dropPartitionsThrough(1, 999, transaction.executor)).resolves.toBe(1);
    expect(pool.sql).toEqual([]);
    expect(transaction.sql).toContain("DROP TABLE \"voryn_events_c1_b0\"");
});

test("insertMany lowercases address and topics only", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 1 }));
    const repository = new PostgresEventsRepository(createExecutor(query));
    const checksum = asAddress("0x90661cE00457cDDFb0d2396E619FeC80cBEF2B2f");
    const upperTopic = asHash32("0xDDF252AD1BE2C89B69C2B068FC378DAA952BA7F163C4A11628F55A4DF523B3EF");
    const upperData = asHexData("0xABCD");

    await repository.insertMany([{
        chainId: 1, blockNumber: 10, blockHash: HASH_A, transactionIndex: 0, transactionHash: TX_HASH,
        index: 0, address: checksum, topics: [upperTopic], data: upperData,
    }]);

    const calls = query.mock.calls as unknown as Array<[string, readonly unknown[] | undefined]>;
    expect(calls[0]?.[1]).toEqual([
        1, 10, HASH_A, 0, TX_HASH, 0, checksum.toLowerCase(), [upperTopic.toLowerCase()], upperData,
    ]);
});

test("listAfterPosition appends event conditions as array params", async () => {
    const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
    const repository = new PostgresEventsRepository(createExecutor(query));

    await repository.listAfterPosition(1, 10, 9, 0, 0, 5, [
        { address: [ADDRESS], topic0: [TOPIC], topic2: [TOPIC] },
        { topic3: [TOPIC] },
    ]);

    const calls = query.mock.calls as unknown as Array<[string, readonly unknown[] | undefined]>;
    expect(calls[0]?.[0]).toContain(
        "AND ((address = ANY($7::text[]) AND topics[1] = ANY($8::text[]) AND topics[3] = ANY($9::text[]))"
        + " OR (topics[4] = ANY($10::text[])))",
    );
    expect(calls[0]?.[1]).toEqual([1, 10, 9, 0, 0, 5, [ADDRESS], [TOPIC], [TOPIC], [TOPIC]]);
});

test("listAfterPosition skips the query for empty event conditions", async () => {
    const query = vi.fn();
    const repository = new PostgresEventsRepository(createExecutor(query));

    await expect(repository.listAfterPosition(1, 10, 9, 0, 0, 5, [])).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
});
