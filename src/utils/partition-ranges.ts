import type { PartitionRange } from "../interfaces/pipeline.js";
import type { BlockNumber } from "../types/chain.js";

export function planPartitionRanges(
    existingRanges: readonly PartitionRange[],
    fromBlock: BlockNumber,
    toBlock: BlockNumber,
    partitionSizeBlocks: number,
): PartitionRange[] {
    const occupiedRanges: PartitionRange[] = [...existingRanges];
    const plannedRanges: PartitionRange[] = [];
    let block = fromBlock;

    while (block <= toBlock) {
        const coveringRange = findCoveringRange(occupiedRanges, block);
        if (coveringRange !== undefined) {
            block = coveringRange.toBlockExclusive;
            continue;
        }

        const gridStart = block - (block % partitionSizeBlocks);
        const range: PartitionRange = {
            fromBlock: Math.max(gridStart, findLowerLimit(occupiedRanges, block)),
            toBlockExclusive: Math.min(gridStart + partitionSizeBlocks, findUpperLimit(occupiedRanges, block)),
        };
        plannedRanges.push(range);
        occupiedRanges.push(range);
        block = range.toBlockExclusive;
    }

    return plannedRanges;
}

function findCoveringRange(ranges: readonly PartitionRange[], block: BlockNumber): PartitionRange | undefined {
    return ranges.find((range) => range.fromBlock <= block && block < range.toBlockExclusive);
}

function findLowerLimit(ranges: readonly PartitionRange[], block: BlockNumber): BlockNumber {
    let limit = 0;
    for (const range of ranges) {
        if (range.toBlockExclusive <= block && range.toBlockExclusive > limit) {
            limit = range.toBlockExclusive;
        }
    }

    return limit;
}

function findUpperLimit(ranges: readonly PartitionRange[], block: BlockNumber): BlockNumber {
    let limit = Number.POSITIVE_INFINITY;
    for (const range of ranges) {
        if (range.fromBlock > block && range.fromBlock < limit) {
            limit = range.fromBlock;
        }
    }

    return limit;
}
