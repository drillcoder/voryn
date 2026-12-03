import { expect, test, vi } from "vitest";

import type { EventReactionHandler } from "../../../src/interfaces/reaction.js";
import type { ReactionServiceConfig } from "../../../src/services/reaction-service.js";
import { EventReactionWorker } from "../../../src/workers/event-reaction-worker.js";
import {
    ADDRESS,
    createNoopBlocksRepository,
    createNoopChainCursorRepository,
    createNoopEventsRepository,
    createNoopWorkerCursorsRepository,
    DATA,
    HASH_A,
    HASH_B,
    invokeStartLogMeta,
    invokeTick,
    leaderLock,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

test.each([true, false])("event worker wires execution (filter=%s)", async (withFilter) => {
    const handled: Array<[number, number, number]> = [];
    const filtered: number[] = [];
    let accept = true;
    const config: ReactionServiceConfig = {
        chainId: 12,
        workerName: "event-reaction",
        delayBetweenTicksMs: 1000,
        batchSize: 10,
        confirmations: 0,
    };
    const handler: EventReactionHandler = async (event) => {
        handled.push([event.blockNumber, event.transactionIndex, event.index]);

        return;
    };

    const worker = await EventReactionWorker.create({
        logLevel: "error",
        ...config,
        ...(withFilter ? { filter: (item: Parameters<EventReactionHandler>[0]) => {
            filtered.push(item.index); return accept;
        } } : {}),
        handler,
        overrides: {
            blocksRepository: createNoopBlocksRepository(),
            chainCursorRepository: {
                ...createNoopChainCursorRepository(),
                get: async () => ({
                    chainId: 12,
                    lastEnqueuedBlock: 1,
                    lastCommittedBlock: 1,
                    lastCommittedHash: HASH_A,
                    reorgVersion: 0,
                    updatedAt: new Date(),
                }),
            },
            eventsRepository: {
                ...createNoopEventsRepository(),
                listAfterPosition: async () => [
                    {
                        chainId: 12,
                        blockNumber: 1,
                        blockHash: HASH_A,
                        transactionIndex: 0,
                        transactionHash: HASH_B,
                        index: 0,
                        address: ADDRESS,
                        topics: [HASH_A],
                        data: DATA,
                    },
                ],
            },
            workerCursorsRepository: {
                ...createNoopWorkerCursorsRepository(),
                get: async () => ({
                    workerName: "event-reaction",
                    chainId: 12,
                    streamType: "event",
                    position: { lastBlockNumber: 0, lastTransactionIndex: 0, lastLogIndex: 0 },
                    reorgVersion: 0,
                    updatedAt: new Date(),
                }),
            },
            leaderLock,
            transactionManager,
        },
    });

    await invokeTick(worker);

    accept = false;
    await invokeTick(worker);
    expect(filtered).toEqual(withFilter ? [0, 0] : []);
    expect(handled).toEqual(withFilter ? [[1, 0, 0]] : [[1, 0, 0], [1, 0, 0]]);
    expect(invokeStartLogMeta(worker)).toEqual({
        chainId: 12,
        workerName: "event-reaction",
        batchSize: 10,
        confirmations: 0,
    });
});

test("event worker passes prepare and match to the service", async () => {
    const listAfterPosition = vi.fn(async () => []);
    const match = vi.fn((_context: string | undefined) => []);
    const worker = await EventReactionWorker.create({
        logLevel: "error",
        chainId: 12,
        workerName: "event-reaction",
        delayBetweenTicksMs: 1000,
        batchSize: 10,
        confirmations: 0,
        prepare: async () => "context",
        match,
        handler: async () => undefined,
        overrides: {
            blocksRepository: createNoopBlocksRepository(),
            chainCursorRepository: {
                ...createNoopChainCursorRepository(),
                get: async () => ({
                    chainId: 12,
                    lastEnqueuedBlock: 1,
                    lastCommittedBlock: 1,
                    lastCommittedHash: HASH_A,
                    reorgVersion: 0,
                    updatedAt: new Date(),
                }),
            },
            eventsRepository: { ...createNoopEventsRepository(), listAfterPosition },
            workerCursorsRepository: {
                ...createNoopWorkerCursorsRepository(),
                get: async () => ({
                    workerName: "event-reaction",
                    chainId: 12,
                    streamType: "event",
                    position: { lastBlockNumber: 0, lastTransactionIndex: -1, lastLogIndex: -1 },
                    reorgVersion: 0,
                    updatedAt: new Date(),
                }),
            },
            leaderLock,
            transactionManager,
        },
    });

    await invokeTick(worker);

    expect(match).toHaveBeenCalledWith("context");
    expect(listAfterPosition).not.toHaveBeenCalled();
});
