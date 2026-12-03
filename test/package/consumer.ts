import { EventReactionWorker, HeadWorker, TransactionReactionWorker } from "@drillcoder/voryn";
import type {
    EventReactionWorkerDatabaseDependencies,
    EventReactionWorkerOptions,
    HeadWorkerOptions,
    TransactionReactionWorkerDatabaseDependencies,
    TransactionReactionWorkerOptions,
} from "@drillcoder/voryn";

const options: HeadWorkerOptions = {
    sourceConfig: {
        network: {
            chainId: 1,
            rpcUrls: ["https://rpc.example.org", "https://fallback-rpc.example.org"],
        },
        requestTimeoutMs: 5_000,
        operationTimeoutMs: 60_000,
    },
    delayBetweenTicksMs: 1_000,
    depthBlocks: 64,
    partitionSizeBlocks: 1_000,
    initialBlock: 10,
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
};

const create = (createOptions: HeadWorkerOptions): Promise<HeadWorker> => HeadWorker.create(createOptions);

const eventReactionOptions: EventReactionWorkerOptions = {
    chainId: 1,
    workerName: "voryn_events",
    delayBetweenTicksMs: 1_000,
    batchSize: 100,

    confirmations: 12,
    initialBlock: 10,
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    handler: async () => undefined,
};
const transactionReactionOptions: TransactionReactionWorkerOptions = {
    chainId: 1,
    workerName: "voryn_transactions",
    delayBetweenTicksMs: 1_000,
    batchSize: 100,

    confirmations: 24,
    initialBlock: 10,
    dbUrl: "postgres://user:pass@localhost:5432/voryn",
    logLevel: "info",
    handler: async () => undefined,
};

const createEventReaction = (
    createOptions: EventReactionWorkerOptions,
): Promise<EventReactionWorker> => EventReactionWorker.create(createOptions);
const createTransactionReaction = (
    createOptions: TransactionReactionWorkerOptions,
): Promise<TransactionReactionWorker> => TransactionReactionWorker.create(createOptions);

const withEventOverrides = (
    overrides: EventReactionWorkerDatabaseDependencies,
): EventReactionWorkerOptions => ({
    ...eventReactionOptions, dbUrl: undefined, overrides,
});
const withTransactionOverrides = (
    overrides: TransactionReactionWorkerDatabaseDependencies,
): TransactionReactionWorkerOptions => ({
    ...transactionReactionOptions, dbUrl: undefined, overrides,
});
const eventBlocksRepository = (
    dependencies: EventReactionWorkerDatabaseDependencies,
) => dependencies.blocksRepository;
const transactionBlocksRepository = (
    dependencies: TransactionReactionWorkerDatabaseDependencies,
) => dependencies.blocksRepository;

const preparedEvent = () => EventReactionWorker.create({
    ...eventReactionOptions,
    filter: undefined,
    prepare: async () => new Set(["0x1111111111111111111111111111111111111111"]),
    match: (addresses) => ({
        address: [...(addresses ?? [])],
        topic0: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"],
    }),
    handler: async (event, db, workerName, addresses) => {
        await db.query("SELECT $1, $2", [(addresses?.has(event.address) ?? false), workerName]);
    },
});
const preparedTransaction = () => TransactionReactionWorker.create({
    ...transactionReactionOptions,
    filter: undefined,
    prepare: async () => new Set(["0x1111111111111111111111111111111111111111"]),
    match: (addresses) => [{ from: [...(addresses ?? [])] }, { to: [null] }],
    handler: async () => undefined,
});
