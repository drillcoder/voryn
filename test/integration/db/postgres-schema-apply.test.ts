import { describe, expect, test } from "vitest";

import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { Pool } from "pg";
import { noopLogger } from "../../../src/interfaces/logger.js";
import { validatePostgresSchema } from "../../../src/postgres/schema.js";
import { PostgresTransactionManager } from "../../../src/postgres/transaction-manager.js";
import { PostgresEventsRepository } from "../../../src/repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../../../src/repositories/postgres/transactions-repository.js";
import { getRequiredDatabaseUrl } from "../helpers/test-db.js";

const execFileAsync = promisify(execFile);
const BASE_DATABASE_URL = getRequiredDatabaseUrl();

describe("integration postgres schema apply script", () => {
    test("db:apply-sql applies postgres schema to empty database", async () => {
        const db = await createEmptyDatabase(BASE_DATABASE_URL);

        try {
            await execFileAsync(
                "npm",
                ["run", "db:apply-sql", "--", "src/sql/postgres-schema.sql"],
                {
                    cwd: process.cwd(),
                    env: {
                        ...process.env,
                        DATABASE_URL: db.databaseUrl,
                    },
                },
            );

            const checkPool = new Pool({ connectionString: db.databaseUrl });
            try {
                await expect(hasTable(checkPool, "voryn_chain_cursor")).resolves.toBe(true);
                await expect(hasTable(checkPool, "voryn_block_jobs")).resolves.toBe(true);
                await expect(hasTable(checkPool, "voryn_blocks")).resolves.toBe(true);
                await expect(hasTable(checkPool, "voryn_transactions")).resolves.toBe(true);
                await expect(hasTable(checkPool, "voryn_events")).resolves.toBe(true);
                await expect(hasTable(checkPool, "voryn_worker_cursors")).resolves.toBe(true);
                await expect(getPartitionedTableChildCount(checkPool, "voryn_transactions")).resolves.toBe(0);
                await expect(getPartitionedTableChildCount(checkPool, "voryn_events")).resolves.toBe(0);
                await expect(validatePostgresSchema({ pool: checkPool, logger: noopLogger })).resolves.toBeUndefined();
            } finally {
                await checkPool.end();
            }
        } finally {
            await db.close();
        }
    }, 20_000);

    test("schema can be applied again and accepts chain and range partitions", async () => {
        const db = await createEmptyDatabase(BASE_DATABASE_URL);
        const pool = new Pool({ connectionString: db.databaseUrl });

        try {
            const schemaSql = await readFile("src/sql/postgres-schema.sql", "utf8");
            await pool.query(schemaSql);
            const transactionsRepository = new PostgresTransactionsRepository(pool);
            const eventsRepository = new PostgresEventsRepository(pool);
            await new PostgresTransactionManager(pool).run(async (transaction) => {
                await transactionsRepository.ensurePartitions(1, 0, 2500, 1000, transaction);
                await eventsRepository.ensurePartitions(1, 0, 2500, 1000, transaction);
            });
            await pool.query(schemaSql);

            await expect(getPartitionedTableChildCount(pool, "voryn_events")).resolves.toBe(1);
            await expect(eventsRepository.listPartitionRanges(1)).resolves.toHaveLength(3);
            await expect(transactionsRepository.listPartitionRanges(1)).resolves.toHaveLength(3);
            await expect(validatePostgresSchema({ pool, logger: noopLogger })).resolves.toBeUndefined();
        } finally {
            await pool.end();
            await db.close();
        }
    }, 20_000);

    test("schema does not convert an existing regular events table", async () => {
        const db = await createEmptyDatabase(BASE_DATABASE_URL);
        const pool = new Pool({ connectionString: db.databaseUrl });

        try {
            await pool.query(
                `CREATE TABLE voryn_events
                 (
                     chain_id          INT         NOT NULL,
                     block_number      BIGINT      NOT NULL,
                     block_hash        VARCHAR(66) NOT NULL,
                     transaction_index INT         NOT NULL,
                     transaction_hash  VARCHAR(66) NOT NULL,
                     log_index         INT         NOT NULL,
                     address           VARCHAR(42) NOT NULL,
                     topics            TEXT[]      NOT NULL,
                     data              TEXT        NOT NULL,
                     PRIMARY KEY (chain_id, block_number, transaction_index, log_index)
                 )`,
            );
            await pool.query(await readFile("src/sql/postgres-schema.sql", "utf8"));

            await expect(isPartitionedTable(pool, "voryn_events")).resolves.toBe(false);
            await expect(validatePostgresSchema({ pool, logger: noopLogger })).rejects.toThrow(
                "postgres schema is invalid: table voryn_events must be partitioned by LIST (chain_id)",
            );
        } finally {
            await pool.end();
            await db.close();
        }
    }, 20_000);
});

async function isPartitionedTable(pool: Pool, tableName: string): Promise<boolean> {
    const result = await pool.query<{ partitioned: boolean }>(
        "SELECT relkind = 'p' AS partitioned FROM pg_class WHERE oid = to_regclass($1)",
        [`public.${tableName}`],
    );
    return result.rows[0]?.partitioned ?? false;
}

async function getPartitionedTableChildCount(pool: Pool, tableName: string): Promise<number> {
    await expect(isPartitionedTable(pool, tableName)).resolves.toBe(true);
    const result = await pool.query<{ count: number }>(
        "SELECT COUNT(*)::INT AS count FROM pg_inherits WHERE inhparent = to_regclass($1)",
        [`public.${tableName}`],
    );
    return result.rows[0]?.count ?? 0;
}

async function hasTable(pool: Pool, tableName: string): Promise<boolean> {
    const result = await pool.query<{ exists: boolean }>(
        "SELECT to_regclass($1) IS NOT NULL AS exists",
        [`public.${tableName}`],
    );
    return result.rows[0]?.exists ?? false;
}

async function createEmptyDatabase(baseDatabaseUrlRaw: string): Promise<{
    databaseUrl: string;
    close: () => Promise<void>;
}> {
    const baseDatabaseUrl = new URL(baseDatabaseUrlRaw);
    const adminDatabaseUrl = new URL(baseDatabaseUrlRaw);
    adminDatabaseUrl.pathname = "/postgres";

    const databaseName = `voryn_test_db_schema_${String(Date.now())}_${randomBytes(4).toString("hex")}`;
    const adminPool = new Pool({ connectionString: adminDatabaseUrl.toString() });
    await adminPool.query(`CREATE DATABASE ${quoteIdentifier(databaseName)}`);

    baseDatabaseUrl.pathname = `/${databaseName}`;

    return {
        databaseUrl: baseDatabaseUrl.toString(),
        close: async () => {
            await adminPool.query(
                `SELECT pg_terminate_backend(pid)
                 FROM pg_stat_activity
                 WHERE datname = $1
                   AND pid <> pg_backend_pid()`,
                [databaseName],
            );
            await adminPool.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(databaseName)}`);
            await adminPool.end();
        },
    };
}

function quoteIdentifier(value: string): string {
    return `"${value.replaceAll("\"", "\"\"")}"`;
}
