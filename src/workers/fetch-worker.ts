import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Logger } from "../interfaces/logger.js";
import type { SingleChainSourceConfig } from "../interfaces/source-config.js";
import type { RuntimeDbOptions, RuntimeLoggerOptions } from "../runtime/options.js";
import { PostgresTransactionManager } from "../postgres/transaction-manager.js";
import { PostgresBlockJobsRepository } from "../repositories/postgres/block-jobs-repository.js";
import { PostgresBlocksRepository } from "../repositories/postgres/blocks-repository.js";
import { PostgresEventsRepository } from "../repositories/postgres/events-repository.js";
import { PostgresTransactionsRepository } from "../repositories/postgres/transactions-repository.js";
import type { FetchServiceConfig } from "../services/fetch-service.js";
import { FetchService, validateFetchServiceConfig } from "../services/fetch-service.js";
import {
    combineDisposers,
    disposeAfterError,
    resolveDbDependencies,
    resolveLogger,
    resolveSingleChainId,
    resolveSingleBlockSource,
} from "../runtime/resolvers.js";
import { PollingWorker } from "./polling-worker.js";
import type {
    BlockJobsRepository,
    BlocksRepository,
    EventsRepository,
    TransactionsRepository,
} from "../interfaces/repositories.js";
import type { TransactionManager } from "../interfaces/transaction-manager.js";

export interface FetchWorkerDatabaseDependencies {
    blockJobsRepository: BlockJobsRepository;
    blocksRepository: BlocksRepository;
    transactionsRepository: TransactionsRepository;
    eventsRepository: EventsRepository;
    transactionManager: TransactionManager;
}

export type FetchWorkerOptions =
    RuntimeLoggerOptions
    & RuntimeDbOptions<FetchWorkerDatabaseDependencies>
    & {
        sourceConfig: SingleChainSourceConfig;
        delayBetweenTicksMs: number;
        fetchBatchSize: number;
        fetchConcurrency: number;
        fetchClaimTtlMs: number;
        retryMaxAttempts: number;
        retryBaseDelayMs: number;
        retryMaxDelayMs: number;
    };

export class FetchWorker extends PollingWorker {
    static async create(options: FetchWorkerOptions): Promise<FetchWorker> {
        const serviceConfig: FetchServiceConfig = {
            chainId: resolveSingleChainId(options.sourceConfig),
            delayBetweenTicksMs: options.delayBetweenTicksMs,
            fetchBatchSize: options.fetchBatchSize,
            fetchConcurrency: options.fetchConcurrency,
            fetchClaimTtlMs: options.fetchClaimTtlMs,
            retryMaxAttempts: options.retryMaxAttempts,
            retryBaseDelayMs: options.retryBaseDelayMs,
            retryMaxDelayMs: options.retryMaxDelayMs,
            instanceId: randomUUID(),
        };
        validateFetchServiceConfig(serviceConfig);
        const logger = resolveLogger(options);
        const resolvedSource = await resolveSingleBlockSource(options.sourceConfig, logger);
        let dbDispose: (() => Promise<void>) | undefined;
        try {
            const { dependencies, dispose } = await resolveDbDependencies<FetchWorkerDatabaseDependencies>(
                options,
                logger,
                (pool: Pool): FetchWorkerDatabaseDependencies => ({
                    blockJobsRepository: new PostgresBlockJobsRepository(pool),
                    blocksRepository: new PostgresBlocksRepository(pool),
                    transactionsRepository: new PostgresTransactionsRepository(pool),
                    eventsRepository: new PostgresEventsRepository(pool),
                    transactionManager: new PostgresTransactionManager(pool),
                }),
            );
            dbDispose = dispose;
            const service = new FetchService(
                serviceConfig,
                resolvedSource.source,
                dependencies.blockJobsRepository,
                dependencies.blocksRepository,
                dependencies.transactionsRepository,
                dependencies.eventsRepository,
                dependencies.transactionManager,
                logger,
            );

            return new FetchWorker(
                serviceConfig,
                service,
                logger,
                combineDisposers(dbDispose, resolvedSource.dispose),
            );
        } catch (error) {
            return await disposeAfterError(error, dbDispose, resolvedSource.dispose);
        }
    }

    private constructor(
        private readonly serviceConfig: FetchServiceConfig,
        private readonly service: FetchService,
        logger: Logger,
        dispose?: () => Promise<void>,
    ) {
        super(
            `fetch:${String(serviceConfig.chainId)}:${serviceConfig.instanceId}`,
            serviceConfig.delayBetweenTicksMs,
            logger,
            dispose,
        );
    }

    protected async tick(): Promise<void> {
        await this.service.execute();
    }

    protected override buildStartLogMeta(): Record<string, unknown> {
        return {
            instanceId: this.serviceConfig.instanceId,
            chainId: this.serviceConfig.chainId,
            fetchBatchSize: this.serviceConfig.fetchBatchSize,
            fetchConcurrency: this.serviceConfig.fetchConcurrency,
            fetchClaimTtlMs: this.serviceConfig.fetchClaimTtlMs,
            retryMaxAttempts: this.serviceConfig.retryMaxAttempts,
            retryBaseDelayMs: this.serviceConfig.retryBaseDelayMs,
            retryMaxDelayMs: this.serviceConfig.retryMaxDelayMs,
        };
    }
}
