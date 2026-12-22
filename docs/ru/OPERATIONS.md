# Эксплуатация

Этот runbook описывает, как запускать и сопровождать Voryn в живой системе.
Он про процессы, порядок запуска, масштабирование, мониторинг, recovery и типовые инциденты.

Подробности архитектуры: [ARCHITECTURE.md](./ARCHITECTURE.md).
Поля таблиц: [DB_SCHEMA.md](./DB_SCHEMA.md).

## Компоненты

Запускайте воркеры как отдельные процессы или контейнеры. Процессы координируются через PostgreSQL.

- `HeadWorker`: один экземпляр на `chainId`.
- `FetchWorker`: один или несколько экземпляров на `chainId`.
- `SequencerWorker`: один экземпляр на `chainId`.
- `RetentionWorker`: один экземпляр на `chainId`.
- Reaction workers: один экземпляр на пару `workerName + chainId`.

`HeadWorker`, `SequencerWorker`, `RetentionWorker` и reaction workers работают как singleton-воркеры.
Они используют `LeaderLock`, поэтому дублирующие процессы не должны одновременно выполнять одну и ту же singleton-нагрузку.
`FetchWorker` не использует singleton-lock и может масштабироваться горизонтально.

Process runner должен зарегистрировать `onFailure` до запуска singleton-воркера. При потере leader lock воркер
сам останавливается, а listener должен сообщить об ошибке и установить ненулевой exit code, чтобы менеджер процессов
перезапустил процесс.

```ts
worker.onFailure((error) => {
    console.error(error);
    process.exitCode = 1;
});

await worker.start();
```

## Порядок запуска

Для новой среды используйте такой порядок:

1. Запустить PostgreSQL.
2. Применить SQL-схему из `src/sql/postgres-schema.sql`.
3. Запустить `HeadWorker`.
4. Запустить один или несколько процессов `FetchWorker`.
5. Запустить `SequencerWorker`.
6. Запустить `RetentionWorker`.
7. Запустить reaction workers.

## Options воркеров

Фабрики всех воркеров и `BlockJobRecovery.create()` проверяют числовые options до создания пула БД и RPC-подключения.
Неверное значение отклоняет `create()` ошибкой, в которой названы компонент и option, например
`Head depthBlocks must be a positive safe integer`. Voryn никогда не подменяет неверное значение молча:

- `chainId`, `depthBlocks`, `partitionSizeBlocks`, `fetchBatchSize`, `fetchConcurrency`, `fetchClaimTtlMs`,
  `retryMaxAttempts`, `retryBaseDelayMs`, `retryMaxDelayMs`, `maxBlocksPerTick`, `retentionDepthBlocks` и
  `batchSize` должны быть положительными безопасными целыми.
- `delayBetweenTicksMs` и `confirmations` должны быть неотрицательными безопасными целыми.
- `retryMaxDelayMs` не может быть меньше `retryBaseDelayMs`.

Общие options:

- `delayBetweenTicksMs`: пауза между ticks воркера. `0` запускает следующий tick сразу после предыдущего.
- `dbUrl`: строка подключения к PostgreSQL, если зависимости не переданы через `overrides`.
- `logLevel` или `logger`: встроенный уровень логирования или свой logger.
- `sourceConfig`: конфигурация block source для `HeadWorker`, `FetchWorker` и `SequencerWorker`. Для пользовательского
  source используется `{ chainId, source }`, для RPC — `{ network: { chainId, rpcUrls }, ...timeouts }`. Поле
  `network` существует только в RPC-ветке.
- `sourceConfig.requestTimeoutMs`: таймаут одного HTTP-запроса; по умолчанию `30_000`.
- `sourceConfig.operationTimeoutMs`: общий deadline закреплённой операции, включая переключения endpoint и ожидание
  cooldown; по умолчанию `60_000`.

RPC pool полностью повторяет допустимую операцию на другом endpoint. Fetch pipeline повторяет block job только после
ошибки pool operation. Оставляйте `fetchClaimTtlMs` заметно больше `operationTimeoutMs`, чтобы сохранить время на
запись данных в БД.

Если задано несколько `rpcUrls`, каждый tick `HeadWorker` и каждый snapshot `PipelineMetrics` запрашивают последний блок
у всех готовых endpoint сети и берут корректный блок с наибольшим номером. При N готовых endpoint это N запросов за tick
и за snapshot одной сети: учитывайте это в квотах провайдеров. Сбор ответов длится не дольше 1 секунды или
`operationTimeoutMs`, если он меньше; зависший endpoint может добавлять эту задержку к каждому tick и snapshot. Если за
это время нет ни одного корректного блока, Voryn выполняет обычное чтение с переключением endpoint и настроенными
таймаутами.

Активность pool попадает в настроенный logger Voryn как `rpc_pool_request`, `rpc_pool_response`, `rpc_pool_error`,
`rpc_pool_endpoint_switched`, `rpc_pool_endpoint_cooldown_started` и `rpc_pool_endpoint_recovered`. События содержат
`chainId`, `endpointNumber` и `hostname`, но не полный URL, query-параметры, данные авторизации или RPC payload.

`HeadWorker`:

- `depthBlocks`: максимальное окно блоков, которое `head` держит доступным для постановки в очередь. Если committed progress отстает сильнее этого окна, `head` делает rebase к доступной границе.
- `partitionSizeBlocks`: обязательное положительное безопасное целое, число блоков в новой партиции `voryn_events` и `voryn_transactions`. Новое значение действует только на партиции, созданные после изменения. См. [Размер партиции](#размер-партиции).
- `initialBlock`: необязательный первый блок при отсутствии курсора сети. Он должен находиться в диапазоне `[max(0, latestBlock - depthBlocks + 1), latestBlock]`; иначе тик `head` завершится ошибкой без записи курсора и заданий. Первый тик создаёт курсор, следующий ставит блоки в очередь, начиная с `initialBlock`. Существующий курсор имеет приоритет.

`FetchWorker`:

- `fetchBatchSize`: максимум jobs, которые worker забирает за один tick.
- `fetchConcurrency`: максимум block fetches, которые один worker process выполняет параллельно.
- `fetchClaimTtlMs`: время, после которого зависший job в статусе `fetching` можно забрать повторно.
- `retryMaxAttempts`: максимальное число fetch attempts до того, как job остается в `failed`.
- `retryBaseDelayMs`: начальная задержка retry после ошибки fetch.
- `retryMaxDelayMs`: максимальная задержка retry после повторных ошибок fetch; не меньше `retryBaseDelayMs`.

`SequencerWorker`:

- `maxBlocksPerTick`: максимум блоков, которые можно committed за один tick.

`RetentionWorker`:

- `retentionDepthBlocks`: число committed-блоков, которые хранятся позади текущей committed-позиции.

`EventReactionWorker` и `TransactionReactionWorker`:

- `workerName`: стабильное имя reaction worker. Вместе с `chainId` и типом stream оно определяет cursor и lock.
- `initialBlock`: необязательный первый блок для чтения, включительно, если у воркера нет курсора. Существующий курсор имеет приоритет.
- `batchSize`: максимум stream items, которые worker читает за один tick.
- `confirmations`: обязательное безопасное целое значение `>= 0`, которое задает отставание этого worker от последнего хеда, увиденного `HeadWorker`.
- `prepare`: необязательный async `() => Promise<TContext>`. Вызывается один раз за тик до чтения, если есть
  непросмотренные блоки; его результат — контекст для `match`, filter и handler.
- `match`: необязательный синхронный `(context) => условие | условие[]`. Условия применяются в SQL, поэтому
  неподходящие записи не читаются. Для событий — списки `address` и `topic0`–`topic3`, для транзакций — `from`, `to`
  (`null` — создание контракта) и `selectors`. Отсутствующее поле — «любое значение», пустой список — «ничего».
- `filter`: необязательный синхронный `(item) => boolean`. Проверяет элемент, не записывая в БД,
  не отправляя внешние запросы и не меняя внешнее состояние. Без filter принимаются все загруженные элементы.
- `handler`: async `(item, db, workerName) => Promise<void>` для принятого элемента.

Можно использовать prepare и handler без match и filter. Используйте match, чтобы не читать ненужные записи,
а filter — для точной проверки, которую нельзя выразить условиями.
Ранний return из handler сохраняет курсор в бизнес-транзакции; для дешёвых пропусков используйте filter.

## Масштабирование и настройки

Сначала масштабируйте `fetch`. Очередь загрузки хранится в `voryn_block_jobs`, и несколько процессов `FetchWorker` могут
забирать jobs из очереди одной сети.

Настройки `FetchWorker`:

- Увеличивайте число процессов `FetchWorker`, когда `fetch` lag растет, а RPC и PostgreSQL еще имеют запас.
- Увеличивайте `fetchConcurrency`, когда один процесс `FetchWorker` недогружен и RPC provider разрешает больше параллельных запросов.
- Увеличивайте `fetchBatchSize`, когда один tick `FetchWorker` слишком маленький и воркеры слишком часто опрашивают очередь.
- Держите `fetchBatchSize >= fetchConcurrency`, чтобы один tick `FetchWorker` мог заполнить все параллельные fetch-слоты.

Настройки `SequencerWorker`:

- Увеличивайте `maxBlocksPerTick`, когда fetched jobs готовы, но `sequencer` lag продолжает расти.

Начинайте с консервативных значений. Слишком высокий `fetchConcurrency` или слишком много fetch-процессов могут
перегрузить RPC provider, увеличить число failed jobs и ухудшить retries.

## Размер партиции

`voryn_events` и `voryn_transactions` разбиты для каждой сети на партиции по `partitionSizeBlocks` блоков.
`HeadWorker` создаёт недостающие партиции в той же транзакции, в которой ставит блоки в очередь, поэтому задания без
партиции для его блока не бывает. `RetentionWorker` удаляет партиции, которые целиком вышли за окно retention.

Размер — это компромисс:

- Retention хранит до `partitionSizeBlocks - 1` лишних блоков, потому что удаляет только целые партиции.
- Создание и удаление каждой партиции — короткая DDL-операция. Очень маленькие партиции на быстрой сети означают
  частые DDL и много таблиц.

Одно и то же число блоков на разных сетях — это очень разное время:

| Сеть | Время блока | 1 000 блоков | 65 000 блоков |
| --- | --- | --- | --- |
| Ethereum | 12 с | ~3,3 часа | ~9 дней |
| Polygon PoS, Base | ~2 с | ~33 минуты | ~36 часов |
| Arbitrum One | ~0,25 с | ~4 минуты | ~4,5 часа |

Ориентир — примерно 20–70 партиций в окне retention, при этом на быстрых сетях лучше не делать партиции короче
примерно 30 минут. Например, при `retentionDepthBlocks = 65_000` для Ethereum подходит `1_000`–`3_000`, а для
Arbitrum One — около `10_000`.

Менять `partitionSizeBlocks` позже безопасно: существующие партиции сохраняют свои диапазоны, а новые начинаются там,
где закончились предыдущие.

## Reaction workers

Reaction workers запускают прикладную логику по committed-данным:

- `EventReactionWorker` читает из `voryn_events`.
- `TransactionReactionWorker` читает из `voryn_transactions`.
- У каждого worker свой cursor в `voryn_worker_cursors`.
- Идентификатор cursor: `workerName + chainId + streamType`.

При первом запуске reaction worker создает cursor на текущем committed-блоке. Он не обрабатывает старые committed-данные
до этой точки. Держите `workerName` стабильным между рестартами, если worker должен продолжать с того же cursor.

Укажите `initialBlock`, чтобы новый курсор начал читать с более раннего committed-блока. `stop()` сохраняет курсор;
`destroy()` дожидается текущего тика, удаляет курсор и останавливает воркер.

Каждый tick читает до `batchSize` элементов после сохранённого курсора, прошедших `match`, учитывая committed-границу,
confirmations и окно просмотра в 1000 блоков после блока курсора. Если прочитано меньше `batchSize` элементов и все они
обработаны или пропущены, курсор переносится на конец окна, `(windowEnd, 2147483647, 2147483647)`: блок пройден
целиком. Поэтому реакции с редкими совпадениями показывают реальное отставание. Для переноса блоки окна должны быть
сохранены; иначе курсор остаётся на последнем элементе, а следующий тик сообщает `reaction_history_gap`.
Необязательный синхронный filter отклоняет ненужные элементы без handler и бизнес-транзакций. Полностью отклонённый
batch сохраняется одним UPDATE в конце. Пропущенный хвост сохраняется также перед передачей ошибки filter/handler.
Принятый элемент сохраняет ожидаемые запросы через `db` и курсор одной транзакцией.

Ошибка handler/курсора откатывает текущий элемент, сохраняя предыдущие commit. Конфликт версии также откатывает
текущую попытку и прекращает batch; следующий tick читает актуальное состояние. Ошибка checkpoint останавливает
сканирование. Рестарт с тем же курсором повторяет только несохранённый хвост, если reorg не отмотал прогресс.
Используйте `db` только внутри handler и дожидайтесь каждого запроса. Для внешних эффектов и другого executor
нужна идемпотентность приложения. Reorg не компенсирует ранее сохранённые бизнес-агрегаты.

Важные эксплуатационные моменты:

- Reaction workers не блокируют `head`, `fetch` или `sequencer`.
- Медленный reaction worker увеличивает reaction lag, но загрузка блоков продолжается.
- Retention не ждет reaction cursors. Reaction lag включает намеренное ожидание confirmations и должен оставаться меньше `retentionDepthBlocks`.
- Reorg может привести к повторной доставке той же transaction или event, если она снова попадет в committed-цепочку.

Перед чтением каждой пачки реактор проверяет первый сохранённый блок. Если курсор раньше этого блока, а блок уже
committed, воркер сохраняет `(firstAvailableBlock, -1, -1)`, затем пишет `reaction_history_gap` на уровне `warn`.
Первый доступный элемент остаётся доступным для обработки. Перенос выполняется и при пустом потоке, и при ожидании
confirmations; ошибка handler или перезапуск не повторяют пропуск, уже учтённый в курсоре.

Предупреждение содержит `chainId`, `workerName`, `streamType`, `previousPosition`, `fromBlock`, `toBlock` и
`firstAvailableBlock`. Оно сообщает о недоступной истории блоков, а не о доказанной потере конкретных событий или
транзакций. Прежняя позиция содержит индексы, поскольку часть её блока могла быть обработана. `fromBlock` — первый
непрочитанный блок: для курсора на конце блока B это `B + 1`. Блоки выше committed,
которые Fetch ещё загружает, не доказывают пропуск; пустая таблица `voryn_blocks` не задаёт границу доступной истории.
Учёт пропуска обновляет `updatedAt` курсора и метрику давности прогресса без обработки элемента.
Если процесс упадёт между commit курсора и записью лога, предупреждение может не попасть в лог.

### Подготовка пачки

Подготовка выполняется один раз за тик до чтения и не получает записи потока. Загружайте то, что нужно `match`,
filter и handler в этом тике, например текущий список отслеживаемых адресов. Время подготовки входит в reaction lag:
воркер ждёт её завершения до чтения. Ограничивайте число одновременных запросов в prepare и держите его результат
достаточно компактным, чтобы строить из него условия на каждом тике.

Результат `match` с тысячами адресов передаётся в PostgreSQL одним параметром-массивом. Без индексов по `address`,
`topics`, `from_address` и `to_address` PostgreSQL по-прежнему просматривает сохранённые строки окна, но воркеру
возвращаются только подходящие. Voryn хранит эти значения в нижнем регистре.

Задайте таймауты запросов и предел повторов в клиенте. Voryn не ограничивает время prepare и не отменяет его;
`stop()` и `destroy()` ждут текущий проход. Зависший запрос может задержать остановку и увеличить reaction lag
до выхода данных за retention-окно.

Если необходимые данные недоступны, завершайте подготовку ошибкой. Результат false фильтра означает намеренный
пропуск с сохранением прогресса и не подходит для временного сбоя запроса. Ошибка подготовки попадает в лог
`worker_tick_failed`; следующий tick повторяет попытку от сохранённой позиции после `delayBetweenTicksMs`.
При повторяющихся сбоях проверьте внешний сервис, его лимиты и настройки клиента.

Подготовка может повторяться после ошибки, перезапуска или reorg. Используйте её для чтения; задайте срок актуальности
кэша, а для данных, зависящих от состояния цепочки, включайте соответствующий хеш блока в ключ кэша.
Наблюдайте reaction lag вместе с задержками и ошибками внешних запросов.

## Retention

`retentionDepthBlocks` — это минимальное число committed-блоков, которые нужно хранить позади текущей committed-позиции.
`RetentionWorker` удаляет данные, которые вышли за retention-окно:

- из `voryn_transactions` и `voryn_events` удаляются целые партиции (`DROP TABLE`), только когда все блоки партиции
  вышли за окно;
- из `voryn_block_jobs` и `voryn_blocks` удаляются строки до той же границы, поэтому сохранённые события всегда
  относятся к сохранённым блокам.

Так как удаляются только целые партиции, retention хранит от `retentionDepthBlocks` до
`retentionDepthBlocks + partitionSizeBlocks - 1` блоков. См. [Размер партиции](#размер-партиции).

Удаление партиции ненадолго блокирует таблицу событий или транзакций сети и сначала ждёт завершения запросов к ней.
Пока оно ждёт, новые запросы этой сети ждут за ним. Retention ждёт не дольше 5 секунд, затем весь цикл откатывается
и повторяется на следующем тике. Поэтому долгие запросы приложения к `voryn_events` или `voryn_transactions` могут
задерживать retention. Запросы к этим таблицам без фильтра по `block_number` читают все партиции сети.

Выбирайте глубину с учетом:

- максимального `confirmations` среди reaction workers;
- ожидаемого reaction lag;
- времени реакции на инциденты;
- ожидаемой глубины reorg для сети;
- лимитов истории у RPC provider;
- времени, за которое операторам могут понадобиться старые данные для отладки.

Слишком маленькое значение опасно. Если reaction worker сильно отстанет, старые строки могут стать недоступны до того,
как handler их обработает. Следите за reaction lag и держите `retentionDepthBlocks` заметно выше максимального
ожидаемого reaction lag.

Используйте следующее требование:

```text
retentionDepthBlocks > max reaction confirmations + максимальный ожидаемый processing lag + операционный запас
```

Иначе retention может удалить строки, пока reaction worker намеренно ждет confirmations.

Retention не ждет reaction cursors перед удалением старых строк. Считайте reaction lag операционным лимитом, который
должен оставаться внутри retention-окна.

Если reaction lag приближается к retention depth, сначала чините lag: при возможности остановите retention,
масштабируйте или почините reaction worker, и только потом возвращайте обычную очистку.

## Recovery

Используйте `BlockJobRecovery`, когда block jobs находятся в статусе `failed`, а причина уже устранена.
Типовые случаи: временный сбой RPC, плохой ответ RPC или ошибка в настройке provider.

Повторно отправить один failed block:

```ts
const recovery = await BlockJobRecovery.create({
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    chainId: 1,
});

await recovery.retryFailedBlock(123);
await recovery.close();
```

Повторно отправить диапазон failed blocks:

```ts
const recovery = await BlockJobRecovery.create({
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    chainId: 1,
});

await recovery.retryFailedBlockRange(124, 130);
await recovery.close();
```

Повторно отправить все failed blocks:

```ts
const recovery = await BlockJobRecovery.create({
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    chainId: 1,
});

await recovery.retryAllFailedBlocks();
await recovery.close();
```

Не запускайте ручной recovery, пока причина сбоя активна. Если RPC все еще возвращает ошибки, recovery просто вернет
те же jobs обратно в failed. Также не делайте ручной recovery, когда sequencer обрабатывает reorg: дайте sequencer
закончить rollback, а `head` — заново поставить правильный диапазон в очередь.

## Метрики

`PipelineMetrics` возвращает snapshot такой структуры:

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

Поля:

- Верхнеуровневый `observedAt`: время сбора всего snapshot.
- `chains[]`: отдельный объект метрик для каждого настроенного `chainId`.
- `latestBlock`: последний блок по данным настроенного block source. Для RPC с несколькими `rpcUrls` это наибольший
  корректный блок среди endpoint, ответивших вовремя.
- `stages.head`: текущий блок стадии head и lag до `latestBlock`.
- `stages.fetch`: текущий блок стадии fetch и lag до `latestBlock`.
- `stages.sequencer`: текущий блок стадии sequencer и lag до `latestBlock`.
- Lag стадий в блоках может ненадолго стать отрицательным: воркеры и метрики читают последний блок в разное время, поэтому
  метрики могут увидеть более старую высоту.
- `maxLag`: максимальный lag в блоках и секундах.
- `freshness`: сколько секунд прошло с последнего обновления пайплайна и последнего fetch-прогресса.
- `blockStatusCounts`: счетчики jobs в статусах `pending`, `fetching`, `fetched`, `committed` и `failed`.
- `failedBlocks`: последние failed-блоки с attempts, последней ошибкой, временем следующего retry и временем обновления.
- `reactions`: курсоры reaction workers, lag от committed cursor цепи и секунды с последнего движения курсора.

Prometheus-вывод включает такие gauges:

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

Детали failed blocks доступны только в JSON snapshot. Prometheus показывает счетчик failed jobs через `voryn_pipeline_block_jobs{status="failed"}`.

Здоровое состояние обычно выглядит так:

- `head` lag небольшой для сети.
- `fetch` lag не растет постоянно и уменьшается, когда fetch-воркерам хватает мощности.
- `sequencer` lag не растет бесконечно.
- Jobs в статусе `failed` не накапливаются.
- Reaction lag остается заметно ниже `retentionDepthBlocks`.
- Время с последнего fetch или reaction progress не растет постоянно, пока воркеры запущены.

Настройте alerts на слишком большой lag стадий, появление failed jobs, отсутствие обновления progress timestamps и приближение reaction lag к `retentionDepthBlocks`.

## Типовые проблемы

### RPC недоступен

Симптомы:
- `head` не может прочитать latest block;
- `fetch` jobs переходят в `failed`;
- freshness растет;
- failed blocks показывают RPC-ошибки.

Что делать:
- проверить статус provider, credentials, rate limits и сетевой доступ;
- снизить fetch concurrency, если RPC provider ограничивает запросы;
- переключиться на рабочий provider, если он есть;
- использовать `BlockJobRecovery` только после устранения RPC-проблемы.

### Много failed jobs

Симптомы:
- `blockStatusCounts.failed` растет;
- `failedBlocks` показывает повторяющиеся attempts или похожие ошибки.

Что делать:
- сначала посмотреть ошибки failed blocks;
- понять, это provider errors, ошибки схемы/БД или проблема обработки блока;
- исправить причину до recovery;
- сначала повторить один блок, затем диапазон, если один блок прошел успешно.

### Fetch отстает

Симптомы:
- `stages.fetch.lagBlocks` растет;
- много jobs в статусе `pending`;
- RPC и PostgreSQL не перегружены.

Что делать:
- добавить процессы `FetchWorker`;
- осторожно увеличить `fetchConcurrency`;
- увеличить `fetchBatchSize`, если воркеры слишком часто опрашивают очередь;
- проверить RPC rate limits перед дальнейшим масштабированием.

### Sequencer не двигается

Симптомы:
- jobs в статусе `fetched` есть, но `stages.sequencer.block` не растет;
- `sequencer` lag увеличивается.

Что делать:
- проверить, не отсутствует ли следующий обязательный блок и не находится ли он в failed;
- посмотреть logs на `parent_hash` mismatch или rollback;
- убедиться, что `maxBlocksPerTick` не слишком мал для backlog;
- не пропускать блоки вручную, потому что committed-последовательность должна оставаться непрерывной.

### Reaction handler падает

Симптомы:
- обработка блоков продолжается, но lag одного reaction worker растет;
- `secondsSinceProgress` растет;
- logs воркера показывают ошибки handler.

Что делать:
- исправить handler или его внешнюю зависимость;
- держать side effects идемпотентными, потому что один и тот же item может быть обработан повторно;
- убедиться, что retention depth достаточно большой для текущего lag;
- перезапустить воркер после исправления.

### Retention удаляет старые данные

Симптомы:
- старые blocks, transactions, events или jobs больше не существуют;
- отставший reaction не может найти старые данные.

Что делать:
- сравнить reaction lag с `retentionDepthBlocks`;
- помнить, что retention не сбрасывает reaction cursor; если старые строки потока уже удалены, воркер продолжит с первой доступной строки после сохраненного cursor, а удаленный промежуток не будет обработан повторно;
- увеличить retention depth для будущих данных;
- считать удаленный промежуток потерянным для этого reaction worker в обычном режиме работы;
- если нужен точный replay, планировать отдельную процедуру restore/rebuild и сначала остановить или изменить retention;
- не ставить retention depth ниже операционных потребностей recovery.

### Retention или head падает с lock timeout

Симптомы:
- `worker_tick_failed` у `retention` или `head` с ошибкой PostgreSQL `lock timeout`;
- старые партиции остаются дольше ожидаемого.

Что делать:
- найти долгие запросы или открытые транзакции к `voryn_events`, `voryn_transactions` или их партициям;
- завершить или ускорить эти запросы; добавить в запросы приложения фильтр по `block_number`;
- неудачный цикл ничего не меняет и повторяется на следующем тике, ручная очистка не нужна.

### Lock уже занят

Симптомы:
- singleton worker стартует, но не выполняет работу;
- logs показывают, что `LeaderLock` не может быть получен.

Что делать:
- проверить, не запущен ли другой процесс для той же сети и роли;
- держать только одну активную singleton-нагрузку на сеть;
- если процесс умер, дождаться нормального освобождения PostgreSQL advisory lock через закрытие connection;
- проверить зависшие инфраструктурные процессы перед повторными рестартами.

## Reorg behavior

`SequencerWorker` проверяет, что следующий fetched-блок связан с текущей committed-позицией.
Если `parent_hash` следующего блока не совпадает с `voryn_chain_cursor.last_committed_hash`, sequencer считает это reorg.

Во время обработки reorg он:

- ищет общего предка через `BlockSource`;
- возвращает `voryn_chain_cursor` к этому предку;
- удаляет замененные данные после предка из `voryn_block_jobs`, `voryn_blocks`, `voryn_transactions` и `voryn_events`;
- дает `head` заново поставить правильные блоки в очередь.

Reaction workers читают только данные внутри committed-позиции. Поэтому handlers не работают с fetched, но еще
uncommitted блоками, и меньше зависят от смены ветки.

Транзакции и события из откатившихся блоков могут повторно прийти в reaction workers, если после reorg они снова
попали в committed-цепочку. Reaction handlers должны быть идемпотентными и безопасными для повторной обработки одной
и той же transaction или event.

## Production checklist

- SQL-схема из `src/sql/postgres-schema.sql` применена.
- `validatePostgresSchema` проходит на production database.
- Для каждой сети запущен ожидаемый набор воркеров.
- `PipelineMetrics` доступен мониторингу, например через endpoint приложения или exporter.
- Alerts покрывают stage lag, failed jobs, progress timestamps, которые перестали обновляться, и приближение reaction lag к `retentionDepthBlocks`.
- RPC provider имеет достаточные rate limits для настроенного fetch scale.
- `fetchConcurrency`, `fetchBatchSize` и `maxBlocksPerTick` выбраны для каждой сети с учетом лимитов RPC и PostgreSQL.
- `retentionDepthBlocks` больше ожидаемого reaction lag и времени реакции на инциденты.
- `partitionSizeBlocks` подходит к времени блока сети и окну retention.
- Reaction handlers идемпотентны.
- Operator runbooks описывают retry одного failed block и диапазона failed blocks.
