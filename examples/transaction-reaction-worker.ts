import type {
    TransactionReactionHandler,
    TransactionReactionWorkerOptions,
} from "@drillcoder/voryn";
import { TransactionReactionWorker } from "@drillcoder/voryn";
import { id } from "ethers";

const TRANSFER_SELECTOR = id("transfer(address,uint256)").slice(0, 10);

(async () => {
    const handler: TransactionReactionHandler = async (transaction, db, workerName): Promise<void> => {
        console.info("transaction_received", {
            chainId: transaction.chainId,
            blockNumber: transaction.blockNumber,
            hash: transaction.hash,
            transactionIndex: transaction.index,
        });

        await db.query(
            "INSERT INTO reaction_totals (worker_name, total) VALUES ($1, 1) "
            + "ON CONFLICT (worker_name) DO UPDATE SET total = reaction_totals.total + 1",
            [workerName]
        );
    };
    const options: TransactionReactionWorkerOptions = {
        dbUrl: "postgres://user:pass@localhost:5432/voryn",
        logLevel: "info",
        chainId: 1,
        delayBetweenTicksMs: 500,
        workerName: "transaction-reaction-worker",
        batchSize: 500,
        confirmations: 12,
        match: () => [{ selectors: [TRANSFER_SELECTOR] }, { to: [null] }],
        filter: (transaction) => transaction.value !== "0" || transaction.to !== null,
        handler,
    };

    const worker = await TransactionReactionWorker.create(options);

    worker.onFailure((error) => {
        console.error(error);
        process.exitCode = 1;
    });

    const shutdown = async (): Promise<void> => {
        await worker.stop();
    };

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);

    await worker.start();
})().catch((error: unknown) => {
    console.error(error);
    process.exit(1);
});
