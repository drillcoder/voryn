# Схема БД (поля таблиц)

Документ описывает поля из файла [postgres-schema.sql](../../src/sql/postgres-schema.sql).

Нужен PostgreSQL 12 или новее с декларативным партиционированием. Voryn проверяется на PostgreSQL 16.

## `voryn_chain_cursor`

Текущее состояние прогресса индексации по каждой сети.

- `chain_id` (`INT`, PK): числовой chain id.
- `last_enqueued_block` (`BIGINT`): до какого блока задания уже поставлены в `voryn_block_jobs`.
- `last_committed_block` (`BIGINT`): последний блок в committed-позиции.
- `last_committed_hash` (`VARCHAR(66)`): хэш последнего блока в committed-позиции.
- `reorg_version` (`BIGINT`): увеличивается при каждом rollback sequencer и инвалидирует устаревшие reaction batches.
- `updated_at` (`TIMESTAMPTZ`): время последнего обновления строки.

## `voryn_block_jobs`

Очередь заданий по блокам.

- `chain_id` (`INT`): сеть.
- `block_number` (`BIGINT`): номер блока.
- `status` (`TEXT`): статус задания (`pending`, `fetching`, `fetched`, `committed`, `failed`).
- `attempts` (`INT`, default `0`): число попыток обработки.
- `next_retry_at` (`TIMESTAMPTZ`, nullable): когда job можно снова брать в работу после ошибки.
- `claimed_by` (`TEXT`, nullable): сгенерированный id инстанса fetch-воркера, который забрал задачу.
- `claimed_at` (`TIMESTAMPTZ`, nullable): когда задачу забрали.
- `error` (`TEXT`, nullable): текст последней ошибки.
- `updated_at` (`TIMESTAMPTZ`): время последнего изменения.

Ключи и индексы:
- PK: (`chain_id`, `block_number`)
- Index: (`chain_id`, `status`, `next_retry_at`, `block_number`)

## `voryn_blocks`

Сохраненные данные блока.

- `chain_id` (`INT`): сеть.
- `block_number` (`BIGINT`): номер блока.
- `block_hash` (`VARCHAR(66)`): хэш блока.
- `parent_hash` (`VARCHAR(66)`): хэш родительского блока.
- `block_timestamp` (`BIGINT`): timestamp блока из сети.
- `fetched_at` (`TIMESTAMPTZ`): когда блок был скачан.

Ключи и индексы:
- PK: (`chain_id`, `block_number`)

## `voryn_transactions`

Сохраненные транзакции.

- `chain_id` (`INT`): сеть.
- `block_number` (`BIGINT`): номер блока транзакции.
- `transaction_index` (`INT`): индекс транзакции внутри блока.
- `transaction_hash` (`VARCHAR(66)`): хэш транзакции.
- `from_address` (`VARCHAR(42)`): адрес отправителя.
- `to_address` (`VARCHAR(42)`, nullable): адрес получателя.
- `value` (`TEXT`): значение транзакции в wei, как строка.
- `data` (`TEXT`): calldata транзакции.

Ключи и индексы:
- PK: (`chain_id`, `block_number`, `transaction_index`)

Таблица партиционирована, см. [Партиции событий и транзакций](#партиции-событий-и-транзакций).

## `voryn_events`

Сохраненные события (логи).

- `chain_id` (`INT`): сеть.
- `block_number` (`BIGINT`): номер блока события.
- `transaction_index` (`INT`): индекс транзакции в блоке.
- `transaction_hash` (`VARCHAR(66)`): хэш транзакции события.
- `log_index` (`INT`): индекс лога.
- `address` (`VARCHAR(42)`): адрес контракта, который эмитил лог.
- `topics` (`TEXT[]`): массив топиков события.
- `data` (`TEXT`): data события.

Ключи и индексы:
- PK: (`chain_id`, `block_number`, `transaction_index`, `log_index`)

Таблица партиционирована, см. [Партиции событий и транзакций](#партиции-событий-и-транзакций).

## Партиции событий и транзакций

`voryn_transactions` и `voryn_events` устроены в два уровня:

```text
voryn_events                      PARTITION BY LIST (chain_id)
└─ voryn_events_c1                PARTITION BY RANGE (block_number), сеть 1
   ├─ voryn_events_c1_b21000000   блоки [21000000, 21001000)
   └─ voryn_events_c1_b21001000   блоки [21001000, 21002000)
```

`voryn_transactions` устроена так же: `voryn_transactions_c<chainId>` и `voryn_transactions_c<chainId>_b<fromBlock>`.

- SQL-схема создаёт только родительские таблицы `voryn_events` и `voryn_transactions`, без партиций.
- Таблицы сетей и партиции диапазонов создаёт `HeadWorker` перед постановкой блоков в очередь. Размер новой партиции задаёт опция `partitionSizeBlocks`.
- `RetentionWorker` удаляет старые данные событий и транзакций целыми партициями (`DROP TABLE`).
- У обеих таблиц одной сети всегда одинаковые диапазоны партиций.
- Партиции по умолчанию нет. Вставка события или транзакции в блок без партиции завершается ошибкой БД.
- `validatePostgresSchema` требует, чтобы обе таблицы были партиционированы по `LIST (chain_id)`. Обычные таблицы с теми же столбцами проверку не проходят.

## `voryn_worker_cursors`

Курсоры реакторов по каждому потоку отдельно.

- `worker_name` (`TEXT`): имя воркера.
- `chain_id` (`INT`): сеть.
- `stream_type` (`TEXT`): тип потока, `event` или `transaction`.
- `last_block_number` (`BIGINT`): номер последнего обработанного блока.
- `last_transaction_index` (`INT`): индекс последней обработанной транзакции.
- `last_log_index` (`INT`): индекс последнего обработанного лога для `event`; для `transaction` всегда равен `-1`.
- `reorg_version` (`BIGINT`): version reorg цепи для version-aware продвижения cursor.
- `updated_at` (`TIMESTAMPTZ`): время последнего обновления курсора.

Ключи:
- PK: (`worker_name`, `chain_id`, `stream_type`)
