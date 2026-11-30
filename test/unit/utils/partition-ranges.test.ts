import { expect, test } from "vitest";

import { planPartitionRanges } from "../../../src/utils/partition-ranges.js";

test("planPartitionRanges creates the first aligned partition", () => {
    expect(planPartitionRanges([], 21_000_500, 21_000_600, 1000)).toEqual([
        { fromBlock: 21_000_000, toBlockExclusive: 21_001_000 },
    ]);
});

test("planPartitionRanges creates only the next partition when crossing a boundary", () => {
    expect(planPartitionRanges(
        [{ fromBlock: 21_000_000, toBlockExclusive: 21_001_000 }],
        21_000_990,
        21_001_010,
        1000,
    )).toEqual([
        { fromBlock: 21_001_000, toBlockExclusive: 21_002_000 },
    ]);
});

test("planPartitionRanges creates nothing when the range is already covered", () => {
    expect(planPartitionRanges(
        [
            { fromBlock: 0, toBlockExclusive: 1000 },
            { fromBlock: 1000, toBlockExclusive: 2000 },
        ],
        500,
        1999,
        1000,
    )).toEqual([]);
});

test("planPartitionRanges creates nothing for an empty range", () => {
    expect(planPartitionRanges([], 10, 9, 1000)).toEqual([]);
});

test("planPartitionRanges leaves a gap after long downtime", () => {
    expect(planPartitionRanges(
        [{ fromBlock: 21_000_000, toBlockExclusive: 21_001_000 }],
        21_500_200,
        21_500_300,
        1000,
    )).toEqual([
        { fromBlock: 21_500_000, toBlockExclusive: 21_501_000 },
    ]);
});

test("planPartitionRanges clips a new partition to the previous one after a size change", () => {
    expect(planPartitionRanges(
        [{ fromBlock: 0, toBlockExclusive: 1000 }],
        1000,
        1100,
        300,
    )).toEqual([
        { fromBlock: 1000, toBlockExclusive: 1200 },
    ]);
});

test("planPartitionRanges clips a new partition to the next existing one", () => {
    expect(planPartitionRanges(
        [
            { fromBlock: 1100, toBlockExclusive: 2000 },
            { fromBlock: 0, toBlockExclusive: 1000 },
        ],
        1000,
        1050,
        300,
    )).toEqual([
        { fromBlock: 1000, toBlockExclusive: 1100 },
    ]);
});

test("planPartitionRanges creates partitions from genesis", () => {
    expect(planPartitionRanges([], 0, 2500, 1000)).toEqual([
        { fromBlock: 0, toBlockExclusive: 1000 },
        { fromBlock: 1000, toBlockExclusive: 2000 },
        { fromBlock: 2000, toBlockExclusive: 3000 },
    ]);
});

test("planPartitionRanges fills only uncovered parts of a range", () => {
    expect(planPartitionRanges(
        [
            { fromBlock: 4000, toBlockExclusive: 5000 },
            { fromBlock: 2000, toBlockExclusive: 3000 },
            { fromBlock: 6000, toBlockExclusive: 7000 },
        ],
        1500,
        6500,
        1000,
    )).toEqual([
        { fromBlock: 1000, toBlockExclusive: 2000 },
        { fromBlock: 3000, toBlockExclusive: 4000 },
        { fromBlock: 5000, toBlockExclusive: 6000 },
    ]);
});

test("planPartitionRanges uses the nearest neighbours regardless of their order", () => {
    expect(planPartitionRanges(
        [
            { fromBlock: 1000, toBlockExclusive: 1100 },
            { fromBlock: 0, toBlockExclusive: 1000 },
            { fromBlock: 1500, toBlockExclusive: 2000 },
            { fromBlock: 1400, toBlockExclusive: 1500 },
        ],
        1200,
        1200,
        1000,
    )).toEqual([
        { fromBlock: 1100, toBlockExclusive: 1400 },
    ]);
});
