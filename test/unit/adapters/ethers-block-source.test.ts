import type { Mocked } from "vitest";
import { OperationTimeoutError, RpcPoolClosedError } from "@drillcoder/ethers-rpc-pool";
import { Network } from "ethers";
import { beforeEach, expect, test, vi } from "vitest";

import type {
    EthersBlockLike,
    EthersLogLike,
    EthersProviderLike,
    EthersTransactionLike,
} from "../../../src/adapters/ethers-block-source.js";
import { EthersBlockSource } from "../../../src/adapters/ethers-block-source.js";
import type { Logger } from "../../../src/interfaces/logger.js";

interface MockPoolConfig {
    logger?: (event: Record<string, unknown>) => void;
    networks: readonly { chainId: number; rpcUrls: readonly string[] }[];
    operationTimeoutMs: number;
    requestTimeoutMs: number;
}

const { mockProvidersByChain, mockPoolConfigs, mockPoolClose, mockPollTimeouts, mockPollErrors } = vi.hoisted(() => ({
    mockProvidersByChain: new Map<number, Mocked<EthersProviderLike>[]>(),
    mockPoolConfigs: new Array<MockPoolConfig>(),
    mockPoolClose: vi.fn(async () => undefined),
    mockPollTimeouts: new Array<number | undefined>(),
    mockPollErrors: new Array<Error>(),
}));

vi.mock(import("@drillcoder/ethers-rpc-pool"), async (importOriginal) => {
    const actual = await importOriginal();

    return {
        ...actual,
        RpcPoolManager: vi.fn().mockImplementation(function (config: MockPoolConfig) {
            mockPoolConfigs.push(config);
            return {
                close: mockPoolClose,
                executeOnEach: async <TResult>(
                    chainId: number,
                    callback: (provider: EthersProviderLike) => Promise<TResult>,
                    options?: { timeoutMs?: number },
                ) => {
                    mockPollTimeouts.push(options?.timeoutMs);
                    const pollError = mockPollErrors.shift();
                    if (pollError !== undefined) {
                        throw pollError;
                    }

                    const providers = mockProvidersByChain.get(chainId) ?? [];
                    const results = await Promise.allSettled(providers.map(async (provider) => callback(provider)));
                    return results.map((result, index) => ({
                        ...result,
                        endpointNumber: index + 1,
                        hostname: "rpc.example",
                    }));
                },
                executeWithRetry: async <TResult>(
                    chainId: number,
                    callback: (provider: EthersProviderLike) => Promise<TResult>,
                ): Promise<TResult> => {
                    const providers = mockProvidersByChain.get(chainId) ?? [];
                    let lastError: unknown;
                    for (const provider of providers) {
                        try {
                            return await callback(provider);
                        } catch (error) {
                            lastError = error;
                            if (!(error instanceof actual.RpcEndpointDataError)) {
                                throw error;
                            }
                        }
                    }

                    if (lastError instanceof Error) {
                        throw lastError;
                    }

                    throw new actual.UnknownNetworkError(chainId);
                },
            };
        }),
    };
});

const hash = (char: string): string => `0x${char.repeat(64)}`;
const address = (char: string): string => `0x${char.repeat(40)}`;

const createProviderMock = (): Mocked<EthersProviderLike> => ({
    getBlock: vi.fn(),
    getTransaction: vi.fn(),
    getLogs: vi.fn(),
    getNetwork: vi.fn(async () => Network.from(7)),
    send: vi.fn(async () => ({})),
    _wrapBlock: vi.fn(),
});

const createSource = async (
    provider: Mocked<EthersProviderLike>,
    chainId = 7n,
    fallbackProvider?: Mocked<EthersProviderLike>,
    logger?: Logger,
): Promise<EthersBlockSource> => {
    mockProvidersByChain.set(Number(chainId), fallbackProvider === undefined
        ? [provider]
        : [provider, fallbackProvider]);

    return EthersBlockSource.create({
        networks: [{
            chainId: Number(chainId),
            rpcUrls: fallbackProvider === undefined
                ? ["https://rpc.example"]
                : ["https://rpc.example", "https://fallback.example"],
        }],
        logger,
    });
};

const createLoggerMock = (): Mocked<Logger> => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
});

const createLatestBlock = (number: number, blockHash: string | null = hash("a")): EthersBlockLike => ({
    number,
    hash: blockHash,
    parentHash: hash("b"),
    timestamp: 1000,
    transactions: [],
    prefetchedTransactions: [],
});

beforeEach(() => {
    mockProvidersByChain.clear();
    mockPoolConfigs.length = 0;
    mockPoolClose.mockClear();
    mockPollTimeouts.length = 0;
    mockPollErrors.length = 0;
});

test("maps latest block, transactions and logs from ethers provider", async () => {
    const logCalls: Array<{ blockHash: string }> = [];

    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(createLatestBlock(120));
    provider._wrapBlock.mockImplementation(() => {
        const transaction: EthersTransactionLike = {
            chainId: 7n,
            blockNumber: 12,
            blockHash: hash("a"),
            index: 0,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 123n,
            data: "0x1234",
        };

        const block: EthersBlockLike = {
            number: 12,
            hash: hash("a"),
            parentHash: hash("b"),
            timestamp: 1000,
            transactions: [hash("c")],
            prefetchedTransactions: [transaction],
        };

        return block;
    });
    provider.getLogs.mockImplementation(async (filter: { blockHash: string }) => {
        logCalls.push(filter);
        const log: EthersLogLike = {
            blockNumber: 12,
            blockHash: hash("a"),
            transactionHash: hash("c"),
            transactionIndex: 0,
            index: 3,
            address: address("f"),
            topics: [hash("d"), hash("e")],
            data: "0x99",
        };

        return [log];
    });

    const source = await createSource(provider);

    await expect(source.getLatestBlockNumber(7)).resolves.toBe(120);

    const fetchedBlock = await source.getBlockData(7, 12);
    expect(fetchedBlock).toMatchObject({
        block: {
            chainId: 7,
            number: 12,
            hash: hash("a"),
            parentHash: hash("b"),
            timestamp: 1000,
        },
        transactions: [{
            chainId: 7,
            blockNumber: 12,
            blockHash: hash("a"),
            index: 0,
            hash: hash("c"),
            to: address("2"),
            from: address("1"),
            data: "0x1234",
            value: "123",
        }],
        logs: [{
            chainId: 7,
            blockNumber: 12,
            blockHash: hash("a"),
            transactionIndex: 0,
            transactionHash: hash("c"),
            address: address("f"),
            data: "0x99",
            topics: [hash("d"), hash("e")],
            index: 3,
        }],
    });
    expect(provider.getBlock.mock.calls).toEqual([["latest", false]]);
    expect(provider.send.mock.calls).toEqual([["eth_getBlockByNumber", ["0xc", true]]]);
    expect(provider._wrapBlock.mock.calls).toEqual([[{}, Network.from(7)]]);
    expect(logCalls).toEqual([{ blockHash: hash("a") }]);
});

test("drops authorization lists from raw transactions before ethers formats the block", async () => {
    const provider = createProviderMock();
    const rawBlock = {
        number: "0x9",
        hash: hash("a"),
        transactions: [
            hash("c"),
            {
                hash: hash("d"),
                type: "0x4",
                authorizationList: [{ yParity: "0xbc" }],
            },
        ],
    };
    provider.send.mockResolvedValue(rawBlock);
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });
    provider.getLogs.mockResolvedValue([]);
    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).resolves.toMatchObject({
        block: { number: 9, hash: hash("a") },
    });

    expect(provider._wrapBlock.mock.calls).toEqual([[{
        number: "0x9",
        hash: hash("a"),
        transactions: [
            hash("c"),
            { hash: hash("d"), type: "0x4" },
        ],
    }, Network.from(7)]]);
    expect(rawBlock.transactions[1]).toHaveProperty("authorizationList");
});

test.each([
    ["a non-object block", "unexpected"],
    ["a block without transactions", { number: "0x9" }],
])("passes %s to ethers unchanged", async (_name, rawBlock) => {
    const provider = createProviderMock();
    const formatError = new Error("ethers rejected block");
    provider.send.mockResolvedValue(rawBlock);
    provider._wrapBlock.mockImplementation(() => {
        throw formatError;
    });
    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toBe(formatError);
    expect(provider._wrapBlock.mock.calls).toEqual([[rawBlock, Network.from(7)]]);
});

test("falls back to getTransaction when prefetched transactions are unavailable", async () => {
    const requestedHashes: string[] = [];
    const transactionHashA = hash("a");
    const transactionHashB = hash("b");

    const provider = createProviderMock();
    const block: EthersBlockLike = {
        number: 55,
        hash: hash("c"),
        parentHash: hash("d"),
        timestamp: 77,
        transactions: [transactionHashA, transactionHashB],
        get prefetchedTransactions(): EthersTransactionLike[] {
            throw new Error("prefetch unsupported");
        },
    };

    provider._wrapBlock.mockReturnValue(block);
    provider.getTransaction.mockImplementation(async (transactionHash: string) => {
        requestedHashes.push(transactionHash);
        if (transactionHash === transactionHashA) {
            return {
                chainId: 1n,
                blockNumber: 55,
                blockHash: hash("c"),
                index: 0,
                hash: transactionHashA,
                from: address("1"),
                to: null,
                value: 1n,
                data: "0x",
            };
        }

        return {
            chainId: 1n,
            blockNumber: 55,
            blockHash: hash("c"),
            index: 1,
            hash: transactionHashB,
            from: address("2"),
            to: address("3"),
            value: 2n,
            data: "0x11",
        };
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider, 1n);

    await expect(source.getBlockData(1, 55)).resolves.toMatchObject({
        block: {
            chainId: 1,
            number: 55,
        },
        transactions: [
            {
                chainId: 1,
                blockNumber: 55,
                blockHash: hash("c"),
                index: 0,
                hash: transactionHashA,
                to: null,
                data: "0x",
                value: "1",
            },
            {
                chainId: 1,
                blockNumber: 55,
                blockHash: hash("c"),
                index: 1,
                hash: transactionHashB,
                to: address("3"),
                data: "0x11",
                value: "2",
            },
        ],
        logs: [],
    });

    expect(requestedHashes).toEqual([transactionHashA, transactionHashB]);
});

test("reads latest block number from a single provider", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(createLatestBlock(999));

    const source = await createSource(provider, 42n);

    await expect(source.getLatestBlockNumber(42)).resolves.toBe(999);
    expect(mockPollTimeouts).toEqual([]);
});

test("creates pool with network config and timeout defaults", async () => {
    const provider = createProviderMock();

    await createSource(provider, 42n);

    expect(mockPoolConfigs[0]).toMatchObject({
        networks: [{ chainId: 42, rpcUrls: ["https://rpc.example"] }],
        requestTimeoutMs: 30_000,
        operationTimeoutMs: 60_000,
    });
});

test("passes configured timeouts to the pool and closes it", async () => {
    const source = await EthersBlockSource.create({
        networks: [{ chainId: 1, rpcUrls: ["https://rpc.example"] }],
        requestTimeoutMs: 12_345,
        operationTimeoutMs: 67_890,
    });

    expect(mockPoolConfigs[0]).toMatchObject({
        requestTimeoutMs: 12_345,
        operationTimeoutMs: 67_890,
    });

    await source.close();

    expect(mockPoolClose).toHaveBeenCalledTimes(1);
});

test("maps safe pool events to stable Voryn log events", async () => {
    const logger = createLoggerMock();
    const provider = createProviderMock();
    await createSource(provider, 1n, undefined, logger);
    const poolLogger = mockPoolConfigs[0]?.logger;
    if (poolLogger === undefined) {
        throw new Error("Expected pool logger");
    }
    const base = { chainId: 1, endpointNumber: 2, hostname: "rpc.example", timestamp: 10 };

    poolLogger({ ...base, type: "request", method: "eth_blockNumber", startedAt: 10 });
    poolLogger({
        ...base,
        type: "response",
        method: "eth_blockNumber",
        startedAt: 10,
        finishedAt: 15,
        durationMs: 5,
    });
    poolLogger({
        ...base,
        type: "error",
        method: "eth_getBlockByNumber",
        startedAt: 20,
        finishedAt: 30,
        durationMs: 10,
        category: "rate-limit",
        httpStatus: 429,
        retryAfterMs: 1000,
    });
    poolLogger({
        ...base,
        type: "error",
        method: "eth_call",
        startedAt: 31,
        finishedAt: 35,
        durationMs: 4,
        category: "network",
    });
    poolLogger({
        ...base,
        type: "switch",
        category: "rate-limit",
        nextEndpointNumber: 3,
        nextHostname: "fallback.example",
    });
    poolLogger({ ...base, type: "cooldown", category: "rate-limit", cooldownUntil: 5000 });
    poolLogger({ ...base, type: "recovery" });

    expect(logger.debug.mock.calls.map(([message]) => message)).toEqual([
        "rpc_pool_request",
        "rpc_pool_response",
    ]);
    expect(logger.warn.mock.calls.map(([message]) => message)).toEqual([
        "rpc_pool_error",
        "rpc_pool_error",
        "rpc_pool_endpoint_cooldown_started",
    ]);
    expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "rpc_pool_endpoint_switched",
        "rpc_pool_endpoint_recovered",
    ]);
    expect(logger.warn.mock.calls[0]?.[1]).toMatchObject({
        chainId: 1,
        endpointNumber: 2,
        hostname: "rpc.example",
        method: "eth_getBlockByNumber",
        category: "rate-limit",
        httpStatus: 429,
        retryAfterMs: 1000,
    });
    expect(JSON.stringify([
        ...logger.debug.mock.calls,
        ...logger.info.mock.calls,
        ...logger.warn.mock.calls,
    ])).not.toContain("https://");
});

test("passes through a local callback error without trying another endpoint", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockRejectedValue(new Error("application failure"));
    const fallbackProvider = createProviderMock();
    const source = await createSource(provider, 42n, fallbackProvider);

    await expect(source.getBlock(42, 10)).rejects.toThrow("application failure");

    expect(fallbackProvider.getBlock.mock.calls).toHaveLength(0);
});

test("throws when pool network is missing", async () => {
    const provider = createProviderMock();
    const source = await createSource(provider);

    await expect(source.getLatestBlockNumber(42)).rejects.toThrow(
        "Network with chain ID 42 is not configured",
    );
});

test("reads block without prefetching transactions", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue({
        number: 55,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1234,
        transactions: [],
        prefetchedTransactions: [],
    });

    const source = await createSource(provider);

    await expect(source.getBlock(7, 55)).resolves.toMatchObject({
        chainId: 7,
        number: 55,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1234,
    });

    expect(provider.getBlock.mock.calls).toEqual([[55, false]]);
});

test("reads latest block without validating requested number", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue({
        number: 56,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1235,
        transactions: [],
        prefetchedTransactions: [],
    });

    const source = await createSource(provider);

    await expect(source.getLatestBlock(7)).resolves.toMatchObject({
        chainId: 7,
        number: 56,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1235,
    });

    expect(provider.getBlock.mock.calls).toEqual([["latest", false]]);
});

test.each([
    { name: "first endpoint is ahead", first: createLatestBlock(42), second: createLatestBlock(37) },
    { name: "second endpoint is ahead", first: createLatestBlock(37), second: createLatestBlock(42) },
    { name: "higher block has no hash", first: createLatestBlock(900, null), second: createLatestBlock(42) },
    { name: "first endpoint has no block", first: null, second: createLatestBlock(42) },
])("polls every endpoint for the latest block when $name", async ({ first, second }) => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(first);
    const fallbackProvider = createProviderMock();
    fallbackProvider.getBlock.mockResolvedValue(second);
    const source = await createSource(provider, 7n, fallbackProvider);

    await expect(source.getLatestBlock(7)).resolves.toMatchObject({ number: 42, hash: hash("a") });
    await expect(source.getLatestBlockNumber(7)).resolves.toBe(42);

    expect(provider.getBlock.mock.calls).toEqual([["latest", false], ["latest", false]]);
    expect(fallbackProvider.getBlock.mock.calls).toEqual([["latest", false], ["latest", false]]);
    expect(mockPollTimeouts).toEqual([1_000, 1_000]);
});

test("keeps the latest block when another endpoint fails", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockRejectedValue(new Error("unavailable"));
    const fallbackProvider = createProviderMock();
    fallbackProvider.getBlock.mockResolvedValue(createLatestBlock(42));
    const source = await createSource(provider, 7n, fallbackProvider);

    await expect(source.getLatestBlockNumber(7)).resolves.toBe(42);
});

test("prefers the first endpoint when latest block numbers are equal", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(createLatestBlock(42, hash("c")));
    const fallbackProvider = createProviderMock();
    fallbackProvider.getBlock.mockResolvedValue(createLatestBlock(42, hash("d")));
    const source = await createSource(provider, 7n, fallbackProvider);

    await expect(source.getLatestBlock(7)).resolves.toMatchObject({ hash: hash("c") });
});

test("falls back to a regular read when no endpoint returns the latest block", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValueOnce(null).mockResolvedValue(createLatestBlock(42));
    const fallbackProvider = createProviderMock();
    fallbackProvider.getBlock.mockResolvedValue(null);
    const source = await createSource(provider, 7n, fallbackProvider);

    await expect(source.getLatestBlockNumber(7)).resolves.toBe(42);

    expect(provider.getBlock.mock.calls).toHaveLength(2);
    expect(fallbackProvider.getBlock.mock.calls).toHaveLength(1);
});

test("falls back to a regular read when no endpoint becomes ready for polling", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(createLatestBlock(42));
    const source = await createSource(provider, 7n, createProviderMock());
    mockPollErrors.push(new OperationTimeoutError(7, 1_000));

    await expect(source.getLatestBlockNumber(7)).resolves.toBe(42);

    expect(provider.getBlock.mock.calls).toHaveLength(1);
});

test("passes through a latest block polling error", async () => {
    const provider = createProviderMock();
    const source = await createSource(provider, 7n, createProviderMock());
    mockPollErrors.push(new RpcPoolClosedError());

    await expect(source.getLatestBlockNumber(7)).rejects.toBeInstanceOf(RpcPoolClosedError);

    expect(provider.getBlock.mock.calls).toHaveLength(0);
});

test("limits latest block polling by the operation timeout", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(createLatestBlock(42));
    mockProvidersByChain.set(7, [provider, provider]);
    const source = await EthersBlockSource.create({
        networks: [{ chainId: 7, rpcUrls: ["https://rpc.example", "https://fallback.example"] }],
        operationTimeoutMs: 400,
    });

    await expect(source.getLatestBlockNumber(7)).resolves.toBe(42);

    expect(mockPollTimeouts).toEqual([400]);
});

test("throws when block is missing", async () => {
    const provider = createProviderMock();
    provider.send.mockResolvedValue(null);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 42)).rejects.toThrow(
        "block not found for chain 7 at number 42",
    );
});

test("throws when requested block is missing", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue(null);

    const source = await createSource(provider);

    await expect(source.getBlock(7, 42)).rejects.toThrow(
        "block not found for chain 7 at 42",
    );
});

test("throws when requested block number mismatches", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue({
        number: 43,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });

    const source = await createSource(provider);

    await expect(source.getBlock(7, 42)).rejects.toThrow(
        "block number mismatch for chain 7: expected 42, got 43",
    );
});

test("throws when requested block hash is missing", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue({
        number: 42,
        hash: null,
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });

    const source = await createSource(provider);

    await expect(source.getBlock(7, 42)).rejects.toThrow(
        "block hash is missing for chain 7 at number 42",
    );
});

test("classifies malformed block hashes as endpoint data errors", async () => {
    const provider = createProviderMock();
    provider.getBlock.mockResolvedValue({
        number: 55,
        hash: "invalid",
        parentHash: hash("b"),
        timestamp: 1234,
        transactions: [],
        prefetchedTransactions: [],
    });
    const source = await createSource(provider);

    await expect(source.getBlock(7, 55)).rejects.toMatchObject({
        name: "RpcEndpointDataError",
    });
});

test("throws on log block hash mismatch", async () => {
    const provider = createProviderMock();
    const block: EthersBlockLike = {
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    };
    const log: EthersLogLike = {
        blockNumber: 9,
        blockHash: hash("c"),
        transactionHash: hash("d"),
        transactionIndex: 0,
        index: 0,
        address: address("f"),
        topics: [],
        data: "0x",
    };
    provider._wrapBlock.mockReturnValue(block);
    provider.getLogs.mockResolvedValue([log]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "log block hash mismatch for chain 7 block 9",
    );
});

test("rejects block data when logs request by block hash fails", async () => {
    const provider = createProviderMock();
    const block: EthersBlockLike = {
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    };
    provider._wrapBlock.mockReturnValue(block);
    provider.getLogs.mockRejectedValue(new Error("unknown block"));

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow("unknown block");
    expect(provider.getLogs.mock.calls).toEqual([[{ blockHash: hash("a") }]]);
});

test("returns empty logs when the endpoint knows the block and it has no logs", async () => {
    const provider = createProviderMock();
    const block: EthersBlockLike = {
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    };
    provider._wrapBlock.mockReturnValue(block);
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).resolves.toMatchObject({
        block: { number: 9, hash: hash("a") },
        logs: [],
    });
    expect(provider.getLogs.mock.calls).toEqual([[{ blockHash: hash("a") }]]);
});

test("restarts the whole block data load on fallback after invalid logs", async () => {
    const provider = createProviderMock();
    const fallbackProvider = createProviderMock();
    const block: EthersBlockLike = {
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    };
    const invalidLog: EthersLogLike = {
        blockNumber: 9,
        blockHash: hash("c"),
        transactionHash: hash("d"),
        transactionIndex: 0,
        index: 0,
        address: address("f"),
        topics: [],
        data: "0x",
    };
    const validLog: EthersLogLike = {
        ...invalidLog,
        blockHash: hash("a"),
    };
    provider._wrapBlock.mockReturnValue(block);
    provider.getLogs.mockResolvedValue([invalidLog]);
    fallbackProvider._wrapBlock.mockReturnValue(block);
    fallbackProvider.getLogs.mockResolvedValue([validLog]);
    const source = await createSource(provider, 7n, fallbackProvider);

    await expect(source.getBlockData(7, 9)).resolves.toMatchObject({
        block: { number: 9, hash: hash("a") },
        logs: [{ blockHash: hash("a") }],
    });

    expect(provider.send.mock.calls).toHaveLength(1);
    expect(provider.getLogs.mock.calls).toHaveLength(1);
    expect(fallbackProvider.send.mock.calls).toHaveLength(1);
    expect(fallbackProvider.getLogs.mock.calls).toHaveLength(1);
});

test("throws when block hash is missing", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 21,
        hash: null,
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 21)).rejects.toThrow(
        "block hash is missing for chain 7 at number 21",
    );
});

test("throws when block number mismatches requested number", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 22,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 21)).rejects.toThrow(
        "block number mismatch for chain 7: expected 21, got 22",
    );
});

test("throws when fallback transaction is not found", async () => {
    const transactionHash = hash("a");
    const provider = createProviderMock();
    const block: EthersBlockLike = {
        number: 55,
        hash: hash("c"),
        parentHash: hash("d"),
        timestamp: 77,
        transactions: [transactionHash],
        get prefetchedTransactions(): EthersTransactionLike[] {
            throw new Error("prefetch unsupported");
        },
    };

    provider._wrapBlock.mockReturnValue(block);
    provider.getTransaction.mockResolvedValue(null);
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider, 1n);

    await expect(source.getBlockData(1, 55)).rejects.toThrow(
        `transaction not found for chain 1 block 55 hash ${transactionHash}`,
    );
});

test("throws on transaction chain id mismatch", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [hash("c")],
        prefetchedTransactions: [{
            chainId: 8n,
            blockNumber: 9,
            blockHash: hash("a"),
            index: 0,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 1n,
            data: "0x",
        }],
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "transaction chain id mismatch for chain 7 block 9",
    );
});

test("allows transaction with null chain id", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [hash("c")],
        prefetchedTransactions: [{
            chainId: null,
            blockNumber: 9,
            blockHash: hash("a"),
            index: 0,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 1n,
            data: "0x",
        }],
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).resolves.toMatchObject({
        block: {
            chainId: 7,
            number: 9,
        },
        transactions: [{
            chainId: 7,
            blockNumber: 9,
            blockHash: hash("a"),
            index: 0,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            data: "0x",
            value: "1",
        }],
        logs: [],
    });
});

test("throws on transaction block number mismatch", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [hash("c")],
        prefetchedTransactions: [{
            chainId: 7n,
            blockNumber: 8,
            blockHash: hash("a"),
            index: 0,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 1n,
            data: "0x",
        }],
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "transaction block number mismatch for chain 7 block 9",
    );
});

test("throws on transaction block hash mismatch", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [hash("c")],
        prefetchedTransactions: [{
            chainId: 7n,
            blockNumber: 9,
            blockHash: hash("f"),
            index: 0,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 1n,
            data: "0x",
        }],
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "transaction block hash mismatch for chain 7 block 9",
    );
});

test("throws on negative transaction index", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [hash("c")],
        prefetchedTransactions: [{
            chainId: 7n,
            blockNumber: 9,
            blockHash: hash("a"),
            index: -1,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 1n,
            data: "0x",
        }],
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "transaction index is invalid for chain 7 block 9",
    );
});

test("throws on non-integer transaction index", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [hash("c")],
        prefetchedTransactions: [{
            chainId: 7n,
            blockNumber: 9,
            blockHash: hash("a"),
            index: 0.5,
            hash: hash("c"),
            from: address("1"),
            to: address("2"),
            value: 1n,
            data: "0x",
        }],
    });
    provider.getLogs.mockResolvedValue([]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "transaction index is invalid for chain 7 block 9",
    );
});

test("throws on log block number mismatch", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });
    provider.getLogs.mockResolvedValue([{
        blockNumber: 10,
        blockHash: hash("a"),
        transactionHash: hash("d"),
        transactionIndex: 0,
        index: 0,
        address: address("f"),
        topics: [],
        data: "0x",
    }]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "log block number mismatch for chain 7 block 9",
    );
});

test("throws on invalid log transaction index", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });
    provider.getLogs.mockResolvedValue([{
        blockNumber: 9,
        blockHash: hash("a"),
        transactionHash: hash("d"),
        transactionIndex: -1,
        index: 0,
        address: address("f"),
        topics: [],
        data: "0x",
    }]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "log transaction index is invalid for chain 7 block 9",
    );
});

test("throws on invalid log index", async () => {
    const provider = createProviderMock();
    provider._wrapBlock.mockReturnValue({
        number: 9,
        hash: hash("a"),
        parentHash: hash("b"),
        timestamp: 1,
        transactions: [],
        prefetchedTransactions: [],
    });
    provider.getLogs.mockResolvedValue([{
        blockNumber: 9,
        blockHash: hash("a"),
        transactionHash: hash("d"),
        transactionIndex: 0,
        index: -1,
        address: address("f"),
        topics: [],
        data: "0x",
    }]);

    const source = await createSource(provider);

    await expect(source.getBlockData(7, 9)).rejects.toThrow(
        "log index is invalid for chain 7 block 9",
    );
});
