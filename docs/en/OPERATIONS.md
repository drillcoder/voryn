# Operations

This runbook explains how to run and maintain Voryn in a live system.
It focuses on process layout, startup order, scaling, monitoring, recovery, and common incidents.

For architecture details, see [ARCHITECTURE.md](./ARCHITECTURE.md).
For table fields, see [DB_SCHEMA.md](./DB_SCHEMA.md).

## Components

Run workers as separate processes or containers. Processes coordinate through PostgreSQL.

- `HeadWorker`: one instance per `chainId`.
- `FetchWorker`: one or more instances per `chainId`.
- `SequencerWorker`: one instance per `chainId`.
- `RetentionWorker`: one instance per `chainId`.
- Reaction workers: one instance per `workerName + chainId`.

`HeadWorker`, `SequencerWorker`, `RetentionWorker`, and reaction workers are singleton-style workers.
They use `LeaderLock`, so duplicate processes should not process the same singleton workload at the same time.
`FetchWorker` does not use a singleton lock and can be scaled horizontally.

Process runners must register `onFailure` before starting a singleton worker. The worker stops itself if its leader
lock is lost, while the listener must report the failure and set a non-zero process exit code so the process manager
can restart it.

```ts
worker.onFailure((error) => {
    console.error(error);
    process.exitCode = 1;
});

await worker.start();
```

## Startup Order

Use this order for a new environment:

1. Start PostgreSQL.
2. Apply the SQL schema from `src/sql/postgres-schema.sql`.
3. Start `HeadWorker`.
4. Start one or more `FetchWorker` processes.
5. Start `SequencerWorker`.
6. Start `RetentionWorker`.
7. Start reaction workers.

## Worker Options

Every worker factory and `BlockJobRecovery.create()` check numeric options before opening a database pool or an RPC
connection. An invalid value rejects `create()` with an error that names the component and the option, for example
`Head depthBlocks must be a positive safe integer`. Voryn never replaces an invalid value silently:

- `chainId`, `depthBlocks`, `partitionSizeBlocks`, `fetchBatchSize`, `fetchConcurrency`, `fetchClaimTtlMs`,
  `retryMaxAttempts`, `retryBaseDelayMs`, `retryMaxDelayMs`, `maxBlocksPerTick`, `retentionDepthBlocks`, and
  `batchSize` must be positive safe integers.
- `delayBetweenTicksMs` and `confirmations` must be non-negative safe integers.
- `retryMaxDelayMs` must not be less than `retryBaseDelayMs`.

Common options:

- `delayBetweenTicksMs`: pause between worker ticks. `0` starts the next tick right after the previous one.
- `dbUrl`: PostgreSQL connection string, unless dependencies are provided through `overrides`.
- `logLevel` or `logger`: built-in log level or custom logger.
- `sourceConfig`: block-source configuration for `HeadWorker`, `FetchWorker`, and `SequencerWorker`. Use either
  `{ chainId, source }` for a custom source or `{ network: { chainId, rpcUrls }, ...timeouts }` for RPC. `network`
  exists only in the RPC branch.
- `sourceConfig.requestTimeoutMs`: timeout for one HTTP request; defaults to `30_000`.
- `sourceConfig.operationTimeoutMs`: deadline for the complete pinned operation, including endpoint switches and
  cooldown waits; defaults to `60_000`.

The RPC pool retries an eligible operation from the beginning on another endpoint. The fetch pipeline retries the
block job only after the pool operation fails. Keep `fetchClaimTtlMs` comfortably above `operationTimeoutMs` to leave
time for database writes.

With several `rpcUrls`, each `HeadWorker` tick and each `PipelineMetrics` snapshot request the latest block from every
ready endpoint of the chain and use the valid block with the highest number. N ready endpoints mean N requests per tick
and per chain snapshot, so account for this in provider quotas. Collecting responses takes at most 1 second, or
`operationTimeoutMs` if it is shorter; a hanging endpoint can add this delay to every tick and snapshot. If no endpoint
returns a valid block in time, Voryn performs a regular read with endpoint switches and the configured timeouts.

Pool activity is emitted through the configured Voryn logger as `rpc_pool_request`, `rpc_pool_response`,
`rpc_pool_error`, `rpc_pool_endpoint_switched`, `rpc_pool_endpoint_cooldown_started`, and
`rpc_pool_endpoint_recovered`. Events include `chainId`, `endpointNumber`, and `hostname`, but never the full URL,
query parameters, authorization data, or RPC payloads.

`HeadWorker`:

- `depthBlocks`: maximum block window that `head` keeps available for enqueueing. If committed progress falls behind this window, `head` rebases to the available boundary.
- `partitionSizeBlocks`: required positive safe integer, the number of blocks in a new `voryn_events` and `voryn_transactions` partition. A new value applies only to partitions created after the change. See [Partition Size](#partition-size).
- `initialBlock`: optional first block to process when no chain cursor exists. It must be within `[max(0, latestBlock - depthBlocks + 1), latestBlock]`; otherwise the head tick fails without writing a cursor or jobs. The first tick initializes the cursor; the next enqueues blocks starting with `initialBlock`. An existing cursor takes precedence.

`FetchWorker`:

- `fetchBatchSize`: maximum jobs claimed in one tick.
- `fetchConcurrency`: maximum block fetches processed in parallel by one worker process.
- `fetchClaimTtlMs`: time after which a stuck `fetching` job can be claimed again.
- `retryMaxAttempts`: maximum fetch attempts before a job stays `failed`.
- `retryBaseDelayMs`: initial retry delay after a fetch failure.
- `retryMaxDelayMs`: maximum retry delay after repeated fetch failures; not less than `retryBaseDelayMs`.

`SequencerWorker`:

- `maxBlocksPerTick`: maximum committed blocks per tick.

`RetentionWorker`:

- `retentionDepthBlocks`: number of committed blocks kept behind the current committed position.

`EventReactionWorker` and `TransactionReactionWorker`:

- `workerName`: stable reaction worker name. Together with `chainId` and stream type, it identifies the cursor and lock.
- `initialBlock`: optional first block to read, inclusively, when this worker has no cursor. An existing cursor takes precedence.
- `batchSize`: maximum stream items read in one tick.
- `confirmations`: required non-negative safe integer that controls how far this worker stays behind the latest head seen by `HeadWorker`.
- `prepare`: optional async `() => Promise<TContext>`. Runs once per tick before the read when there are unread blocks;
  its result is the context for `match`, filter and handler.
- `match`: optional synchronous `(context) => condition | condition[]`. Conditions are applied in SQL, so items that
  do not match are not read. Events use lists `address` and `topic0`–`topic3`; transactions use `from`, `to`
  (`null` means contract creation) and `selectors`. A missing field means "any value", an empty list means "nothing".
- `filter`: optional synchronous `(item) => boolean`. Checks the item without writing to the database,
  making external requests or changing external state. Omit it to accept all loaded items.
- `handler`: async `(item, db, workerName) => Promise<void>` for an accepted item.

You can use prepare and handler without match or filter. Use match to avoid reading unneeded items and filter
for an exact check that conditions cannot express.
Returning early from a handler still commits its cursor in a business transaction; use a filter for cheap skips.

## Scaling and Tuning

Scale `fetch` first. The fetch queue lives in `voryn_block_jobs`, and multiple `FetchWorker` processes can claim jobs from
the same chain queue.

`FetchWorker` settings:

- Increase the number of `FetchWorker` processes when `fetch` lag grows and RPC/PostgreSQL still have capacity.
- Increase `fetchConcurrency` when one `FetchWorker` process is underused and the RPC provider allows more parallel requests.
- Increase `fetchBatchSize` when one `FetchWorker` tick is too small and workers spend too much time polling.
- Keep `fetchBatchSize >= fetchConcurrency` so one `FetchWorker` tick can feed all concurrent fetch slots.

`SequencerWorker` settings:

- Increase `maxBlocksPerTick` when fetched jobs are ready but `sequencer` lag keeps growing.

Use conservative values first. High `fetchConcurrency` or too many fetch processes can overload the RPC provider,
increase failed jobs, and make retries worse.

## Partition Size

`voryn_events` and `voryn_transactions` are split into partitions of `partitionSizeBlocks` blocks per chain.
`HeadWorker` creates missing partitions in the same transaction that enqueues blocks, so a job never exists without a
partition for its block. `RetentionWorker` drops partitions that are fully outside the retention window.

The size is a trade-off:

- Retention keeps up to `partitionSizeBlocks - 1` extra blocks, because only whole partitions are dropped.
- Each new partition and each dropped partition is a short DDL operation. Very small partitions on a fast chain mean
  frequent DDL and many tables.

The same number of blocks covers very different time on different chains:

| Chain | Block time | 1,000 blocks | 65,000 blocks |
| --- | --- | --- | --- |
| Ethereum | 12 s | ~3.3 hours | ~9 days |
| Polygon PoS, Base | ~2 s | ~33 minutes | ~36 hours |
| Arbitrum One | ~0.25 s | ~4 minutes | ~4.5 hours |

Aim for roughly 20–70 partitions in the retention window, and avoid partitions shorter than about 30 minutes on fast
chains. For example, with `retentionDepthBlocks = 65_000`, `1_000`–`3_000` fits Ethereum, while Arbitrum One needs
about `10_000`.

Changing `partitionSizeBlocks` later is safe: existing partitions keep their ranges, and new partitions start where the
previous ones end.

## Reaction Workers

Reaction workers run application logic over committed data:

- `EventReactionWorker` reads from `voryn_events`.
- `TransactionReactionWorker` reads from `voryn_transactions`.
- Each worker has its own cursor in `voryn_worker_cursors`.
- Cursor identity is `workerName + chainId + streamType`.

On the first start, a reaction worker creates its cursor at the current committed block. It does not process older
already committed data before that point. Keep `workerName` stable across restarts if the worker should continue from
the same cursor.

Set `initialBlock` to read from an earlier committed block when creating a new cursor. `stop()` retains the cursor;
`destroy()` waits for the current tick, deletes the cursor, and stops the worker.

Each tick reads up to `batchSize` items after the saved cursor that pass `match`, bounded by committed data,
confirmations and a scanning window of 1000 blocks after the cursor block. If fewer than `batchSize` items are read
and all of them are handled or skipped, the cursor moves to the end of the window, `(windowEnd, 2147483647, 2147483647)`,
which means the block is fully passed. Reactions with rare matches therefore show real lag. The move needs the window
blocks to be stored; otherwise the cursor stays on the last item, and a later tick reports `reaction_history_gap`.
The optional synchronous filter rejects irrelevant items without handlers or business transactions. One cursor
UPDATE saves a fully rejected batch at the end. A skipped tail is also checkpointed before a filter/handler error.
Accepted items commit awaited queries through the supplied `db` with cursor progress in one transaction per item.

A handler/cursor error rolls back the current item while keeping previous commits. A version conflict also rolls
back the current item and stops the batch; the next tick reads current state. A checkpoint error stops scanning.
After restart with the same cursor, saved batches are skipped and only the unsaved tail is reread, unless reorg
rewinds progress. Keep `db` within its handler and await every query. External effects and writes through another
executor need application-level idempotency. Reorg does not compensate previously committed aggregates.

Important operational points:

- Reaction workers do not block `head`, `fetch`, or `sequencer`.
- A slow reaction worker increases reaction lag but block ingestion continues.
- Retention does not wait for reaction cursors. Reaction lag includes intentional confirmation waiting and must stay below `retentionDepthBlocks`.
- Reorgs can cause the same transaction or event to be delivered again if it is committed again after rollback.

Before reading each batch, reactions check the first stored block. If the cursor is before that block and the block
is already committed, the worker saves `(firstAvailableBlock, -1, -1)`, then logs `reaction_history_gap` at `warn` level.
The first available item remains eligible for processing. This also works with an empty stream or while waiting for
confirmations; a handler failure or restart does not repeat a gap already recorded in the cursor.

The warning includes `chainId`, `workerName`, `streamType`, `previousPosition`, `fromBlock`, `toBlock`, and
`firstAvailableBlock`. It reports unavailable block history, not a confirmed loss of specific events or transactions.
The previous position includes indexes because part of its block may have been processed already. `fromBlock` is the
first unread block: for a cursor at the end of block B it is `B + 1`. Blocks still being
fetched above the committed position do not establish a gap; an empty `voryn_blocks` table does not establish a boundary.
Accounting for a gap updates the cursor's `updatedAt` and its progress freshness metric without processing an item.
A process crash between the cursor commit and logging can prevent the warning from being written.

### Batch Preparation

Preparation runs once per tick before the read and does not receive stream items. Load what `match`, filter and
handler need for the tick, such as the current list of watched addresses. Preparation time contributes to reaction
lag: the worker waits for it before reading. Bound concurrent requests inside prepare and keep its result small
enough to build conditions from it on every tick.

A `match` result with thousands of addresses is passed to PostgreSQL as one array parameter. Without indexes on
`address`, `topics`, `from_address` and `to_address`, PostgreSQL still scans the stored rows of the window, but only
matching rows are returned to the worker. Voryn stores these values in lower case.

Set request timeouts and retry limits in your client. Voryn does not time out or cancel prepare; `stop()` and
`destroy()` wait for the current tick. A hung request can therefore delay shutdown and let reaction lag grow
until data leave the retention window.

If required data are unavailable, fail preparation. Returning false from the filter checkpoints an intentional skip,
so it is unsuitable for a temporary lookup failure. A preparation error is logged as `worker_tick_failed`; the next
tick retries from saved progress after `delayBetweenTicksMs`. Repeated failures need investigation of the external
service, its limits and client settings.

Preparation may repeat after failure, restart or reorg. Use it for reads; define cache freshness and, where results
depend on chain state, key cached data by the relevant block hash. Monitor reaction lag and external request latency
and errors together.

## Retention

`retentionDepthBlocks` is the minimum number of committed blocks to keep behind the current committed position.
`RetentionWorker` removes data that is outside the retention window:

- `voryn_transactions` and `voryn_events` lose whole partitions (`DROP TABLE`), only when every block of a partition is
  outside the window;
- `voryn_block_jobs` and `voryn_blocks` lose rows up to the same boundary, so stored events always belong to stored
  blocks.

Because only whole partitions are dropped, retention keeps from `retentionDepthBlocks` to
`retentionDepthBlocks + partitionSizeBlocks - 1` blocks. See [Partition Size](#partition-size).

Dropping a partition briefly locks the chain's event or transaction table and first waits for running queries on it.
While it waits, new queries of that chain wait behind it. Retention waits at most 5 seconds; then the whole cycle is
rolled back and repeated on the next tick. Long application queries on `voryn_events` or `voryn_transactions` can
therefore delay retention. Queries on these tables without a `block_number` filter read every partition of the chain.

Choose a depth that covers:

- the largest reaction `confirmations` value;
- expected reaction lag;
- incident response time;
- expected reorg depth for the chain;
- RPC provider history limits;
- how long operators need old block data for debugging.

Too small a value is risky. If a reaction worker falls too far behind, old rows can become unavailable before the
handler processes them. Monitor reaction lag and keep `retentionDepthBlocks` comfortably above the largest expected
reaction lag.

Use this requirement:

```text
retentionDepthBlocks > max reaction confirmations + maximum expected processing lag + operational reserve
```

Otherwise retention can delete rows while a reaction worker is intentionally waiting for confirmations.

Retention does not wait for reaction cursors before deleting old rows. Treat reaction lag as an operational limit that
must stay inside the retention window.

If reaction lag approaches retention depth, fix the lag first: pause retention if your deployment allows it, scale or
repair the reaction worker, and only then resume normal cleanup.

## Recovery

Use `BlockJobRecovery` when block jobs are in `failed` status and the cause has been fixed.
Common examples are a temporary RPC outage, a bad RPC response, or an operator mistake in provider configuration.

Retry one failed block:

```ts
const recovery = await BlockJobRecovery.create({
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    chainId: 1,
});

await recovery.retryFailedBlock(123);
await recovery.close();
```

Retry a failed range:

```ts
const recovery = await BlockJobRecovery.create({
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    chainId: 1,
});

await recovery.retryFailedBlockRange(124, 130);
await recovery.close();
```

Retry all failed blocks:

```ts
const recovery = await BlockJobRecovery.create({
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    chainId: 1,
});

await recovery.retryAllFailedBlocks();
await recovery.close();
```

Do not run manual recovery while the root cause is still active. If RPC is still returning errors, recovery will only
return the same jobs to failure. Also avoid manual recovery when the sequencer is handling a reorg; let the sequencer
finish rollback and let `head` enqueue the correct range again.

## Metrics

`PipelineMetrics` returns a snapshot in this shape:

```json
{
  "observedAt": "2026-05-30T10:00:00.000Z",
  "chains": [
    {
      "chainId": 1,
      "observedAt": "2026-05-30T10:00:00.000Z",
      "latestBlock": 1999950,
      "stages": {
        "head": { "block": 1999940, "lagBlocks": 10 },
        "fetch": { "block": 1999900, "lagBlocks": 50 },
        "sequencer": { "block": 1999880, "lagBlocks": 70 }
      },
      "maxLag": { "blocks": 70, "seconds": 840 },
      "freshness": {
        "secondsSincePipelineUpdate": 3,
        "secondsSinceFetch": 2
      },
      "blockStatusCounts": {
        "pending": 40,
        "fetching": 4,
        "fetched": 16,
        "committed": 1999800,
        "failed": 0
      },
      "failedBlocks": [
        {
          "block": 1999701,
          "attempts": 3,
          "error": "RPC timeout",
          "nextRetryAt": "2026-05-30T10:00:30.000Z",
          "updatedAt": "2026-05-30T09:59:50.000Z"
        }
      ],
      "reactions": [
        {
          "workerName": "contract-events",
          "streamType": "event",
          "block": 1999800,
          "lagBlocks": 80,
          "secondsSinceProgress": 5
        }
      ]
    }
  ]
}
```

Field notes:

- Top-level `observedAt`: when the whole snapshot was collected.
- `chains[]`: one metrics object per configured `chainId`.
- `latestBlock`: latest block reported by the configured block source. For RPC with several `rpcUrls`, the highest valid
  block among endpoints that responded in time.
- `stages.head`: current head stage block and lag from `latestBlock`.
- `stages.fetch`: current fetch stage block and lag from `latestBlock`.
- `stages.sequencer`: current sequencer stage block and lag from `latestBlock`.
- Stage lag in blocks can briefly be negative: workers and metrics read the latest block at different times, so metrics
  may see an older height.
- `maxLag`: maximum lag in blocks and seconds.
- `freshness`: seconds since the latest pipeline update and latest fetch progress.
- `blockStatusCounts`: counts of jobs in `pending`, `fetching`, `fetched`, `committed`, and `failed`.
- `failedBlocks`: recently failed blocks with attempts, last error, next retry time, and last update time.
- `reactions`: reaction worker cursors, lag from the committed chain cursor, and seconds since cursor progress.

Prometheus output includes these gauges:

- `voryn_pipeline_latest_block`
- `voryn_pipeline_stage_block`
- `voryn_pipeline_stage_lag_blocks`
- `voryn_pipeline_max_lag_blocks`
- `voryn_pipeline_max_lag_seconds`
- `voryn_pipeline_freshness_seconds`
- `voryn_pipeline_block_jobs`
- `voryn_pipeline_reaction_block`
- `voryn_pipeline_reaction_lag_blocks`
- `voryn_pipeline_reaction_seconds_since_progress`

Failed block details are available in the JSON snapshot only. Prometheus exposes failed job counts through `voryn_pipeline_block_jobs{status="failed"}`.

Healthy state usually looks like this:

- `head` lag is small for the chain.
- `fetch` lag does not grow continuously and decreases when fetch workers have enough capacity.
- `sequencer` lag does not grow without bound.
- `failed` jobs do not accumulate.
- Reaction lag stays well below `retentionDepthBlocks`.
- Time since the last fetch or reaction progress does not keep growing while workers are running.

Alert when stage lag grows too much, failed jobs appear, progress timestamps stop updating, or reaction lag approaches `retentionDepthBlocks`.

## Common Problems

### RPC is unavailable

Symptoms:
- `head` cannot read latest block;
- `fetch` jobs move to `failed`;
- freshness grows;
- failed blocks show RPC errors.

Actions:
- check provider status, credentials, rate limits, and network access;
- reduce fetch concurrency if the RPC provider limits requests;
- switch to a healthy provider if available;
- use `BlockJobRecovery` only after the RPC issue is fixed.

### Many failed jobs

Symptoms:
- `blockStatusCounts.failed` grows;
- `failedBlocks` shows repeated attempts or similar errors.

Actions:
- inspect the failed block errors first;
- check whether failures are provider errors, schema/database errors, or bad block parsing;
- fix the root cause before recovery;
- retry one block first, then retry a range if the single block succeeds.

### Fetch is behind

Symptoms:
- `stages.fetch.lagBlocks` grows;
- many jobs are `pending`;
- RPC and PostgreSQL are not saturated.

Actions:
- add more `FetchWorker` processes;
- increase `fetchConcurrency` carefully;
- increase `fetchBatchSize` if workers poll too often;
- check RPC rate limits before scaling further.

### Sequencer does not move

Symptoms:
- `fetched` jobs exist, but `stages.sequencer.block` does not advance;
- `sequencer` lag grows.

Actions:
- check whether the next required block is missing or failed;
- inspect logs for `parent_hash` mismatch or rollback;
- confirm `maxBlocksPerTick` is not too low for the backlog;
- do not skip blocks manually, because the committed sequence must remain contiguous.

### Reaction handler fails

Symptoms:
- block processing continues, but one reaction lag grows;
- `secondsSinceProgress` grows;
- worker logs show handler errors.

Actions:
- fix the handler or its downstream dependency;
- keep handler side effects idempotent because the same item can be retried;
- confirm retention depth is large enough for the lag;
- restart the worker after fixing the issue.

### Retention deletes old data

Symptoms:
- old blocks, transactions, events, or jobs are no longer present;
- a delayed reaction cannot find old data.

Actions:
- compare reaction lag with `retentionDepthBlocks`;
- remember that the reaction cursor is not reset by retention; if old stream rows were deleted, the worker will continue from the next available row after its saved cursor and the deleted gap will not be replayed;
- increase retention depth for future data;
- treat the deleted gap as lost for that reaction worker in normal operation;
- if exact replay is required, plan a separate restore/rebuild procedure and stop or change retention first;
- do not set retention depth below operational recovery needs.

### Retention or head fails with a lock timeout

Symptoms:
- `worker_tick_failed` for `retention` or `head` with a PostgreSQL `lock timeout` error;
- old partitions stay longer than expected.

Actions:
- look for long-running queries or open transactions on `voryn_events`, `voryn_transactions`, or their partitions;
- finish or shorten those queries; add a `block_number` filter to application queries;
- the failed cycle changes nothing and is repeated on the next tick, so no manual cleanup is needed.

### Lock is already held

Symptoms:
- a singleton worker starts but does not do work;
- logs show that `LeaderLock` cannot be acquired.

Actions:
- check whether another process for the same chain and role is running;
- keep only one active singleton workload per chain;
- if a process died, wait for normal PostgreSQL advisory lock release through connection close;
- investigate stale infrastructure processes before restarting repeatedly.

## Reorg Behavior

`SequencerWorker` checks that the next fetched block links to the current committed position.
If the next block `parent_hash` does not match `voryn_chain_cursor.last_committed_hash`, the sequencer treats it as a reorg.

During reorg handling it:

- finds the common ancestor through `BlockSource`;
- moves `voryn_chain_cursor` back to that ancestor;
- deletes replaced data after the ancestor from `voryn_block_jobs`, `voryn_blocks`, `voryn_transactions`, and `voryn_events`;
- lets `head` enqueue the correct blocks again.

Reaction workers read only data inside the committed position. This keeps handlers away from fetched but uncommitted
blocks and reduces exposure to branch changes.

Transactions and events from rolled-back blocks can be delivered to reaction workers again if they are committed again
after the reorg. Keep reaction handlers idempotent and safe to run more than once for the same transaction or event.

## Production Checklist

- SQL schema from `src/sql/postgres-schema.sql` has been applied.
- `validatePostgresSchema` passes against the production database.
- Each chain has the expected worker set.
- `PipelineMetrics` is available to monitoring, for example through an application endpoint or exporter.
- Alerts cover stage lag, failed jobs, progress timestamps that stop updating, and reaction lag approaching `retentionDepthBlocks`.
- RPC provider has enough rate limits for configured fetch scale.
- `fetchConcurrency`, `fetchBatchSize`, and `maxBlocksPerTick` are set per chain according to RPC and PostgreSQL capacity.
- `retentionDepthBlocks` is larger than expected reaction lag and incident response needs.
- `partitionSizeBlocks` fits the chain block time and the retention window.
- Reaction handlers are idempotent.
- Operator runbooks include how to retry one failed block and a failed range.
