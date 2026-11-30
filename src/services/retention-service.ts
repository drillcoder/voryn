import type { Logger } from "../interfaces/logger.js";
import { noopLogger } from "../interfaces/logger.js";
import type {
    BlockJobsRepository,
    BlocksRepository,
    ChainCursorRepository,
    EventsRepository,
    TransactionsRepository,
} from "../interfaces/repositories.js";
import type { TransactionManager } from "../interfaces/transaction-manager.js";
import type { RetentionPurgeResult } from "../interfaces/pipeline.js";
import type { BlockNumber, ChainId } from "../types/chain.js";
import { assertNonNegativeSafeInteger, assertPositiveSafeInteger } from "../utils/options.js";

export interface RetentionServiceConfig {
    chainId: ChainId;
    delayBetweenTicksMs: number;
    retentionDepthBlocks: number;
}

export function validateRetentionServiceConfig(config: RetentionServiceConfig): void {
    assertPositiveSafeInteger(config.chainId, "Retention chainId");
    assertNonNegativeSafeInteger(config.delayBetweenTicksMs, "Retention delayBetweenTicksMs");
    assertPositiveSafeInteger(config.retentionDepthBlocks, "Retention retentionDepthBlocks");
}

const EMPTY_PURGE_RESULT: RetentionPurgeResult = {
    deletedBlockJobs: 0,
    deletedBlocks: 0,
    droppedTransactionPartitions: 0,
    droppedEventPartitions: 0,
    alignedPurgeToBlock: null,
};

export class RetentionService {
    constructor(
        private readonly config: RetentionServiceConfig,
        private readonly cursorRepository: ChainCursorRepository,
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
        const depthBlocks = this.config.retentionDepthBlocks;

        const result = await this.transactionManager.run(async (transaction): Promise<RetentionPurgeResult> => {
            const cursor = await this.cursorRepository.getForUpdate(chainId, transaction);
            if (cursor === null) {
                this.logger.debug("retention_purge_skipped_cursor_missing", {
                    chainId,
                    depthBlocks,
                });
                return EMPTY_PURGE_RESULT;
            }

            const purgeToBlock = cursor.lastCommittedBlock - depthBlocks;
            this.logger.debug("retention_tick_observed", {
                chainId,
                depthBlocks,
                lastCommittedBlock: cursor.lastCommittedBlock,
                lastCommittedHash: cursor.lastCommittedHash,
                lastEnqueuedBlock: cursor.lastEnqueuedBlock,
                purgeToBlock,
            });

            if (purgeToBlock < 0) {
                this.logger.debug("retention_purge_skipped_before_genesis", {
                    chainId,
                    depthBlocks,
                    lastCommittedBlock: cursor.lastCommittedBlock,
                    purgeToBlock,
                });
                return EMPTY_PURGE_RESULT;
            }

            const oldestBlock = await this.blocksRepository.getOldestBlockNumber(chainId, transaction);
            if (oldestBlock === null) {
                this.logger.debug("retention_purge_skipped_no_blocks", {
                    chainId,
                    depthBlocks,
                    lastCommittedBlock: cursor.lastCommittedBlock,
                    purgeToBlock,
                });
                return EMPTY_PURGE_RESULT;
            }

            if (oldestBlock > purgeToBlock) {
                this.logger.debug("retention_purge_skipped_oldest_after_cutoff", {
                    chainId,
                    depthBlocks,
                    lastCommittedBlock: cursor.lastCommittedBlock,
                    oldestBlock,
                    purgeToBlock,
                });
                return EMPTY_PURGE_RESULT;
            }

            const partitionRanges = await this.eventsRepository.listPartitionRanges(chainId, transaction);
            const outdatedPartitionLastBlocks = partitionRanges
                .map((range) => range.toBlockExclusive - 1)
                .filter((lastBlock) => lastBlock <= purgeToBlock);
            const alignedPurgeToBlock = outdatedPartitionLastBlocks.length === 0
                ? null
                : Math.max(...outdatedPartitionLastBlocks);
            if (alignedPurgeToBlock === null) {
                this.logger.debug("retention_purge_skipped_no_complete_partition", {
                    chainId,
                    depthBlocks,
                    lastCommittedBlock: cursor.lastCommittedBlock,
                    oldestBlock,
                    purgeToBlock,
                });
                return EMPTY_PURGE_RESULT;
            }

            this.logStage("voryn_block_jobs", oldestBlock, alignedPurgeToBlock);
            const deletedBlockJobs = await this.blockJobsRepository.deleteBlockNumberRange(
                chainId,
                oldestBlock,
                alignedPurgeToBlock,
                transaction,
            );

            this.logStage("voryn_blocks", oldestBlock, alignedPurgeToBlock);
            const deletedBlocks = await this.blocksRepository.deleteBlockNumberRange(
                chainId,
                oldestBlock,
                alignedPurgeToBlock,
                transaction,
            );

            this.logStage("voryn_transactions", oldestBlock, alignedPurgeToBlock);
            const droppedTransactionPartitions = await this.transactionsRepository.dropPartitionsThrough(
                chainId,
                alignedPurgeToBlock,
                transaction,
            );

            this.logStage("voryn_events", oldestBlock, alignedPurgeToBlock);
            const droppedEventPartitions = await this.eventsRepository.dropPartitionsThrough(
                chainId,
                alignedPurgeToBlock,
                transaction,
            );

            return {
                deletedBlockJobs,
                deletedBlocks,
                droppedTransactionPartitions,
                droppedEventPartitions,
                alignedPurgeToBlock,
            };
        });

        this.logger.info("retention_purged", { chainId, depthBlocks, ...result });
    }

    private logStage(stage: string, fromBlock: BlockNumber, toBlock: BlockNumber): void {
        this.logger.debug("retention_purge_stage_started", {
            chainId: this.config.chainId,
            depthBlocks: this.config.retentionDepthBlocks,
            stage,
            fromBlock,
            toBlock,
        });
    }
}
