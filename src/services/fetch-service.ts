import type { BlockSource } from "../interfaces/block-source.js";
import type { Logger } from "../interfaces/logger.js";
import { noopLogger } from "../interfaces/logger.js";
import type { BlockJob } from "../interfaces/pipeline.js";
import type {
    BlockJobsRepository,
    BlocksRepository,
    EventsRepository,
    TransactionsRepository,
} from "../interfaces/repositories.js";
import type { TransactionManager } from "../interfaces/transaction-manager.js";
import type { ChainId } from "../types/chain.js";
import { asErrorMessage } from "../utils/errors.js";
import { assertNonNegativeSafeInteger, assertPositiveSafeInteger } from "../utils/options.js";

export interface FetchServiceConfig {
    chainId: ChainId;
    delayBetweenTicksMs: number;
    fetchBatchSize: number;
    fetchConcurrency: number;
    fetchClaimTtlMs: number;
    retryMaxAttempts: number;
    retryBaseDelayMs: number;
    retryMaxDelayMs: number;
    instanceId: string;
}

export function validateFetchServiceConfig(config: FetchServiceConfig): void {
    assertPositiveSafeInteger(config.chainId, "Fetch chainId");
    assertNonNegativeSafeInteger(config.delayBetweenTicksMs, "Fetch delayBetweenTicksMs");
    assertPositiveSafeInteger(config.fetchBatchSize, "Fetch fetchBatchSize");
    assertPositiveSafeInteger(config.fetchConcurrency, "Fetch fetchConcurrency");
    assertPositiveSafeInteger(config.fetchClaimTtlMs, "Fetch fetchClaimTtlMs");
    assertPositiveSafeInteger(config.retryMaxAttempts, "Fetch retryMaxAttempts");
    assertPositiveSafeInteger(config.retryBaseDelayMs, "Fetch retryBaseDelayMs");
    assertPositiveSafeInteger(config.retryMaxDelayMs, "Fetch retryMaxDelayMs");
    if (config.retryMaxDelayMs < config.retryBaseDelayMs) {
        throw new Error("Fetch retryMaxDelayMs must not be less than retryBaseDelayMs");
    }
}

const fetchJobProcessingResult = {
    fetched: "fetched",
    failed: "failed",
    claimLost: "claimLost",
} as const;

type FetchJobProcessingResult =
    typeof fetchJobProcessingResult[keyof typeof fetchJobProcessingResult];

export class FetchService {
    constructor(
        private readonly config: FetchServiceConfig,
        private readonly source: BlockSource,
        private readonly blockJobsRepository: BlockJobsRepository,
        private readonly blocksRepository: BlocksRepository,
        private readonly transactionsRepository: TransactionsRepository,
        private readonly eventsRepository: EventsRepository,
        private readonly transactionManager: TransactionManager,
        private readonly logger: Logger = noopLogger,
    ) {
    }

    async execute(): Promise<void> {
        const chainId = this.config.chainId;
        const batchSize = this.config.fetchBatchSize;
        const concurrency = this.config.fetchConcurrency;
        const staleClaimedBefore = new Date(Date.now() - this.config.fetchClaimTtlMs);
        const jobs: { job: BlockJob; batchIndex: number }[] = [];

        for (let index = 0; index < batchSize; index++) {
            this.logger.debug("fetch_claim_started", {
                chainId,
                instanceId: this.config.instanceId,
                batchIndex: index,
            });
            const job = await this.blockJobsRepository.claimForFetch(
                chainId,
                this.config.instanceId,
                staleClaimedBefore,
            );

            if (job === null) {
                this.logger.debug("fetch_claim_empty", {
                    chainId,
                    instanceId: this.config.instanceId,
                    batchIndex: index,
                });
                break;
            }
            jobs.push({ job, batchIndex: index });

            this.logger.debug("fetch_claim_completed", {
                chainId,
                instanceId: this.config.instanceId,
                blockNumber: job.blockNumber,
                batchIndex: index,
            });
        }

        let fetched = 0;
        let failed = 0;
        let nextJobIndex = 0;
        let firstError: Error | undefined;
        const workerCount = Math.min(concurrency, jobs.length);
        const workers = Array.from({ length: workerCount }, async () => {
            try {
                while (nextJobIndex < jobs.length) {
                    const claimedJob = jobs[nextJobIndex];
                    nextJobIndex += 1;
                    const result = await this.processClaimedJob(claimedJob.job, claimedJob.batchIndex);

                    if (result === fetchJobProcessingResult.fetched) {
                        fetched += 1;
                    } else if (result === fetchJobProcessingResult.failed) {
                        failed += 1;
                    }
                }
            } catch (error) {
                firstError ??= new Error(asErrorMessage(error));
            }
        });

        await Promise.all(workers);

        if (firstError !== undefined) {
            throw firstError;
        }

        if (jobs.length > 0) {
            this.logger.info("fetch_tick_processed", {
                chainId,
                instanceId: this.config.instanceId,
                claimed: jobs.length,
                fetched,
                failed,
            });
        }
    }

    private async processClaimedJob(job: BlockJob, batchIndex: number): Promise<FetchJobProcessingResult> {
        const chainId = this.config.chainId;

        try {
            const fetchedBlock = await this.source.getBlockData(chainId, job.blockNumber);
            this.logger.debug("fetch_block_data_load_completed", {
                chainId,
                instanceId: this.config.instanceId,
                blockNumber: job.blockNumber,
                batchIndex,
                transactionCount: fetchedBlock.transactions.length,
                eventCount: fetchedBlock.logs.length,
            });

            await this.transactionManager.run(async (transaction) => {
                await this.blocksRepository.deleteByBlockNumber(chainId, job.blockNumber, transaction);
                await this.transactionsRepository.deleteByBlockNumber(chainId, job.blockNumber, transaction);
                await this.eventsRepository.deleteByBlockNumber(chainId, job.blockNumber, transaction);

                await this.blocksRepository.insert({
                    chainId,
                    blockNumber: job.blockNumber,
                    blockHash: fetchedBlock.block.hash,
                    parentHash: fetchedBlock.block.parentHash,
                    blockTimestamp: fetchedBlock.block.timestamp,
                    fetchedAt: new Date(),
                }, transaction);
                await this.transactionsRepository.insertMany(fetchedBlock.transactions, transaction);
                await this.eventsRepository.insertMany(fetchedBlock.logs, transaction);

                await this.blockJobsRepository.markFetched(
                    chainId,
                    job.blockNumber,
                    this.config.instanceId,
                    transaction,
                );
            });
            this.logger.debug("fetch_block_data_save_completed", {
                chainId,
                instanceId: this.config.instanceId,
                blockNumber: job.blockNumber,
                batchIndex,
                transactionCount: fetchedBlock.transactions.length,
                eventCount: fetchedBlock.logs.length,
            });
            return fetchJobProcessingResult.fetched;
        } catch (error) {
            this.logger.debug("fetch_block_processing_failed", {
                chainId,
                instanceId: this.config.instanceId,
                blockNumber: job.blockNumber,
                batchIndex,
                error: asErrorMessage(error),
            });

            if (this.isClaimLostError(error)) {
                this.logger.warn("fetch_claim_lost_before_mark_fetched", {
                    chainId,
                    blockNumber: job.blockNumber,
                    instanceId: this.config.instanceId,
                });
                return fetchJobProcessingResult.claimLost;
            }

            const nextRetryAt = this.buildNextRetryAt(job.attempts);
            try {
                await this.blockJobsRepository.markFetchFailed(
                    chainId,
                    job.blockNumber,
                    this.config.instanceId,
                    asErrorMessage(error),
                    nextRetryAt,
                );
                this.logger.debug("fetch_job_marked_failed", {
                    chainId,
                    instanceId: this.config.instanceId,
                    blockNumber: job.blockNumber,
                    batchIndex,
                    attemptNumber: job.attempts,
                    nextRetryAt,
                });
                return fetchJobProcessingResult.failed;
            } catch (markError) {
                if (this.isClaimLostError(markError)) {
                    this.logger.warn("fetch_claim_lost_before_mark_failed", {
                        chainId,
                        blockNumber: job.blockNumber,
                        instanceId: this.config.instanceId,
                    });
                    return fetchJobProcessingResult.claimLost;
                }

                throw markError;
            }
        }
    }

    private buildNextRetryAt(attemptNumber: number): Date | null {
        if (attemptNumber >= this.config.retryMaxAttempts) {
            return null;
        }

        const exp = Math.max(0, attemptNumber - 1);
        const delayMs = Math.min(this.config.retryMaxDelayMs, this.config.retryBaseDelayMs * (2 ** exp));
        return new Date(Date.now() + delayMs);
    }

    private isClaimLostError(error: unknown): boolean {
        const message = asErrorMessage(error);
        return message.startsWith("Cannot mark block job as fetched")
            || message.startsWith("Cannot mark block job as failed");
    }
}
