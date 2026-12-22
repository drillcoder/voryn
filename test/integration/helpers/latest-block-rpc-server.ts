import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";

import { hashFromNumber } from "./fixtures.js";

export interface LatestBlockRpcServerOptions {
    blockNumber: number;
    mode?: "healthy" | "http-500" | "hanging" | "missing-hash";
    responseDelayMs?: number;
}

export interface LatestBlockRpcServer {
    close(): Promise<void>;
    requests: string[];
    url: string;
}

interface RpcRequest {
    id: number;
    method: string;
}

export async function startLatestBlockRpcServer(
    options: LatestBlockRpcServerOptions,
): Promise<LatestBlockRpcServer> {
    const requests: string[] = [];
    const server = createServer((request, response) => {
        void handleRequest(request, response, options, requests);
    });

    await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
        throw new Error("Expected local RPC server address");
    }

    return {
        requests,
        url: `http://127.0.0.1:${String(address.port)}`,
        close: async () => {
            await new Promise<void>((resolve, reject) => {
                server.close((error) => {
                    if (error === undefined) {
                        resolve();
                    } else {
                        reject(error);
                    }
                });
                server.closeAllConnections();
            });
        },
    };
}

async function handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    options: LatestBlockRpcServerOptions,
    requests: string[],
): Promise<void> {
    const { blockNumber, mode = "healthy", responseDelayMs = 0 } = options;
    request.setEncoding("utf8");
    let body = "";
    const chunks: AsyncIterable<unknown> = request;
    for await (const chunk of chunks) {
        body += String(chunk);
    }
    const { id, method } = JSON.parse(body) as RpcRequest;
    requests.push(method);

    if (method === "eth_chainId") {
        writeResult(response, id, "0x1");
        return;
    }

    if (mode === "hanging") {
        return;
    }

    if (mode === "http-500") {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "unavailable" }));
        return;
    }

    if (responseDelayMs > 0) {
        await new Promise<void>((resolve) => {
            setTimeout(resolve, responseDelayMs);
        });
    }

    if (response.destroyed) {
        return;
    }

    writeResult(response, id, {
        number: `0x${blockNumber.toString(16)}`,
        hash: mode === "missing-hash" ? null : hashFromNumber(blockNumber),
        parentHash: hashFromNumber(blockNumber - 1),
        timestamp: `0x${blockNumber.toString(16)}`,
        nonce: "0x0000000000000000",
        difficulty: "0x0",
        gasLimit: "0x1c9c380",
        gasUsed: "0x0",
        miner: `0x${"0".repeat(40)}`,
        extraData: "0x",
        transactions: [],
    });
}

function writeResult(response: ServerResponse, id: number, result: unknown): void {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
