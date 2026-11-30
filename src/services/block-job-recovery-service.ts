import type { Logger } from "../interfaces/logger.js";
import type { BlockJobsRepository } from "../interfaces/repositories.js";
import type { BlockNumber, ChainId } from "../types/chain.js";
import type { RetryAllFailedBlockJobsResult, RetryFailedBlockJobsResult } from "../interfaces/recovery.js";
import { noopLogger } from "../interfaces/logger.js";
import { assertPositiveSafeInteger } from "../utils/options.js";

export interface BlockJobRecoveryServiceConfig {
    chainId: ChainId;
}

export function validateBlockJobRecoveryServiceConfig(config: BlockJobRecoveryServiceConfig): void {
    assertPositiveSafeInteger(config.chainId, "BlockJobRecovery chainId");
}

export class BlockJobRecoveryService {
    constructor(
        private readonly config: BlockJobRecoveryServiceConfig,
        private readonly blockJobsRepository: BlockJobsRepository,
        private readonly logger: Logger = noopLogger,
    ) {
    }

    async retryFailedBlock(blockNumber: BlockNumber): Promise<RetryFailedBlockJobsResult> {
        return this.retryFailedBlockRange(blockNumber, blockNumber);
    }

    async retryFailedBlockRange(fromBlock: BlockNumber, toBlock: BlockNumber): Promise<RetryFailedBlockJobsResult> {
        if (fromBlock > toBlock) {
            throw new Error(
                `Cannot retry failed block jobs: fromBlock ${String(fromBlock)} is greater than `
                + `toBlock ${String(toBlock)}`,
            );
        }

        const retried = await this.blockJobsRepository.retryFailed(this.config.chainId, fromBlock, toBlock);

        const result = {
            chainId: this.config.chainId,
            fromBlock,
            toBlock,
            retried,
        };

        this.logger.info("failed_block_jobs_retry_requested", result);
        return result;
    }

    async retryAllFailedBlocks(): Promise<RetryAllFailedBlockJobsResult> {
        const retried = await this.blockJobsRepository.retryAllFailed(this.config.chainId);

        const result = { chainId: this.config.chainId, retried };

        this.logger.info("all_failed_block_jobs_retry_requested", result);
        return result;
    }
}
