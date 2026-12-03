import { expect, test, vi } from "vitest";

import type { ChainCursor, WorkerCursor, WorkerCursorPosition } from "../../../src/interfaces/pipeline.js";
import type { StreamType } from "../../../src/types/pipeline.js";
import { ReactionService } from "../../../src/services/reaction-service.js";
import {
    createNoopBlocksRepository,
    createNoopChainCursorRepository,
    createNoopEventsRepository,
    createNoopTransactionsRepository,
    createNoopWorkerCursorsRepository,
    createPipelineEvent,
    createPipelineTransaction,
    HASH_A,
    transactionManager,
} from "../helpers/pipeline-test-helpers.js";

const END = 2147483647;
const TOPIC = "0xDDF252AD1BE2C89B69C2B068FC378DAA952BA7F163C4A11628F55A4DF523B3EF";
const ADDRESS = "0x90661cE00457cDDFb0d2396E619FeC80cBEF2B2f";
const endOf = (block: number): WorkerCursorPosition => ({
    lastBlockNumber: block, lastTransactionIndex: END, lastLogIndex: END,
});
const at = (block: number, transactionIndex: number, logIndex: number): WorkerCursorPosition => ({
    lastBlockNumber: block, lastTransactionIndex: transactionIndex, lastLogIndex: logIndex,
});

interface FixtureOptions {
    committed?: number;
    start?: WorkerCursorPosition;
    oldest?: number | null;
    batchSize?: number;
    items?: number;
}

const fixture = (streamType: StreamType, options: FixtureOptions = {}) => {
    const chain: ChainCursor = {
        chainId: 7, lastCommittedBlock: options.committed ?? 150, lastEnqueuedBlock: options.committed ?? 150,
        lastCommittedHash: HASH_A, reorgVersion: 0, updatedAt: new Date(),
    };
    let cursor: WorkerCursor = {
        chainId: 7, workerName: "window", streamType, position: options.start ?? at(100, -1, -1),
        reorgVersion: 0, updatedAt: new Date(),
    };
    let itemCount = options.items ?? 0;
    const prepare = vi.fn(async () => "context");
    const match = vi.fn((_context: string | undefined): object => ({}));
    const filter = vi.fn((_item: unknown, _context: string | undefined) => true);
    const handler = vi.fn(async () => undefined);
    const oldest = vi.fn(async (): Promise<number | null> => (options.oldest === undefined ? 50 : options.oldest));
    const advance = vi.fn(async (
        _name: string, _chain: number, _stream: StreamType, position: WorkerCursorPosition,
    ) => {
        cursor = { ...cursor, position };
        return true;
    });
    const blockOf = () => cursor.position.lastBlockNumber + 1;
    const events = vi.fn(async () => Array.from({ length: itemCount }, (_, index) => createPipelineEvent({
        blockNumber: blockOf(), transactionIndex: index, index,
    })));
    const transactions = vi.fn(async () => Array.from({ length: itemCount }, (_, index) => (
        createPipelineTransaction({ blockNumber: blockOf(), index })
    )));
    const debug = vi.fn();
    const info = vi.fn();
    const common = {
        config: {
            chainId: 7, workerName: "window", delayBetweenTicksMs: 1,
            batchSize: options.batchSize ?? 3, confirmations: 0,
        },
        prepare, match, filter, handler, transactionManager,
        logger: { debug, info, warn: vi.fn(), error: vi.fn() },
        chainCursorRepository: { ...createNoopChainCursorRepository(), get: async () => chain },
        blocksRepository: { ...createNoopBlocksRepository(), getOldestBlockNumber: oldest },
        workerCursorsRepository: {
            ...createNoopWorkerCursorsRepository(), get: async () => cursor, advanceIfVersion: advance,
        },
    };
    const service = streamType === "event"
        ? new ReactionService({ ...common, streamType,
            eventsRepository: { ...createNoopEventsRepository(), listAfterPosition: events } })
        : new ReactionService({ ...common, streamType,
            transactionsRepository: { ...createNoopTransactionsRepository(), listAfterPosition: transactions } });
    const list = streamType === "event" ? events : transactions;
    const listedMaxBlocks = () => list.mock.calls.map((call: unknown[]) => call[1]);
    const listedConditions = () => list.mock.calls.map((call: unknown[]) => call[streamType === "event" ? 6 : 5]);

    return {
        service, prepare, match, filter, handler, oldest, advance, list, debug, info,
        listedMaxBlocks, listedConditions,
        position: () => cursor.position,
        setItems: (count: number) => { itemCount = count; },
    };
};

for (const stream of ["event", "transaction"] as const) {
    test(`${stream} limits the window by the allowed boundary near the head`, async () => {
        const f = fixture(stream, { committed: 150 });
        await f.service.execute();
        expect(f.listedMaxBlocks()).toEqual([150]);
        expect(f.position()).toEqual(endOf(150));
        expect(f.advance).toHaveBeenCalledTimes(1);
    });

    test(`${stream} limits a lagging reaction to the internal window`, async () => {
        const f = fixture(stream, { committed: 5000 });
        await f.service.execute();
        await f.service.execute();
        expect(f.listedMaxBlocks()).toEqual([1100, 2100]);
        expect(f.position()).toEqual(endOf(2100));
    });

    test(`${stream} skips prepare when there are no unread blocks`, async () => {
        const f = fixture(stream, { committed: 150, start: endOf(150) });
        await f.service.execute();
        expect(f.prepare).not.toHaveBeenCalled();
        expect(f.match).not.toHaveBeenCalled();
        expect(f.list).not.toHaveBeenCalled();
        expect(f.advance).not.toHaveBeenCalled();
        expect(f.debug).toHaveBeenCalledWith(`${stream}_reaction_tick_no_new_blocks`, {
            chainId: 7, workerName: "window", cursorPosition: endOf(150),
        });
    });

    test.each([
        ["an empty array", [], []],
        ["an empty list", { topic0: [TOPIC], address: [] }, { from: [ADDRESS], to: [] }],
        ["only empty conditions", [{ address: [] }, { topic3: [] }], [{ from: [] }, { selectors: [] }]],
    ] as const)(`${stream} moves to the window end without reading when match returns %s`, async (
        _name, eventValue, transactionValue,
    ) => {
        const f = fixture(stream, { items: 2 });
        f.match.mockReturnValue(stream === "event" ? eventValue : transactionValue);
        await f.service.execute();
        expect(f.list).not.toHaveBeenCalled();
        expect(f.filter).not.toHaveBeenCalled();
        expect(f.handler).not.toHaveBeenCalled();
        expect(f.position()).toEqual(endOf(150));
        expect(f.debug).toHaveBeenCalledWith(`${stream}_reaction_tick_no_items`, {
            chainId: 7, workerName: "window", windowEnd: 150, lastAdvancedPosition: endOf(150),
        });
    });

    test(`${stream} passes normalized satisfiable conditions to the stream read`, async () => {
        const f = fixture(stream);
        f.match.mockReturnValue(stream === "event"
            ? [{ address: [] }, { topic0: [TOPIC], address: [ADDRESS] }]
            : [{ from: [] }, { to: [ADDRESS, null], selectors: ["0xA9059CBB"] }]);
        await f.service.execute();
        expect(f.match).toHaveBeenCalledWith("context");
        expect(f.listedConditions()).toEqual([stream === "event"
            ? [{ topic0: [TOPIC.toLowerCase()], address: [ADDRESS.toLowerCase()] }]
            : [{ to: [ADDRESS.toLowerCase(), null], selectors: ["0xa9059cbb"] }]]);
    });

    test(`${stream} moves a partial batch to the window end with one save`, async () => {
        const f = fixture(stream, { items: 2 });
        f.filter.mockReturnValue(false);
        await f.service.execute();
        expect(f.advance).toHaveBeenCalledTimes(1);
        expect(f.position()).toEqual(endOf(150));
        expect(f.info).not.toHaveBeenCalled();
    });

    test(`${stream} moves after handled items in a partial batch`, async () => {
        const f = fixture(stream, { items: 2 });
        await f.service.execute();
        expect(f.handler).toHaveBeenCalledTimes(2);
        expect(f.advance).toHaveBeenCalledTimes(3);
        expect(f.position()).toEqual(endOf(150));
        expect(f.info).toHaveBeenCalledWith(`${stream}_reaction_tick_scanned`, expect.objectContaining({
            processed: 2, lastAdvancedPosition: endOf(150),
        }));
    });

    test(`${stream} keeps the last skipped item after a full batch`, async () => {
        const f = fixture(stream, { items: 3 });
        f.filter.mockReturnValue(false);
        await f.service.execute();
        expect(f.advance).toHaveBeenCalledTimes(1);
        expect(f.position()).toEqual(stream === "event" ? at(101, 2, 2) : at(101, 2, -1));
    });

    test.each(["filter", "handler"] as const)(`${stream} does not move after a %s error`, async (failing) => {
        const f = fixture(stream, { items: 2 });
        const error = new Error(`${failing} failed`);
        if (failing === "filter") {
            f.filter.mockReturnValueOnce(false).mockImplementationOnce(() => { throw error; });
        } else {
            f.filter.mockReturnValueOnce(false);
            f.handler.mockRejectedValueOnce(error);
        }
        await expect(f.service.execute()).rejects.toBe(error);
        expect(f.position()).toEqual(stream === "event" ? at(101, 0, 0) : at(101, 0, -1));
        expect(f.oldest).toHaveBeenCalledTimes(1);
    });

    test(`${stream} does not move when the version became stale`, async () => {
        const f = fixture(stream, { items: 2 });
        f.advance.mockResolvedValueOnce(false);
        await f.service.execute();
        expect(f.advance).toHaveBeenCalledTimes(1);
        expect(f.position()).toEqual(at(100, -1, -1));
    });

    test(`${stream} stops when the window end save is stale`, async () => {
        const f = fixture(stream);
        f.advance.mockResolvedValueOnce(false);
        await f.service.execute();
        expect(f.advance).toHaveBeenCalledTimes(1);
        expect(f.debug).not.toHaveBeenCalledWith(`${stream}_reaction_tick_no_items`, expect.anything());
    });

    test.each([
        ["no stored blocks", null],
        ["the oldest block above the range start", 102],
    ] as const)(`${stream} keeps the cursor with %s after the read`, async (_name, oldest) => {
        const f = fixture(stream, { items: 2 });
        f.oldest.mockResolvedValueOnce(50).mockResolvedValueOnce(oldest);
        f.filter.mockReturnValue(false);
        await f.service.execute();
        expect(f.position()).toEqual(stream === "event" ? at(101, 1, 1) : at(101, 1, -1));
        expect(f.advance).toHaveBeenCalledTimes(1);
    });

    test(`${stream} moves when the oldest block equals the first unread block`, async () => {
        const f = fixture(stream, { start: endOf(100), oldest: 101 });
        await f.service.execute();
        expect(f.position()).toEqual(endOf(150));
    });

    test(`${stream} does not write an unchanged cursor for an empty range without stored blocks`, async () => {
        const f = fixture(stream, { oldest: null });
        await f.service.execute();
        expect(f.advance).not.toHaveBeenCalled();
    });
}
