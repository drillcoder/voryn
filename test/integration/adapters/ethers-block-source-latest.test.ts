import { afterEach, expect, test, vi } from "vitest";

import { EthersBlockSource } from "../../../src/adapters/ethers-block-source.js";
import { hashFromNumber } from "../helpers/fixtures.js";
import { startLatestBlockRpcServer } from "../helpers/latest-block-rpc-server.js";
import type { LatestBlockRpcServer, LatestBlockRpcServerOptions } from "../helpers/latest-block-rpc-server.js";

const READ_COUNT = 20;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
});

async function createSource(
    serverOptions: readonly LatestBlockRpcServerOptions[],
): Promise<{ servers: LatestBlockRpcServer[]; source: EthersBlockSource }> {
    const servers = await Promise.all(serverOptions.map(async (options) => startLatestBlockRpcServer(options)));
    cleanups.push(...servers.map((server) => async () => server.close()));
    const source = await EthersBlockSource.create({
        networks: [{ chainId: 1, rpcUrls: servers.map(({ url }) => url) }],
        requestTimeoutMs: 30_000,
        operationTimeoutMs: 60_000,
    });
    cleanups.push(async () => source.close());

    return { servers, source };
}

test("reads the highest latest block number when one endpoint lags", async () => {
    const { source } = await createSource([{ blockNumber: 37 }, { blockNumber: 42 }]);
    const numbers: number[] = [];

    for (let index = 0; index < READ_COUNT; index += 1) {
        numbers.push(await source.getLatestBlockNumber(1));
    }

    expect(numbers).toEqual(Array.from({ length: READ_COUNT }, () => 42));
});

test("reads the highest latest block when one endpoint lags", async () => {
    const { source } = await createSource([{ blockNumber: 37 }, { blockNumber: 42 }]);

    for (let index = 0; index < READ_COUNT; index += 1) {
        await expect(source.getLatestBlock(1)).resolves.toEqual({
            chainId: 1,
            number: 42,
            hash: hashFromNumber(42),
            parentHash: hashFromNumber(41),
            timestamp: 42,
        });
    }
});

test.each<LatestBlockRpcServerOptions>([
    { blockNumber: 900, mode: "http-500" },
    { blockNumber: 900, mode: "missing-hash" },
])("ignores an endpoint in $mode mode", async (failing) => {
    const { source } = await createSource([failing, { blockNumber: 42 }]);

    await expect(source.getLatestBlockNumber(1)).resolves.toBe(42);
});

test("does not wait for the request timeout of a hanging endpoint", async () => {
    const { source } = await createSource([{ blockNumber: 900, mode: "hanging" }, { blockNumber: 42 }]);
    const startedAt = performance.now();

    await expect(source.getLatestBlockNumber(1)).resolves.toBe(42);

    expect(performance.now() - startedAt).toBeLessThan(2_000);
});

test("reads the latest block when every endpoint is slower than the polling window", async () => {
    const { source } = await createSource([
        { blockNumber: 42, responseDelayMs: 1_500 },
        { blockNumber: 42, responseDelayMs: 1_500 },
    ]);

    await expect(source.getLatestBlockNumber(1)).resolves.toBe(42);
});

test("stops polling without new requests when the source closes", async () => {
    const { servers, source } = await createSource([
        { blockNumber: 42, mode: "hanging" },
        { blockNumber: 42, mode: "hanging" },
    ]);
    const outcome = expect(source.getLatestBlockNumber(1)).rejects.toMatchObject({ name: "RpcPoolClosedError" });
    await vi.waitFor(() => {
        for (const server of servers) {
            expect(server.requests).toContain("eth_getBlockByNumber");
        }
    });
    const requestsBeforeClose = servers.map(({ requests }) => requests.length);

    await source.close();
    await outcome;
    await new Promise<void>((resolve) => {
        setTimeout(resolve, 100);
    });

    expect(servers.map(({ requests }) => requests.length)).toEqual(requestsBeforeClose);
});
