# Database Schema

This document describes the fields from [postgres-schema.sql](../../src/sql/postgres-schema.sql).

PostgreSQL 12 or newer with declarative partitioning is required. Voryn is tested on PostgreSQL 16.

## `voryn_chain_cursor`

Current indexing progress for each network.

- `chain_id` (`INT`, PK): numeric chain id.
- `last_enqueued_block` (`BIGINT`): the latest block for which jobs have been added to `voryn_block_jobs`.
- `last_committed_block` (`BIGINT`): the latest block in the committed position.
- `last_committed_hash` (`VARCHAR(66)`): hash of the latest block in the committed position.
- `reorg_version` (`BIGINT`): increments after each sequencer rollback and invalidates stale reaction batches.
- `updated_at` (`TIMESTAMPTZ`): last row update time.

## `voryn_block_jobs`

Block processing queue.

- `chain_id` (`INT`): network.
- `block_number` (`BIGINT`): block number.
- `status` (`TEXT`): job status (`pending`, `fetching`, `fetched`, `committed`, `failed`).
- `attempts` (`INT`, default `0`): number of processing attempts.
- `next_retry_at` (`TIMESTAMPTZ`, nullable): when the job can be picked up again after an error.
- `claimed_by` (`TEXT`, nullable): generated id of the fetch worker instance that claimed the job.
- `claimed_at` (`TIMESTAMPTZ`, nullable): when the job was claimed.
- `error` (`TEXT`, nullable): last error text.
- `updated_at` (`TIMESTAMPTZ`): last update time.

Keys and indexes:
- PK: (`chain_id`, `block_number`)
- Index: (`chain_id`, `status`, `next_retry_at`, `block_number`)

## `voryn_blocks`

Stored block data.

- `chain_id` (`INT`): network.
- `block_number` (`BIGINT`): block number.
- `block_hash` (`VARCHAR(66)`): block hash.
- `parent_hash` (`VARCHAR(66)`): parent block hash.
- `block_timestamp` (`BIGINT`): block timestamp from the network.
- `fetched_at` (`TIMESTAMPTZ`): when the block was fetched.

Keys and indexes:
- PK: (`chain_id`, `block_number`)

## `voryn_transactions`

Stored transactions.

- `chain_id` (`INT`): network.
- `block_number` (`BIGINT`): transaction block number.
- `transaction_index` (`INT`): transaction index inside the block.
- `transaction_hash` (`VARCHAR(66)`): transaction hash.
- `from_address` (`VARCHAR(42)`): sender address.
- `to_address` (`VARCHAR(42)`, nullable): recipient address.
- `value` (`TEXT`): transaction value in wei, as a string.
- `data` (`TEXT`): transaction calldata.

Keys and indexes:
- PK: (`chain_id`, `block_number`, `transaction_index`)

The table is partitioned, see [Event and transaction partitions](#event-and-transaction-partitions).

## `voryn_events`

Stored events/logs.

- `chain_id` (`INT`): network.
- `block_number` (`BIGINT`): event block number.
- `transaction_index` (`INT`): transaction index in the block.
- `transaction_hash` (`VARCHAR(66)`): event transaction hash.
- `log_index` (`INT`): log index.
- `address` (`VARCHAR(42)`): address of the contract that emitted the log.
- `topics` (`TEXT[]`): event topics.
- `data` (`TEXT`): event data.

Keys and indexes:
- PK: (`chain_id`, `block_number`, `transaction_index`, `log_index`)

The table is partitioned, see [Event and transaction partitions](#event-and-transaction-partitions).

## Event and transaction partitions

`voryn_transactions` and `voryn_events` have two levels:

```text
voryn_events                      PARTITION BY LIST (chain_id)
└─ voryn_events_c1                PARTITION BY RANGE (block_number), chain 1
   ├─ voryn_events_c1_b21000000   blocks [21000000, 21001000)
   └─ voryn_events_c1_b21001000   blocks [21001000, 21002000)
```

`voryn_transactions` follows the same layout: `voryn_transactions_c<chainId>` and
`voryn_transactions_c<chainId>_b<fromBlock>`.

- The SQL schema creates only the parent tables `voryn_events` and `voryn_transactions`, without partitions.
- `HeadWorker` creates chain tables and range partitions before it enqueues blocks. The `partitionSizeBlocks` option sets
  the size of a new partition.
- `RetentionWorker` removes old event and transaction data by whole partitions (`DROP TABLE`).
- Both tables of one chain always have the same partition ranges.
- There is no default partition. Inserting an event or a transaction for a block without a partition fails with a
  database error.
- `validatePostgresSchema` requires both tables to be partitioned by `LIST (chain_id)`. Regular tables with the same
  columns fail validation.

## `voryn_worker_cursors`

Reaction cursors tracked separately for each stream.

- `worker_name` (`TEXT`): worker name.
- `chain_id` (`INT`): network.
- `stream_type` (`TEXT`): stream type, `event` or `transaction`.
- `last_block_number` (`BIGINT`): latest processed block number.
- `last_transaction_index` (`INT`): latest processed transaction index.
- `last_log_index` (`INT`): latest processed log index for `event`; always `-1` for `transaction`.
- `reorg_version` (`BIGINT`): chain reorg version used for version-aware cursor advances.
- `updated_at` (`TIMESTAMPTZ`): last cursor update time.

Keys:
- PK: (`worker_name`, `chain_id`, `stream_type`)
