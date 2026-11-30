# Архитектура Voryn

## Назначение

Voryn — каркас индексатора для EVM-сетей.  
Контур обработки блоков ставит блоки в очередь, скачивает блоки с транзакциями и событиями в нормализованные таблицы,
а затем строго по порядку продвигает committed-позицию цепи. Reaction-воркеры читают данные в пределах этой позиции и запускают пользовательскую логику.

## Базовые принципы

- Источник истины для reaction-воркеров: данные в пределах committed-позиции цепи.
- Порядок блоков: коммит только `N -> N+1` для каждой сети (`chain_id`).
- Committed-позиция хранится в `voryn_chain_cursor.last_committed_block` и `voryn_chain_cursor.last_committed_hash`.
- Данные блока пишет `FetchService`: `voryn_blocks`, `voryn_transactions` и `voryn_events`.
- `SequencerWorker` входит в контур обработки блоков и отвечает за порядок committed-позиции.
- Горячий путь должен быть дешевым: минимум join-ов, минимум массовых update-ов, явные delete по диапазонам.
- Разделение ответственности:
  - репозитории делают только простые операции с БД,
  - сервисы описывают один доменный `tick` и его транзакционные границы,
  - воркеры отвечают за polling/lifecycle, singleton-locks и wiring зависимостей.
- Изоляция реакций: падение reaction-воркера не останавливает обработку блоков.
- Singleton для критичных воркеров: через `LeaderLock`.

## Слои кода

- `src/types` — базовые типы (`ChainId`, `HashHex`, статусы и т.д.).
- `src/interfaces` — контракты доменных сущностей, репозиториев, реакций, источников данных и инфраструктуры.
- `src/services` — доменная логика одного `tick`: обработка блоков, reactions, retention, metrics и recovery.
- `src/repositories/postgres` — PostgreSQL-репозитории (по таблицам).
- `src/postgres` — PostgreSQL-инфраструктура (`LeaderLock`, `TransactionManager`, парсеры).
- `src/workers` — lifecycle-обертки (`PollingWorker`, `SingletonPollingWorker`, block/reaction воркеры).
- `src/runtime` — helper-типы и резолверы для `create(...)` фабрик.
- `src/adapters` — адаптеры внешних источников данных, сейчас `EthersBlockSource`.
- `src/metrics` — публичный facade для снимка состояния пайплайна.
- `src/recovery` — публичный facade для ручного восстановления failed block jobs.
- `src/loggers` — готовые реализации `Logger`.
- `src/sql/postgres-schema.sql` — схема таблиц.

## Контракты и модели

`src/interfaces/pipeline.ts` описывает доменные сущности пайплайна на уровне приложения: курсор цепочки, задания очереди блоков, сохраненные блоки, транзакции, события, курсоры реакторов и результат retention-очистки. Это основной контракт данных между воркерами и репозиториями.

`src/types/pipeline.ts` задает базовые ограниченные типы пайплайна: тип потока реакции и статус задания блока. Эти типы используются как единый словарь состояний во всех слоях.

Публичные параметры воркеров определены в `src/workers/*-worker.ts`, рядом с каждым воркером. Контракты конфигурации сервисов определены в `src/services/*-service.ts`, рядом с каждым сервисом. Эти контракты описывают интервалы опроса, размеры батчей, настройки повторных попыток и параметры retention/reaction. `src/runtime/options.ts` содержит общие параметры базы данных и логирования для фабрик `create(...)`.

## Репозитории

Репозитории описаны в `src/interfaces/repositories.ts`, реализации — в `src/repositories/postgres/*`.

Ключевое правило:
- один репозиторий = одна таблица БД,
- один метод = одно действие с БД.

Методы репозиториев принимают необязательный `transaction?: DbExecutor`, но сами не управляют `BEGIN/COMMIT/ROLLBACK`.

`EventsRepository` и `TransactionsRepository` также управляют партициями своей таблицы: `listPartitionRanges`,
`ensurePartitions` и `dropPartitionsThrough`. Общий SQL находится в `src/repositories/postgres/partitions.ts`. Методы,
которые создают или удаляют партиции, требуют транзакцию и ждут блокировки таблиц не дольше 5 секунд. Head и retention
вызывают их для обеих таблиц в одной транзакции, поэтому у обеих таблиц всегда одинаковые диапазоны.

## Транзакции

- Абстракция: `TransactionManager` (`src/interfaces/transaction-manager.ts`).
- PostgreSQL-реализация: `PostgresTransactionManager` (`src/postgres/transaction-manager.ts`).
- Транзакционная логика задается в сервисах через `transactionManager.run(...)`.

Это позволяет держать бизнес-сценарии и транзакционные границы в одном месте.

## Обработка блоков

Контур обработки блоков состоит из `HeadWorker`, `FetchService`, `SequencerWorker` и `RetentionService`.

### `HeadWorker`

Следит за высотой сети и ставит в очередь блоки, которые должны быть загружены. Он обновляет границу поставленных задач в `voryn_chain_cursor.last_enqueued_block`.

- Получает `latest` из `BlockSource`.
- Считает нижнюю границу доступной глубины: `floorBlock = max(0, latest - depthBlocks + 1)`.
- Если курсора нет, инициализирует `voryn_chain_cursor` и завершает тик без добавления заданий в очередь:
  - без `initialBlock` устанавливает обе позиции блоков в `latest`, а committed-хеш — в хеш этого блока,
  - с `initialBlock` требует безопасное целое число в диапазоне `[floorBlock, latest]`, устанавливает обе позиции блоков в `initialBlock - 1`, а committed-хеш — в `parentHash` этого блока; следующий тик может ставить блоки в очередь, начиная с `initialBlock`,
  - недопустимый `initialBlock` завершает тик ошибкой без записи курсора и заданий.
- Существующий курсор имеет приоритет над `initialBlock`.
- Если `last_committed_block < floorBlock - 1`, выполняет rebase:
  - читает `floorBlock` из RPC и берет `parentHash`,
  - в транзакции сдвигает `voryn_chain_cursor` на `floorBlock - 1`,
  - построчно удаляет записи до этой границы из `voryn_block_jobs`, `voryn_blocks`, `voryn_transactions` и `voryn_events`; их партиции остаются, пока их не удалит retention,
  - создаёт недостающие партиции `voryn_events` и `voryn_transactions` для `[floorBlock, latest]`,
  - добавляет jobs в диапазоне `[floorBlock, latest]`,
  - обновляет `lastEnqueuedBlock`,
  - завершает тик.
- В одной транзакции:
  - читает cursor,
  - создаёт недостающие партиции `voryn_events` и `voryn_transactions` по `partitionSizeBlocks` блоков для добавляемого диапазона,
  - добавляет jobs в диапазоне `[max(lastEnqueuedBlock + 1, floorBlock), latest]`,
  - обновляет `lastEnqueuedBlock`.

### `FetchService`

Обрабатывает очередь загрузки. Он забирает job, скачивает блок с транзакциями и событиями, сохраняет данные в таблицы и переводит job в статус `fetched`.

- Забирает задачи из `voryn_block_jobs` через `claimForFetch`.
- Поддерживает recovery stale-fetch задач через `claimed_at` + TTL (`fetchClaimTtlMs`).
- Для каждой задачи:
  - тянет блок из `BlockSource`,
  - в транзакции сохраняет строку в `voryn_blocks`,
  - bulk-вставкой сохраняет `voryn_transactions` и `voryn_events`,
  - помечает job как `fetched`,
  - при ошибке ставит `failed` и `next_retry_at` с экспоненциальным backoff.

### `SequencerWorker`

Продвигает committed-позицию цепи. Он берет загруженные блоки строго по порядку, проверяет связь с предыдущим committed-блоком и фиксирует новый прогресс в `voryn_chain_cursor`.

- За тик коммитит до `maxBlocksPerTick` последовательных блоков (`N+1`, `N+2`, ...).
- Для каждого блока в транзакции:
  - читает `voryn_chain_cursor`,
  - проверяет, что следующий job имеет статус `fetched`,
  - берет следующий блок из `voryn_blocks`,
  - проверяет `parent_hash` против `last_committed_hash`,
  - двигает `last_committed_*` в `voryn_chain_cursor`,
  - помечает job как `committed`.
- Если `parent_hash` отличается от `last_committed_hash`, ищет общий предок через `BlockSource`, удаляет данные после
  него, возвращает `voryn_chain_cursor` к предку, увеличивает `reorg_version` и атомарно отматывает затронутые reaction
  cursors. Отстающие reaction cursors сохраняют позицию, но получают новую version.

### `RetentionService`

Очищает данные за пределами рабочей глубины хранения относительно committed-позиции. Он не ждёт, пока реакции догонят цепь.

- На время очистки блокирует курсор цепи, согласуя удаление с Head, reorg и учётом пропуска истории в реакторах.
- В транзакции считает границу purge по `last_committed_block - retentionDepthBlocks`.
- Выравнивает границу вниз до последнего блока самой поздней партиции `voryn_events`, которая целиком ниже неё; если
  такой партиции нет, цикл ничего не удаляет.
- В той же транзакции до выровненной границы:
  - удаляет строки из `voryn_block_jobs` и `voryn_blocks`,
  - удаляет целые партиции `voryn_transactions` и `voryn_events`.
- Ждёт блокировки партиций не дольше 5 секунд; при таймауте весь цикл откатывается и повторяется позже.

## Reaction-контур

Reaction-контур запускает пользовательскую логику по данным в пределах committed-позиции. Каждый reaction-воркер ведет свой курсор, поэтому обработчики могут падать и догонять поток независимо друг от друга.

### `ReactionService`

- Для каждого reaction worker требует безопасное целое `confirmations >= 0`.
- Ограничивает чтение границей `min(last_committed_block, last_enqueued_block - confirmations)`.
- Читает элементы потока в порядке репозитория: события идут по `(block_number, transaction_index, log_index)`, транзакции - по `(block_number, transaction_index)`.
- Ведет прогресс в `voryn_worker_cursors` с `stream_type = event` или `stream_type = transaction`.
- Курсор событий хранит `last_block_number`, `last_transaction_index`, `last_log_index`.
- Курсор транзакций хранит `last_block_number`, `last_transaction_index` и sentinel `-1` в `last_log_index`.
- При первом запуске нового `workerName` блокирует `voryn_chain_cursor` и инициализирует cursor текущей committed-позицией
  и `reorg_version`.
- Через `blocksRepository.getOldestBlockNumber` один раз за тик проверяет курсор относительно доступной committed-истории.
- При возможном пропуске повторяет проверку под блокировкой курсора цепи и сохраняет `(firstAvailableBlock, -1, -1)`
  до handler. После commit пишет `reaction_history_gap`; пустой поток и ожидание confirmations не мешают учёту пропуска.
- При наличии вызывает синхронный `filter(item): boolean` в порядке потока до бизнес-транзакции.
  Без фильтра все выбранные элементы считаются принятыми.
  Фильтр проверяет загруженный элемент и возвращает `true` или `false`, не записывая в БД,
  не отправляя внешние запросы и не меняя внешнее состояние.
- Использует один курсор: отклонённые элементы только накапливают позицию в памяти и не вызывают handler.
  Полностью отфильтрованный batch сохраняется одним условным UPDATE в конце.
  Накопленный хвост сохраняется также перед передачей ошибки filter/handler; ошибка checkpoint останавливает tick.
- Для принятого элемента вызывает `handler(item, db, workerName): Promise<void>` в отдельной транзакции.
  Третий аргумент — имя реакции из опций. Запросы handler и курсор используют один executor и общий commit;
  счётчики и накопленные пропуски меняются только после commit. Последующий отклонённый хвост сохраняется
  одним checkpoint.
- Ошибки handler/курсора и конфликт версии откатывают записи текущего элемента, сохраняя предыдущие commit.
  Executor действует только внутри handler: дождитесь всех запросов, не сохраняйте и не освобождайте его,
  не управляйте транзакцией самостоятельно.
- Сохранённые отфильтрованные batch обеспечивают регулярный прогресс без совпадений. Рестарт с тем же курсором
  повторно сканирует только несохранённый хвост batch, если нет reorg или намеренного rewind.
  Инициализация курсора и учёт history gap сохраняют свои инфраструктурные транзакции.
- Гарантия относится только к SQL через переданный executor. Другой пул, HTTP и повторный старт с новым курсором
  в неё не входят. Reorg не компенсирует ранее сохранённые бизнес-агрегаты.
- Продвигает cursor только при совпадении version. При конфликте version текущий batch прекращается, а следующий tick
  читает уже отмотанное состояние.

### Подготовка пачки

`ReactionService.execute` загружает подтверждённую пачку и передаёт её в `processItems`. Пустая пачка завершает
обработку до вызова prepare. Для непустой пачки processItems ожидает необязательный prepare и хранит результат
в локальной переменной, общей для фильтров и handler этой попытки. Контекст не записывается в PostgreSQL
и не переносится в следующий tick.

Подготовка выполняется до цикла элементов и вне бизнес-транзакций. Её ошибка завершает попытку до checkpoint
элементов; уже выполненные в execute создание курсора или учёт недоступной истории не откатываются.

После подготовки сервис повторно читает `voryn_chain_cursor` и сравнивает reorgVersion с версией загруженной пачки.
Отсутствие курсора или изменение версии завершает попытку до фильтров и handler. Без prepare дополнительное чтение
не требуется. Эта проверка отсеивает пачку, устаревшую за время внешнего ожидания, но не блокирует цепочку на время
дальнейшей обработки. Каждая запись курсора использует `advanceIfVersion`: более поздний конфликт версии откатывает
SQL-записи принятого элемента и прекращает обработку пачки.

## Операционные инструменты

### `PipelineMetrics`

- Читает `latestBlock` из `BlockSource`.
- Возвращает lag стадий `head`, `fetch`, `sequencer`.
- Показывает свежесть cursor/fetch, счетчики `voryn_block_jobs`, список failed-блоков и lag reaction-воркеров по позициям.
- Собирает все настроенные сети в один snapshot и один Prometheus document.

### `BlockJobRecovery`

- Возвращает failed block jobs в обработку для одного блока или диапазона.
- Сбрасывает attempts и выставляет `next_retry_at = NOW()` через `BlockJobsRepository.retryFailed(...)`.

## Оркестрация процессов

- Один воркер = один отдельный процесс/контейнер.
- Координация процессов только через БД.
- Singleton-lock (`LeaderLock`) нужен для:
  - `head`
  - `sequencer`
  - `retention`
  - `event-reaction`
  - `transaction-reaction`
- `fetch` можно масштабировать горизонтально (несколько экземпляров).

## Таблицы и потоки

- Очередь блоков: `voryn_block_jobs`
- Блоки: `voryn_blocks`
- Транзакции: `voryn_transactions`
- События: `voryn_events`
- Курсор цепочки: `voryn_chain_cursor`
- Курсоры реакторов: `voryn_worker_cursors`

Подробная схема: [DB_SCHEMA.md](./DB_SCHEMA.md)
