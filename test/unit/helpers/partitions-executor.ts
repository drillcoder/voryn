import { vi } from "vitest";

import type { DbExecutor, DbQueryResult } from "../../../src/interfaces/db.js";

interface PartitionFixture {
    name: string;
    bound: string;
}

interface ExecutorFixture {
    existingChainTables?: string[];
    existsRows?: Array<{ exists: boolean }>;
    partitions?: Record<string, PartitionFixture[]>;
}

export function createPartitionsExecutor(fixture: ExecutorFixture = {}): { executor: DbExecutor; sql: string[] } {
    const sql: string[] = [];
    const query = vi.fn(async (text: string, params?: readonly unknown[]): Promise<DbQueryResult> => {
        sql.push(text);
        const tableName = String(params?.[0]);
        if (text.includes("IS NOT NULL AS exists")) {
            const rows = fixture.existsRows
                ?? [{ exists: (fixture.existingChainTables ?? []).includes(tableName) }];
            return { rows, rowCount: rows.length };
        }
        if (text.includes("pg_inherits")) {
            const rows = (fixture.partitions?.[tableName] ?? []).map((partition) => ({
                partition_name: partition.name,
                partition_bound: partition.bound,
            }));
            return { rows, rowCount: rows.length };
        }

        return { rows: [], rowCount: 0 };
    });

    return { executor: { query: query as never }, sql };
}

export function bound(fromBlock: number, toBlockExclusive: number): string {
    return `FOR VALUES FROM ('${String(fromBlock)}') TO ('${String(toBlockExclusive)}')`;
}
