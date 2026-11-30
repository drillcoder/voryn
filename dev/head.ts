import type { HeadWorkerOptions } from "../src/index.js";
import { HeadWorker } from "../src/index.js";
import {
    createDevLogger,
    envNumber,
    envValue,
    envValues,
    runWithErrorHandling,
    runWorkerLifecycleWithFailure,
} from "./runtime.js";

async function run(): Promise<void> {
    const options: HeadWorkerOptions = {
        dbUrl: envValue("DATABASE_URL", ""),
        logger: createDevLogger(),
        sourceConfig: {
            network: {
                chainId: envNumber("VORYN_CHAIN_ID", "0"),
                rpcUrls: envValues("VORYN_HEAD_RPC_URLS", ""),
            },
            requestTimeoutMs: envNumber("VORYN_HEAD_RPC_REQUEST_TIMEOUT_MS", "5000"),
            operationTimeoutMs: envNumber("VORYN_HEAD_RPC_OPERATION_TIMEOUT_MS", "60000"),
        },
        delayBetweenTicksMs: envNumber("VORYN_HEAD_DELAY_BETWEEN_TICKS_MS", "1000"),
        depthBlocks: envNumber("VORYN_HEAD_DEPTH_BLOCKS", "65000"),
        partitionSizeBlocks: envNumber("VORYN_HEAD_PARTITION_SIZE_BLOCKS", "1000"),
    };
    const worker = await HeadWorker.create(options);

    await runWorkerLifecycleWithFailure("head", worker, createDevLogger());
}

runWithErrorHandling("head", run);
