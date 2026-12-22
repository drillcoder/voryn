import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import type { PartitionRange } from "../../../src/interfaces/pipeline.js";
import { PostgresTransactionManager } from "../../../src/postgres/transaction-manager.js";
import { PostgresEventsRepository } from "../../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../../src/repositories/postgres/transactions-repository.js";

const PIPELINE_TABLES = [
    "voryn_events",
    "voryn_transactions",
    "voryn_blocks",
    "voryn_block_jobs",
    "voryn_chain_cursor",
    "voryn_worker_cursors",
] as const;

type PipelineTableName = (typeof PIPELINE_TABLES)[number];
type PartitionedTableName = "voryn_events" | "voryn_transactions";

export interface IsolatedDbContext {
    pool: Pool;
    truncatePipelineTables: () => Promise<void>;
    createDataPartitions: (
        chainId: number,
        fromBlock: number,
        toBlock: number,
        partitionSizeBlocks?: number,
    ) => Promise<PartitionRange[]>;
    listDataPartitions: (tableName: PartitionedTableName, chainId: number) => Promise<string[]>;
    countRows: (tableName: PipelineTableName, where?: string) => Promise<number>;
    close: () => Promise<void>;
}

export function getRequiredDatabaseUrl(): string {
    const value = process.env.DATABASE_URL;
    if (value === undefined || value === "") {
        throw new Error("DATABASE_URL is required for integration tests");
    }

    return value;
}

export function createTestPool(databaseUrl: string): Pool {
    const pool = new Pool({ connectionString: databaseUrl });
    pool.on("error", (error: Error) => {
        if (!isPostgresTerminationError(error)) {
            throw error;
        }
    });

    return pool;
}

export async function createIsolatedDbContext(databaseUrlRaw: string): Promise<IsolatedDbContext> {
    const databaseUrl = new URL(databaseUrlRaw);
    const adminDatabaseUrl = new URL(databaseUrlRaw);
    adminDatabaseUrl.pathname = "/postgres";

    const testDatabaseName = "voryn_test_"
        + String(Date.now())
        + "_"
        + randomBytes(4).toString("hex");

    const adminPool = new Pool({ connectionString: adminDatabaseUrl.toString() });
    await adminPool.query(`CREATE DATABASE ${quoteIdentifier(testDatabaseName)}`);

    databaseUrl.pathname = `/${testDatabaseName}`;
    const pool = createTestPool(databaseUrl.toString());

    const schemaSql = await readFile("src/sql/postgres-schema.sql", "utf8");
    await pool.query(schemaSql);

    return {
        pool,
        truncatePipelineTables: async () => {
            await pool.query(
                `TRUNCATE TABLE
                    voryn_events,
                    voryn_transactions,
                    voryn_blocks,
                    voryn_block_jobs,
                    voryn_chain_cursor,
                    voryn_worker_cursors
                 RESTART IDENTITY`,
            );
            const chainTables = await pool.query<{ table_name: string }>(
                `SELECT child.relname AS table_name
                 FROM pg_inherits inheritance
                 JOIN pg_class child ON child.oid = inheritance.inhrelid
                 WHERE inheritance.inhparent IN ('voryn_events'::regclass, 'voryn_transactions'::regclass)`,
            );
            for (const row of chainTables.rows) {
                await pool.query(`DROP TABLE ${quoteIdentifier(row.table_name)}`);
            }
        },
        createDataPartitions: async (chainId, fromBlock, toBlock, partitionSizeBlocks = 1000) => {
            const transactionsRepository = new PostgresTransactionsRepository(pool);
            const eventsRepository = new PostgresEventsRepository(pool);
            return new PostgresTransactionManager(pool).run(async (transaction) => {
                await transactionsRepository.ensurePartitions(
                    chainId,
                    fromBlock,
                    toBlock,
                    partitionSizeBlocks,
                    transaction,
                );
                return eventsRepository.ensurePartitions(chainId, fromBlock, toBlock, partitionSizeBlocks, transaction);
            });
        },
        listDataPartitions: async (tableName, chainId) => {
            const result = await pool.query<{ partition_name: string }>(
                `SELECT child.relname AS partition_name
                 FROM pg_inherits inheritance
                 JOIN pg_class child ON child.oid = inheritance.inhrelid
                 WHERE inheritance.inhparent = to_regclass($1)
                 ORDER BY child.relname`,
                [`${tableName}_c${String(chainId)}`],
            );
            return result.rows.map((row) => row.partition_name);
        },
        countRows: async (tableName, where) => {
            const whereClause = where === undefined ? "" : ` WHERE ${where}`;
            const result = await pool.query<{ count: string }>(
                `SELECT COUNT(*)::TEXT AS count FROM ${tableName}${whereClause}`,
            );
            return Number(result.rows[0]?.count ?? "0");
        },
        close: async () => {
            await pool.end();
            await adminPool.query(
                `SELECT pg_terminate_backend(pid)
                 FROM pg_stat_activity
                 WHERE datname = $1
                   AND pid <> pg_backend_pid()`,
                [testDatabaseName],
            );
            await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(testDatabaseName)}`);
            await adminPool.end();
        },
    };
}

function quoteIdentifier(value: string): string {
    return `"${value.replaceAll("\"", "\"\"")}"`;
}

function isPostgresTerminationError(error: Error): boolean {
    return "code" in error && error.code === "57P01";
}
