import { expect, test } from "vitest";

import {
    buildChainTableName,
    buildRangePartitionName,
    dropTablePartitionsThrough,
    ensureTablePartitions,
    listTablePartitionRanges,
    parsePartitionBound,
} from "../../../../src/repositories/postgres/partitions.js";
import { bound, createPartitionsExecutor } from "../../helpers/partitions-executor.js";

const ddl = (sql: readonly string[]): string[] => sql.filter((text) => !text.includes("SELECT"));

test("partition names include table, chain and first block", () => {
    expect(buildChainTableName("voryn_events", 56)).toBe("voryn_events_c56");
    expect(buildRangePartitionName("voryn_transactions", 1, 21_000_000)).toBe(
        "voryn_transactions_c1_b21000000",
    );
});

test("parsePartitionBound parses quoted and unquoted range bounds", () => {
    expect(parsePartitionBound(bound(1000, 2000))).toEqual({ fromBlock: 1000, toBlockExclusive: 2000 });
    expect(parsePartitionBound("FOR VALUES FROM (0) TO (1000)")).toEqual({ fromBlock: 0, toBlockExclusive: 1000 });
});

test("parsePartitionBound rejects unexpected bounds", () => {
    expect(() => parsePartitionBound("FOR VALUES IN (1)")).toThrow("unexpected partition bound: FOR VALUES IN (1)");
    expect(() => parsePartitionBound("FOR VALUES FROM (MINVALUE) TO ('10')")).toThrow(
        "unexpected partition bound",
    );
    expect(() => parsePartitionBound(bound(0, Number.MAX_SAFE_INTEGER + 2))).toThrow(RangeError);
});

test("listTablePartitionRanges reads chain partitions of one table sorted by first block", async () => {
    const { executor, sql } = createPartitionsExecutor({
        partitions: {
            voryn_events_c1: [
                { name: "voryn_events_c1_b2000", bound: bound(2000, 3000) },
                { name: "voryn_events_c1_b0", bound: bound(0, 1000) },
            ],
        },
    });

    await expect(listTablePartitionRanges(executor, "voryn_events", 1)).resolves.toEqual([
        { fromBlock: 0, toBlockExclusive: 1000 },
        { fromBlock: 2000, toBlockExclusive: 3000 },
    ]);
    expect(sql[0]).toContain("pg_get_expr(child.relpartbound, child.oid)");
});

test("ensureTablePartitions does nothing for an empty range", async () => {
    const { executor, sql } = createPartitionsExecutor();

    await expect(ensureTablePartitions(executor, "voryn_events", 1, 10, 9, 1000)).resolves.toEqual([]);
    expect(sql).toEqual([]);
});

test("ensureTablePartitions creates the chain table and missing partitions of one table", async () => {
    const { executor, sql } = createPartitionsExecutor();

    await expect(ensureTablePartitions(executor, "voryn_events", 1, 21_000_500, 21_000_600, 1000)).resolves.toEqual([
        { fromBlock: 21_000_000, toBlockExclusive: 21_001_000 },
    ]);
    expect(ddl(sql)).toEqual([
        "SET LOCAL lock_timeout = '5s'",
        "CREATE TABLE voryn_events_c1 (LIKE voryn_events INCLUDING ALL) PARTITION BY RANGE (block_number)",
        "ALTER TABLE voryn_events ATTACH PARTITION voryn_events_c1 FOR VALUES IN (1)",
        "CREATE TABLE voryn_events_c1_b21000000 (LIKE voryn_events_c1 INCLUDING ALL)",
        "ALTER TABLE voryn_events_c1 ATTACH PARTITION voryn_events_c1_b21000000 "
        + "FOR VALUES FROM (21000000) TO (21001000)",
    ]);
});

test("ensureTablePartitions treats a missing existence row as a missing chain table", async () => {
    const { executor, sql } = createPartitionsExecutor({ existsRows: [] });

    await ensureTablePartitions(executor, "voryn_transactions", 1, 0, 0, 1000);

    expect(sql).toContain(
        "CREATE TABLE voryn_transactions_c1 (LIKE voryn_transactions INCLUDING ALL) PARTITION BY RANGE (block_number)",
    );
});

test("ensureTablePartitions keeps an existing chain table and covered ranges", async () => {
    const { executor, sql } = createPartitionsExecutor({
        existingChainTables: ["voryn_events_c1"],
        partitions: { voryn_events_c1: [{ name: "voryn_events_c1_b0", bound: bound(0, 1000) }] },
    });

    await expect(ensureTablePartitions(executor, "voryn_events", 1, 100, 999, 1000)).resolves.toEqual([]);
    expect(ddl(sql)).toEqual(["SET LOCAL lock_timeout = '5s'"]);
});

test("dropTablePartitionsThrough drops only partitions fully at or below the block", async () => {
    const { executor, sql } = createPartitionsExecutor({
        partitions: {
            voryn_transactions_c1: [
                { name: "voryn_transactions_c1_b1000", bound: bound(1000, 2000) },
                { name: "voryn_transactions_c1_b0", bound: bound(0, 1000) },
                { name: "voryn_transactions_c1_b2000", bound: bound(2000, 3000) },
            ],
        },
    });

    await expect(dropTablePartitionsThrough(executor, "voryn_transactions", 1, 1999)).resolves.toBe(2);
    expect(ddl(sql)).toEqual([
        "SET LOCAL lock_timeout = '5s'",
        "DROP TABLE \"voryn_transactions_c1_b0\"",
        "DROP TABLE \"voryn_transactions_c1_b1000\"",
    ]);
});

test("dropTablePartitionsThrough keeps a partition that contains a block above the boundary", async () => {
    const { executor, sql } = createPartitionsExecutor({
        partitions: {
            voryn_events_c1: [
                { name: "voryn_events_c1_b0", bound: bound(0, 1000) },
                { name: "voryn_events_c1_b1000", bound: bound(1000, 2000) },
            ],
        },
    });

    await expect(dropTablePartitionsThrough(executor, "voryn_events", 1, 1500)).resolves.toBe(1);
    expect(sql).toContain("DROP TABLE \"voryn_events_c1_b0\"");
    expect(sql).not.toContain("DROP TABLE \"voryn_events_c1_b1000\"");
});
