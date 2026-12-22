# Voryn Architecture

## Purpose

Voryn is an indexer framework for EVM networks.
The block processing pipeline enqueues blocks, fetches blocks with transactions and events into normalized tables,
and then advances the chain committed position in strict order. Reaction workers read data within that position and run user logic.

## Core Principles

- Source of truth for reaction workers: data within the chain committed position.
- Block order: commit only `N -> N+1` for each network (`chain_id`).
- The committed position is stored in `voryn_chain_cursor.last_committed_block` and `voryn_chain_cursor.last_committed_hash`.
- Block data is written by `FetchService`: `voryn_blocks`, `voryn_transactions`, and `voryn_events`.
- `SequencerWorker` is part of the block processing pipeline and controls committed-position ordering.
- The hot path should stay cheap: few joins, few mass updates, explicit range deletes.
- Separation of responsibilities:
  - repositories perform only simple database operations,
  - services describe one domain `tick` and its transaction boundaries,
  - workers handle polling/lifecycle, singleton locks, and dependency wiring.
- Reaction isolation: a reaction worker failure does not stop block processing.
- Singleton for critical workers: through `LeaderLock`.

## Code Layers

- `src/types` — base types (`ChainId`, `HashHex`, statuses, and so on).
- `src/interfaces` — contracts for domain entities, repositories, reactions, data sources, and infrastructure.
- `src/services` — one-`tick` domain logic for block processing, reactions, retention, metrics, and recovery.
- `src/repositories/postgres` — PostgreSQL repositories, grouped by table.
- `src/postgres` — PostgreSQL infrastructure (`LeaderLock`, `TransactionManager`, parsers).
- `src/workers` — lifecycle wrappers (`PollingWorker`, `SingletonPollingWorker`, block/reaction workers).
- `src/runtime` — helper types and resolvers for `create(...)` factories.
- `src/adapters` — adapters for external data sources, currently `EthersBlockSource`.
- `src/metrics` — public facade for pipeline state snapshots.
- `src/recovery` — public facade for manual failed block job recovery.
- `src/loggers` — ready-to-use `Logger` implementations.
- `src/sql/postgres-schema.sql` — table schema.

## Contracts and Models

`src/interfaces/pipeline.ts` describes pipeline domain entities at the application level: chain cursor, block queue jobs, stored blocks, transactions, events, reaction cursors, and retention purge result. This is the main data contract between workers and repositories.

`src/types/pipeline.ts` defines limited pipeline types: reaction stream type and block job status. These types act as the shared state dictionary across all layers.

Public worker options are defined in `src/workers/*-worker.ts`, alongside each worker. Service configuration contracts are defined in `src/services/*-service.ts`, alongside each service. These contracts describe polling intervals, batch sizes, retry settings, and retention/reaction parameters. `src/runtime/options.ts` provides shared database and logger options for the `create(...)` factories.

## Repositories

Repositories are described in `src/interfaces/repositories.ts`, with implementations in `src/repositories/postgres/*`.

Key rule:
- one repository = one database table,
- one method = one database action.

Repository methods accept an optional `transaction?: DbExecutor`, but they do not manage `BEGIN/COMMIT/ROLLBACK` themselves.

`EventsRepository` and `TransactionsRepository` also manage the partitions of their own table:
`listPartitionRanges`, `ensurePartitions`, and `dropPartitionsThrough`. The shared SQL lives in
`src/repositories/postgres/partitions.ts`. Methods that create or drop partitions require a transaction and wait for
table locks for at most 5 seconds. Head and retention call them for both tables in one transaction, so both tables
always have the same ranges.

## Transactions

- Abstraction: `TransactionManager` (`src/interfaces/transaction-manager.ts`).
- PostgreSQL implementation: `PostgresTransactionManager` (`src/postgres/transaction-manager.ts`).
- Transaction logic is defined in services through `transactionManager.run(...)`.

This keeps business scenarios and transaction boundaries in one place.

## Block Processing

The block processing pipeline consists of `HeadWorker`, `FetchService`, `SequencerWorker`, and `RetentionService`.

### `HeadWorker`

`HeadWorker` tracks network height and enqueues blocks that should be fetched. It updates the queued boundary in `voryn_chain_cursor.last_enqueued_block`.

- Reads `latest` from `BlockSource`. With several RPC URLs, this is the highest valid block among ready endpoints.
- Computes the lower available-depth boundary: `floorBlock = max(0, latest - depthBlocks + 1)`.
- When no cursor exists, initializes `voryn_chain_cursor` and finishes the tick without enqueuing jobs:
  - without `initialBlock`, sets both block positions to `latest` and the committed hash to that block's hash,
  - with `initialBlock`, requires a safe integer in `[floorBlock, latest]`, sets both block positions to `initialBlock - 1`, and uses that block's `parentHash` as the committed hash; the next tick can enqueue starting with `initialBlock`,
  - an invalid `initialBlock` fails the tick without writing a cursor or jobs.
- An existing cursor takes precedence over `initialBlock`.
- If `last_committed_block < floorBlock - 1`, performs a rebase:
  - reads `floorBlock` from RPC and uses its `parentHash`,
  - moves `voryn_chain_cursor` to `floorBlock - 1` in a transaction,
  - deletes records up to that boundary from `voryn_block_jobs`, `voryn_blocks`, `voryn_transactions`, and `voryn_events` row by row; their partitions stay until retention drops them,
  - creates missing `voryn_events` and `voryn_transactions` partitions for `[floorBlock, latest]`,
  - enqueues jobs in `[floorBlock, latest]`,
  - updates `lastEnqueuedBlock`,
  - finishes the tick.
- In one transaction:
  - reads the cursor,
  - creates missing `voryn_events` and `voryn_transactions` partitions of `partitionSizeBlocks` blocks for the enqueued range,
  - enqueues jobs in `[max(lastEnqueuedBlock + 1, floorBlock), latest]`,
  - updates `lastEnqueuedBlock`.

### `FetchService`

`FetchService` processes the fetch queue. It claims a job, fetches the block with transactions and events, saves the data into tables, and moves the job to `fetched`.

- Claims jobs from `voryn_block_jobs` through `claimForFetch`.
- Supports stale-fetch recovery through `claimed_at` + TTL (`fetchClaimTtlMs`).
- For each job:
  - fetches the block from `BlockSource`,
  - saves the row to `voryn_blocks` in a transaction,
  - bulk-inserts `voryn_transactions` and `voryn_events`,
  - marks the job as `fetched`,
  - on failure, marks it as `failed` and sets `next_retry_at` with exponential backoff.

### `SequencerWorker`

`SequencerWorker` advances the chain committed position. It takes fetched blocks in strict order, checks the link to the previous committed block, and saves the new progress in `voryn_chain_cursor`.

- Commits up to `maxBlocksPerTick` sequential blocks per tick (`N+1`, `N+2`, ...).
- For each block in a transaction:
  - reads `voryn_chain_cursor`,
  - checks that the next job has status `fetched`,
  - reads the next block from `voryn_blocks`,
  - checks `parent_hash` against `last_committed_hash`,
  - advances `last_committed_*` in `voryn_chain_cursor`,
  - marks the job as `committed`.
- If `parent_hash` differs from `last_committed_hash`, finds the common ancestor through `BlockSource`, deletes data
  after it, moves `voryn_chain_cursor` back to the ancestor, increments `reorg_version`, and atomically rewinds affected
  reaction cursors. Lagging reaction cursors keep their positions but receive the new version.

### `RetentionService`

`RetentionService` removes data outside the working retention depth relative to committed progress. It does not wait
for reactions to catch up.

- Locks the chain cursor during cleanup to coordinate with Head, reorg, and reaction history-gap updates.
- Computes the purge boundary in a transaction as `last_committed_block - retentionDepthBlocks`.
- Aligns the boundary down to the last block of the latest `voryn_events` partition that is fully below it; without such
  a partition the cycle deletes nothing.
- In the same transaction, up to the aligned boundary:
  - deletes rows from `voryn_block_jobs` and `voryn_blocks`,
  - drops whole partitions of `voryn_transactions` and `voryn_events`.
- Waits for partition locks for at most 5 seconds; on timeout the whole cycle is rolled back and repeated later.

## Reaction Pipeline

The reaction pipeline runs user logic over data within the committed position. Each reaction worker tracks its own cursor, so handlers can fail and catch up independently.

### `ReactionService`

- Requires a non-negative safe integer `confirmations` for each reaction worker.
- Limits reads to `min(last_committed_block, last_enqueued_block - confirmations)`.
- Scans at most 1000 blocks per tick: `windowEnd = min(boundary, cursorBlock + 1000)`. The limit is internal.
- Reads stream items in repository order: events use `(block_number, transaction_index, log_index)`, transactions use `(block_number, transaction_index)`.
- Tracks progress in `voryn_worker_cursors` with `stream_type = event` or `stream_type = transaction`.
- The event cursor stores `last_block_number`, `last_transaction_index`, `last_log_index`.
- The transaction cursor stores `last_block_number`, `last_transaction_index`, and the `-1` sentinel in `last_log_index`.
- On the first run for a new `workerName`, locks `voryn_chain_cursor` and initializes the cursor with the current committed
  position and `reorg_version`.
- Uses `blocksRepository.getOldestBlockNumber` before the read to detect a cursor before available committed history.
  Comparisons use the first unread block: `B + 1` for `(B, 2147483647, 2147483647)` and `B` for other positions.
- Rechecks a candidate gap under the chain cursor lock and saves `(firstAvailableBlock, -1, -1)` before the handler.
  After commit, logs `reaction_history_gap`; empty streams and confirmation waiting also account for gaps.
- When supplied, calls the synchronous `filter(item): boolean` outside business transactions, in stream order.
  Without a filter, all selected items are accepted.
  The filter checks the loaded item and returns `true` or `false` without writing to the database,
  making external requests or changing external state.
- Keeps one cursor: rejected items accumulate a position in memory and never call the handler. A fully rejected
  batch saves its final position with one conditional UPDATE. Pending skips are also
  checkpointed before propagating filter/handler errors. A failed checkpoint stops the tick.
- Calls `handler(item, db, workerName): Promise<void>` for each accepted item inside its own transaction.
  The configured reaction name is passed as the third argument. Handler SQL and cursor advancement use the same
  executor and commit together; counts and pending skips change only after commit. A rejected tail is saved
  with one checkpoint.
- Handler/cursor errors and version conflicts roll back the current item's SQL, preserving earlier commits.
  The executor lives only within the handler: await every query, do not retain or release it or control transactions.
- Saved rejected batches advance regularly without matches. Restart with the same cursor rescans only the unsaved
  batch tail, unless reorg or an intentional rewind changes the cursor. Initialization and history-gap accounting
  retain their infrastructure transactions.
- Atomicity applies only to SQL through the supplied executor. Other pools, HTTP effects and replay with a new
  cursor are outside the guarantee. Reorg does not compensate already committed application aggregates.
- Advances only when the cursor version still matches. A version conflict stops the current batch; the next tick reads
  the rewound state.

### Tick Order, Conditions and Preparation

`ReactionService.execute` checks the cursor version and history gap, computes the window end and returns without
prepare when the first unread block is above it. Otherwise it awaits optional `prepare()` without arguments,
rereads `voryn_chain_cursor` and compares reorgVersion with the cursor's version. A missing chain cursor or a changed
version ends the tick before `match`, the read, filters and handlers. No additional read is needed without prepare.

Then the service calls optional synchronous `match(context)` and validates the result: a condition object or an array
of them, known fields only, lists of 20-byte addresses, 32-byte topics or 4-byte selectors, and `null` only in `to`.
Values are lowercased, and conditions with an empty list are dropped. An invalid result fails the tick before the read.
If no condition is left, the stream is not read.

Repositories turn conditions into SQL before `LIMIT`. For events, a condition becomes
`address = ANY($n) AND topics[N + 1] = ANY($m) ...` for the given fields; for transactions, `from_address = ANY(..)`,
`to_address = ANY(..)` with `OR to_address IS NULL` when the list contains `null`, and
`lower(left(data, 10)) = ANY(..)`. Conditions are joined with OR, and each list is one array parameter.
`listAfterPosition` of custom `EventsRepository` and `TransactionsRepository` implementations receives the normalized
conditions before `transaction`: `undefined` means no conditions, and an empty array means no items.

The context lives in a local variable shared by that tick's `match`, filters and handlers. It is neither stored in
PostgreSQL nor carried into the next tick. Preparation runs outside business transactions; its error exits before
any checkpoint, while cursor initialization or history-gap accounting already completed is not rolled back.

When the read returns fewer than `batchSize` items and all of them are handled or skipped, the service rereads the
oldest stored block. If it is not above the first unread block of the scanned range, the cursor moves to
`(windowEnd, 2147483647, 2147483647)` with `advanceIfVersion`; this one write replaces the skipped-tail checkpoint.
Otherwise the skipped tail is saved as usual. A full batch keeps the position of its last handled or skipped item.
Reorg rewinds a cursor at the end of a block like any other position, to `(rollbackFrom, -1, -1)`.

The version check after preparation avoids processing a tick invalidated during the external wait; it does not lock
the chain. Each cursor write uses `advanceIfVersion`, so a later version conflict rolls back the accepted item's
SQL writes and stops the batch.

## Operational Tools

### `PipelineMetrics`

- Reads `latestBlock` from `BlockSource` using the same selection rule as `HeadWorker`.
- Returns lag for the `head`, `fetch`, and `sequencer` stages.
- Shows cursor/fetch freshness, `voryn_block_jobs` counters, failed blocks, and reaction worker lag by position.
- Collects all configured chains into one snapshot and one Prometheus document.

### `BlockJobRecovery`

- Returns failed block jobs to processing for one block or a range.
- Resets attempts and sets `next_retry_at = NOW()` through `BlockJobsRepository.retryFailed(...)`.

## Process Orchestration

- One worker = one separate process/container.
- Processes coordinate only through the database.
- Singleton lock (`LeaderLock`) is required for:
  - `head`
  - `sequencer`
  - `retention`
  - `event-reaction`
  - `transaction-reaction`
- `fetch` can be scaled horizontally with multiple instances.

## Tables and Streams

- Block queue: `voryn_block_jobs`
- Blocks: `voryn_blocks`
- Transactions: `voryn_transactions`
- Events: `voryn_events`
- Chain cursor: `voryn_chain_cursor`
- Reaction cursors: `voryn_worker_cursors`

Detailed schema: [DB_SCHEMA.md](./DB_SCHEMA.md)
