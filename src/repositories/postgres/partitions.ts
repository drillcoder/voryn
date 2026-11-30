import { parsePgInt } from "../../postgres/pg-parsers.js";
import { planPartitionRanges } from "../../utils/partition-ranges.js";
import type { DbExecutor } from "../../interfaces/db.js";
import type { PartitionRange } from "../../interfaces/pipeline.js";
import type { BlockNumber, ChainId } from "../../types/chain.js";

export type PartitionedTableName = "voryn_transactions" | "voryn_events";

interface PartitionRow {
    partition_name: string;
    partition_bound: string;
}

interface ExistsRow {
    exists: boolean;
}

interface NamedPartition {
    name: string;
    range: PartitionRange;
}

const PARTITION_LOCK_TIMEOUT = "5s";
const RANGE_BOUND_PATTERN = /^FOR VALUES FROM \('?(\d+)'?\) TO \('?(\d+)'?\)$/;

export function buildChainTableName(tableName: PartitionedTableName, chainId: ChainId): string {
    return `${tableName}_c${String(chainId)}`;
}

export function buildRangePartitionName(
    tableName: PartitionedTableName,
    chainId: ChainId,
    fromBlock: BlockNumber,
): string {
    return `${buildChainTableName(tableName, chainId)}_b${String(fromBlock)}`;
}

export function parsePartitionBound(bound: string): PartitionRange {
    const match = RANGE_BOUND_PATTERN.exec(bound);
    if (match === null) {
        throw new Error(`unexpected partition bound: ${bound}`);
    }

    return {
        fromBlock: parsePgInt(match[1]),
        toBlockExclusive: parsePgInt(match[2]),
    };
}

export async function listTablePartitionRanges(
    executor: DbExecutor,
    tableName: PartitionedTableName,
    chainId: ChainId,
): Promise<PartitionRange[]> {
    const partitions = await listPartitions(executor, tableName, chainId);

    return partitions.map((partition) => partition.range);
}

export async function ensureTablePartitions(
    transaction: DbExecutor,
    tableName: PartitionedTableName,
    chainId: ChainId,
    fromBlock: BlockNumber,
    toBlock: BlockNumber,
    partitionSizeBlocks: number,
): Promise<PartitionRange[]> {
    if (fromBlock > toBlock) {
        return [];
    }

    await setLockTimeout(transaction);
    await ensureChainTable(transaction, tableName, chainId);

    const existingRanges = await listTablePartitionRanges(transaction, tableName, chainId);
    const plannedRanges = planPartitionRanges(existingRanges, fromBlock, toBlock, partitionSizeBlocks);
    for (const range of plannedRanges) {
        await createRangePartition(transaction, tableName, chainId, range);
    }

    return plannedRanges;
}

export async function dropTablePartitionsThrough(
    transaction: DbExecutor,
    tableName: PartitionedTableName,
    chainId: ChainId,
    throughBlock: BlockNumber,
): Promise<number> {
    await setLockTimeout(transaction);

    const partitions = await listPartitions(transaction, tableName, chainId);
    const droppedPartitions = partitions.filter((partition) => partition.range.toBlockExclusive - 1 <= throughBlock);
    for (const partition of droppedPartitions) {
        await transaction.query(`DROP TABLE ${quoteIdentifier(partition.name)}`);
    }

    return droppedPartitions.length;
}

async function setLockTimeout(transaction: DbExecutor): Promise<void> {
    await transaction.query(`SET LOCAL lock_timeout = '${PARTITION_LOCK_TIMEOUT}'`);
}

async function ensureChainTable(
    transaction: DbExecutor,
    tableName: PartitionedTableName,
    chainId: ChainId,
): Promise<void> {
    const chainTableName = buildChainTableName(tableName, chainId);
    const result = await transaction.query<ExistsRow>(
        "SELECT to_regclass($1) IS NOT NULL AS exists",
        [chainTableName],
    );
    if (result.rows[0]?.exists ?? false) {
        return;
    }

    await transaction.query(
        `CREATE TABLE ${chainTableName} (LIKE ${tableName} INCLUDING ALL) PARTITION BY RANGE (block_number)`,
    );
    await transaction.query(
        `ALTER TABLE ${tableName} ATTACH PARTITION ${chainTableName} FOR VALUES IN (${String(chainId)})`,
    );
}

async function createRangePartition(
    transaction: DbExecutor,
    tableName: PartitionedTableName,
    chainId: ChainId,
    range: PartitionRange,
): Promise<void> {
    const chainTableName = buildChainTableName(tableName, chainId);
    const partitionName = buildRangePartitionName(tableName, chainId, range.fromBlock);

    await transaction.query(`CREATE TABLE ${partitionName} (LIKE ${chainTableName} INCLUDING ALL)`);
    await transaction.query(
        `ALTER TABLE ${chainTableName} ATTACH PARTITION ${partitionName} `
        + `FOR VALUES FROM (${String(range.fromBlock)}) TO (${String(range.toBlockExclusive)})`,
    );
}

async function listPartitions(
    executor: DbExecutor,
    tableName: PartitionedTableName,
    chainId: ChainId,
): Promise<NamedPartition[]> {
    const result = await executor.query<PartitionRow>(
        `SELECT
             child.relname AS partition_name,
             pg_get_expr(child.relpartbound, child.oid) AS partition_bound
         FROM pg_inherits inheritance
         JOIN pg_class child ON child.oid = inheritance.inhrelid
         WHERE inheritance.inhparent = to_regclass($1)`,
        [buildChainTableName(tableName, chainId)],
    );

    return result.rows
        .map((row) => ({ name: row.partition_name, range: parsePartitionBound(row.partition_bound) }))
        .sort((left, right) => left.range.fromBlock - right.range.fromBlock);
}

function quoteIdentifier(value: string): string {
    return `"${value.replaceAll("\"", "\"\"")}"`;
}
