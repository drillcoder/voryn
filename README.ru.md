# Voryn

**TypeScript-библиотека для надежной индексации EVM-сетей через PostgreSQL.**

<p align="center">
  <a href="https://www.npmjs.com/package/@drillcoder/voryn"><img alt="npm" src="https://img.shields.io/npm/v/%40drillcoder%2Fvoryn?style=flat-square"></a>
  <a href="https://www.npmjs.com/package/@drillcoder/voryn"><img alt="npm downloads" src="https://img.shields.io/npm/dm/%40drillcoder%2Fvoryn?style=flat-square"></a>
  <a href="./LICENSE"><img alt="license" src="https://img.shields.io/npm/l/%40drillcoder%2Fvoryn?style=flat-square"></a>
  <a href="https://github.com/drillcoder/voryn/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/drillcoder/voryn/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="https://codecov.io/gh/drillcoder/voryn"><img alt="test coverage" src="https://codecov.io/gh/drillcoder/voryn/branch/main/graph/badge.svg"></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-6.x-3178c6?style=flat-square">
  <img alt="ethers" src="https://img.shields.io/badge/ethers-v6-2535a0?style=flat-square">
  <img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-ready-4169e1?style=flat-square">
</p>

[🇬🇧 English](./README.md) | 🇷🇺 Русский

Voryn помогает строить индексаторы, которые читают блоки из EVM RPC, сохраняют нормализованные скачанные данные, последовательно коммитят прогресс цепочки и запускают пользовательские обработчики по транзакциям и событиям.

Библиотека закрывает скучную, но критичную инфраструктуру: очереди блоков, ретраи, курсоры, singleton-locks, защиту от reorg, retention и метрики. Вы пишете бизнес-логику поверх уже закоммиченных данных.

## Для кого

Voryn подойдет командам, которые делают:

- backend для DeFi, NFT, payments, wallets и on-chain analytics;
- event-driven сервисы, которым нужно реагировать на логи контрактов;
- пайплайны для загрузки блоков, транзакций и событий в PostgreSQL;
- собственные индексаторы с контролем хранения и обработки;
- multi-chain сервисы, где прогресс каждой сети должен быть изолирован.

Voryn сфокусирован на надежных пайплайнах индексации с PostgreSQL, где хранение и обработка остаются на стороне приложения.

## Что внутри

- **Ingestion pipeline**: `HeadWorker` ставит блоки в очередь, `FetchWorker` скачивает данные, `SequencerWorker` коммитит только строгую последовательность `N -> N+1`.
- **Reorg handling**: проверка `parentHash`, поиск общего предка и откат замененных скачанных данных.
- **Horizontal fetch scaling**: несколько fetch-воркеров могут безопасно делить одну очередь через PostgreSQL.
- **Durable reactions**: `EventReactionWorker` и `TransactionReactionWorker` читают закоммиченные потоки по позиции блока и ведут собственные курсоры.
- **Operational tools**: `RetentionWorker`, `PipelineMetrics`, `BlockJobRecovery`, `ConsoleLogger`, PostgreSQL schema helper.
- **Replaceable pieces**: можно подставить свой `BlockSource`, logger, repositories, transaction manager или leader lock.

## Как это работает

```mermaid
flowchart LR
    RPC["EVM RPC"] --> Head["HeadWorker"]
    Head --> Jobs["voryn_block_jobs"]
    Jobs --> Fetch["FetchWorker x N"]
    Fetch --> Data["voryn_blocks / voryn_transactions / voryn_events"]
    Data --> Sequencer["SequencerWorker"]
    Jobs --> Sequencer
    Sequencer --> Cursor["voryn_chain_cursor"]
    Data --> Reactions["Reaction workers"]
    Cursor --> Reactions
```

- `Fetch` можно масштабировать горизонтально. Он пишет нормализованные `voryn_blocks`, `voryn_transactions` и `voryn_events`.
- `Sequencer` проверяет порядок через хеши блоков, двигает `voryn_chain_cursor` и помечает соответствующие строки
`voryn_block_jobs` как committed.
- `Head`, `Sequencer`, `Retention` и Reaction-воркеры работают как singleton-процессы через `LeaderLock`.

## Установка

```bash
npm install @drillcoder/voryn
```

Пакет опубликован как ESM и использует `ethers` v6 и `pg`.

## Инициализация БД

Voryn ожидает базовую PostgreSQL-схему из SQL-файла, который входит в npm-пакет.

Физический путь после установки:

```txt
node_modules/@drillcoder/voryn/dist/sql/postgres-schema.sql
```

Этот же файл также доступен как package subpath:

```txt
@drillcoder/voryn/sql/postgres-schema.sql
```

Можно применить SQL своим способом:

```bash
psql "$DATABASE_URL" -f node_modules/@drillcoder/voryn/dist/sql/postgres-schema.sql
```

Или использовать helper:

```ts
import { Pool } from "pg";
import { ConsoleLogger, applySqlFileToPostgresDb } from "@drillcoder/voryn";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const logger = new ConsoleLogger({ minLevel: "info" });

await applySqlFileToPostgresDb({
    pool,
    sqlFilePath: "node_modules/@drillcoder/voryn/dist/sql/postgres-schema.sql",
    logger,
});

await pool.end();
```

Готовый пример: [examples/db-apply-sql.ts](./examples/db-apply-sql.ts)

Нужен PostgreSQL 12 или новее. `voryn_events` и `voryn_transactions` разбиты на партиции по сетям и диапазонам блоков.
SQL-схема создаёт только их родительские таблицы: партиции создаёт `HeadWorker` перед постановкой блоков в очередь,
а старые партиции удаляет `RetentionWorker`. Подробнее: [устройство партиций](./docs/ru/DB_SCHEMA.md#партиции-событий-и-транзакций)
и [выбор размера партиции](./docs/ru/OPERATIONS.md#размер-партиции).

## Быстрый старт

Минимальный ingestion-контур состоит из `head`, `fetch` и `sequencer`. В продакшене их обычно запускают отдельными процессами или контейнерами.

```ts
import { FetchWorker, HeadWorker, SequencerWorker } from "@drillcoder/voryn";

const dbUrl = "postgres://user:pass@localhost:5432/voryn";
const rpcUrls = ["https://rpc.example.org", "https://fallback-rpc.example.org"];
const chainId = 1;
const logLevel = "info";

const headOptions = {
    sourceConfig: {
        network: { chainId, rpcUrls },
        requestTimeoutMs: 5_000,
        operationTimeoutMs: 60_000,
    },
    delayBetweenTicksMs: 1_000,
    depthBlocks: 65_000,
    partitionSizeBlocks: 1_000,
    // initialBlock: 20_000_000, // первый блок при создании курсора сети
    logLevel,
    dbUrl,
};

const fetchOptions = {
    sourceConfig: {
        network: { chainId, rpcUrls },
        requestTimeoutMs: 30_000,
        operationTimeoutMs: 60_000,
    },
    delayBetweenTicksMs: 100,
    fetchBatchSize: 10,
    fetchConcurrency: 2,
    fetchClaimTtlMs: 125_000,
    retryMaxAttempts: 10,
    retryBaseDelayMs: 1_000,
    retryMaxDelayMs: 10_000,
    logLevel,
    dbUrl,
};

const sequencerOptions = {
    sourceConfig: {
        network: { chainId, rpcUrls },
        requestTimeoutMs: 5_000,
        operationTimeoutMs: 60_000,
    },
    delayBetweenTicksMs: 100,
    maxBlocksPerTick: 10,
    logLevel,
    dbUrl,
};

const head = await HeadWorker.create(headOptions);
const fetch = await FetchWorker.create(fetchOptions);
const sequencer = await SequencerWorker.create(sequencerOptions);

const handleSingletonFailure = (error: Error): void => {
    console.error(error);
    process.exitCode = 1;
};
head.onFailure(handleSingletonFailure);
sequencer.onFailure(handleSingletonFailure);

await Promise.all([
    head.start(),
    fetch.start(),
    sequencer.start(),
]);
```

Полные примеры запуска:

- [HeadWorker](./examples/head-worker.ts)
- [FetchWorker](./examples/fetch-worker.ts)
- [SequencerWorker](./examples/sequencer-worker.ts)
- [RetentionWorker](./examples/retention-worker.ts)

## Реакции на события и транзакции

Reaction-воркеры читают только закоммиченные данные. У каждого `workerName` есть свой сохраняемый курсор, поэтому
обработчик можно безопасно перезапускать.

```ts
import type { EventReactionHandler, EventReactionWorkerOptions } from "@drillcoder/voryn";
import { EventReactionWorker } from "@drillcoder/voryn";

const dbUrl = "postgres://user:pass@localhost:5432/voryn";
const logLevel = "info";

const handler: EventReactionHandler = async (event, db, workerName): Promise<void> => {
    console.info("event_received", {
        blockNumber: event.blockNumber,
        transactionHash: event.transactionHash,
        logIndex: event.index,
        address: event.address,
    });

    await db.query(
        "INSERT INTO reaction_totals (worker_name, total) VALUES ($1, 1) "
        + "ON CONFLICT (worker_name) DO UPDATE SET total = reaction_totals.total + 1",
        [workerName]
    );
};

const options: EventReactionWorkerOptions = {
    chainId: 1,
    workerName: "contract-events",
    delayBetweenTicksMs: 500,
    batchSize: 1000,
    confirmations: 12,
    logLevel,
    dbUrl,
    filter: (event) => event.index === 10,
    handler,
};

const worker = await EventReactionWorker.create(options);

worker.onFailure((error) => {
    console.error(error);
    process.exitCode = 1;
});

await worker.start();
```

В примере используется таблица приложения `reaction_totals`. Создайте её перед запуском воркера:

```sql
CREATE TABLE reaction_totals (worker_name text PRIMARY KEY, total bigint NOT NULL);
```

Оба reaction-воркера поддерживают необязательный синхронный `filter(item): boolean`. Фильтр проверяет загруженный элемент и
возвращает `true` или `false`, не записывая в БД, не отправляя внешние запросы и не меняя внешнее состояние.
Для обработки всех загруженных элементов не задавайте `filter`. Результат фильтра другого типа,
включая Promise, вызывает ошибку.
Ранний return из handler сохраняет прогресс в его бизнес-транзакции; для дешёвых пропусков используйте filter.
Отклонённые элементы не вызывают handler и не открывают бизнес-транзакцию.
Их последняя позиция сохраняется в конце batch или перед передачей ошибки фильтра/handler.
Полностью отфильтрованный batch сохраняется одним UPDATE курсора. Сохранённые batch обеспечивают прогресс
при длительном отсутствии совпадений; после сбоя повторно сканируется только несохранённый хвост,
если используется тот же курсор и reorg не отмотал его позицию.

Для принятого элемента вызывается `handler(item, db, workerName): Promise<void>`. Второй аргумент —
`DbExecutor` текущей транзакции, третий — имя реакции из опций. Handler может объявлять только `(item, db)`.
Ожидаемые SQL-запросы через `db` и курсор элемента сохраняются одной транзакцией. Ошибка handler,
ошибка записи курсора или конфликт версии reorg откатывают записи этого элемента; предыдущие commit сохраняются.
Конфликт версии прекращает batch, и следующий tick читает актуальный курсор. Успешно обработанный элемент
покрывает предыдущие пропуски; последующий пропущенный хвост сохраняется отдельным checkpoint.

Используйте `db` только внутри handler и дожидайтесь каждого запроса перед возвратом. Не сохраняйте executor
для последующей работы, не освобождайте его и не выполняйте команды управления транзакцией.
HTTP-запросы и записи через другой executor не входят в эту гарантию. Handler может быть вызван повторно
после rollback, retry или reorg. Reorg отматывает курсоры, но не компенсирует ранее сохранённые агрегаты приложения.
Удаление курсора или новое имя `workerName` могут привести к повторной обработке и дополнительным эффектам.
Для внешних эффектов нужна идемпотентность на уровне приложения.

`initialBlock` необязателен для `HeadWorker` и обоих reaction-воркеров. Это первый обрабатываемый блок включительно.
Параметр используется только при отсутствии соответствующего курсора; существующий курсор имеет приоритет.
Для `HeadWorker` значение должно находиться в окне
`[max(0, latestBlock - depthBlocks + 1), latestBlock]`. Первый тик `head` создаёт курсор, следующий ставит блоки
в очередь, начиная с `initialBlock`. Значение вне окна вызывает ошибки тика без создания курсора или заданий.
Без `initialBlock` новый курсор `HeadWorker` ставится на текущий хед и задания создаются только для следующих блоков.
Новый reaction-воркер читает элементы текущего закоммиченного блока, но не более ранних блоков.

Каждый reaction worker задает собственное безопасное целое `confirmations >= 0`. Граница чтения равна меньшему из
committed progress и `lastEnqueuedBlock - confirmations`. Retention не ждет reaction workers, поэтому должно выполняться:

```text
retentionDepthBlocks > max reaction confirmations + максимальный ожидаемый processing lag + операционный запас
```

Retention удаляет данные событий и транзакций целыми партициями, поэтому позади committed-позиции хранится от
`retentionDepthBlocks` до `retentionDepthBlocks + partitionSizeBlocks - 1` блоков.

Примеры:

- [EventReactionWorker](./examples/event-reaction-worker.ts)
- [TransactionReactionWorker](./examples/transaction-reaction-worker.ts)

### Подготовка пачки

`prepare(items)` позволяет подготовить общие данные один раз для всей пачки, например загрузить правила
из БД или внешнего сервиса. Voryn дождётся подготовки до обработки элементов и передаст её результат
в `filter` и `handler` как контекст пачки.

`prepare` и `filter` необязательны: подготовленные данные могут понадобиться только обработчику.
Тип результата выводится автоматически; в аргументах callback он включает `undefined`, поэтому
в примере доступ к набору адресов проверяется через `?.`.

```ts
const worker = await EventReactionWorker.create({
    chainId: 1,
    workerName: "prepared-events",
    delayBetweenTicksMs: 1000,
    batchSize: 100,
    confirmations: 12,
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    prepare: async (events) => new Set(events.map((event) => event.address)),
    filter: (event, addresses) => (addresses?.has(event.address) ?? false),
    handler: async (event, db, workerName, addresses) => {
        await db.query("SELECT $1, $2", [(addresses?.has(event.address) ?? false), workerName]);
    },
});
```

В примере набор адресов строится локально; prepare может вместо этого загрузить правила или другие данные пачки
из БД либо внешнего сервиса. Без prepare контекст равен undefined.

## Метрики и recovery

`PipelineMetrics` дает снимок состояния пайплайна: текущий RPC head, отставание стадий, свежесть данных, статусы block jobs, failed-блоки и lag reaction-воркеров.

```ts
import { PipelineMetrics } from "@drillcoder/voryn";

const dbUrl = "postgres://user:pass@localhost:5432/voryn";

const metrics = await PipelineMetrics.create({
    dbUrl,
    sourceConfig: {
        networks: [
            {
                chainId: 1,
                rpcUrls: ["https://mainnet-rpc.example.org", "https://mainnet-fallback-rpc.example.org"],
            },
            {
                chainId: 56,
                rpcUrls: ["https://bsc-rpc.example.org", "https://bsc-fallback-rpc.example.org"],
            },
        ],
        requestTimeoutMs: 5_000,
        operationTimeoutMs: 60_000,
    },
});

const snapshot = await metrics.get();
const prometheusText = await metrics.getPrometheus();
await metrics.close();
```

- `get()` возвращает один агрегированный снимок с массивом `chains`.
- `getPrometheus()` возвращает один Prometheus text document для всех настроенных сетей. Его можно отдавать из своего `/metrics` endpoint.

Для ручного возврата failed-блоков в обработку есть `BlockJobRecovery`.

Примеры:

- [Metrics](./examples/metrics.ts)
- [BlockJobRecovery](./examples/block-job-recovery.ts)

## RPC block source

RPC-ветка `sourceConfig` заставляет Voryn создать и обслуживать внутренний `BlockSource` на базе RPC pool. Pool закрепляет
каждую операцию block source за одним endpoint. При допустимой транспортной ошибке или невалидных данных вся операция
повторяется на другом endpoint. Повторы fetch job остаются отдельным уровнем восстановления pipeline.

Внутренний адаптер валидирует хеши, адреса, `data`-поля, индексы транзакций и соответствие номера блока. Для другого
источника данных достаточно реализовать публичный интерфейс `BlockSource`. Для прямой работы с RPC pool используйте
`@drillcoder/ethers-rpc-pool`.

### Миграция на 1.1

Версия 1.1 намеренно меняет source API. Для single-chain worker замените верхнеуровневый `chainId` вместе с
`rpcUrl`/`fallbackRpcUrl` на `sourceConfig: { network: { chainId, rpcUrls: [rpcUrl, fallbackRpcUrl] } }`. Перенесите
`rpcRequestTimeoutMs` в `sourceConfig.requestTimeoutMs`; `sourceConfig.operationTimeoutMs` задаёт необязательный deadline
всей операции. Пользовательский source настраивается как `sourceConfig: { chainId, source }`, без `network`. Вместо
прямого использования `EthersBlockSource` используйте одну из этих веток; для нестандартной интеграции реализуйте
`BlockSource`.

Для `PipelineMetrics` используйте либо `sourceConfig: { networks, requestTimeoutMs?, operationTimeoutMs? }`, либо
`sourceConfig: { chainIds, source }`. Для RPC chain IDs выводятся из `networks`, а для пользовательского source
`chainIds` обязательны.

## Публичный API

Поддерживаемый публичный API импортируется из корня пакета, `@drillcoder/voryn`. Внутренние пути пакета не считаются
стабильными.

Публичный API сгруппирован по сценариям использования:

- pipeline-воркеры: `HeadWorker`, `FetchWorker`, `SequencerWorker` и `RetentionWorker`, а также соответствующий
  тип `*Options` для фабрики `create()` каждого воркера;
- реакции: `EventReactionWorker`, `TransactionReactionWorker`, их `*Options` и типы обработчиков, а также записи
  `PipelineEvent` и `PipelineTransaction`, передаваемые обработчикам;
- источники блоков: `BlockSource` и типы данных сети, необходимые для реализации собственного источника;
- эксплуатация: `PipelineMetrics`, `PipelineMetricsResult`, `BlockJobRecovery`, их параметры и типы результатов;
- логирование: `Logger`, `noopLogger`, `ConsoleLogger` и типы его настроек;
- инфраструктура PostgreSQL: интерфейсы и реализации репозиториев, `LeaderLock`, `TransactionManager`, типы исполнителя
  запросов и schema helpers.

Типы `*DatabaseDependencies` описывают `overrides` из параметров фабрик. Они нужны при замене одной или нескольких
зависимостей с реализацией на PostgreSQL. Остальные экспортируемые типы описывают входные данные и результаты этих
публичных точек расширения.

## Документация

- [Архитектура](./docs/ru/ARCHITECTURE.md)
- [Схема БД](./docs/ru/DB_SCHEMA.md)
- [Эксплуатация](./docs/ru/OPERATIONS.md)
- [Разработка](./docs/ru/DEVELOPMENT.md)

## Разработка

Команды собраны в [dev/Makefile](./dev/Makefile). Так как проверки используют зависимости проекта, запускайте их через `tools`-контейнер:

```bash
make lint
make test
make build
```

Для локального dev-окружения:

```bash
cp dev/.env.example dev/.env
make init
make ingestion-up
```
