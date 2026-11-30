import { expect, test } from "vitest";

import { assertNonNegativeSafeInteger, assertPositiveSafeInteger } from "../../../src/utils/options.js";

const INVALID_INTEGERS = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1];

test("assertPositiveSafeInteger accepts positive safe integers", () => {
    expect(() => {
        assertPositiveSafeInteger(1, "Head depthBlocks");
        assertPositiveSafeInteger(Number.MAX_SAFE_INTEGER, "Head depthBlocks");
    }).not.toThrow();
});

test.each([0, ...INVALID_INTEGERS])("assertPositiveSafeInteger rejects %p", (value) => {
    expect(() => {
        assertPositiveSafeInteger(value, "Head depthBlocks");
    }).toThrow("Head depthBlocks must be a positive safe integer");
});

test("assertNonNegativeSafeInteger accepts zero and positive safe integers", () => {
    expect(() => {
        assertNonNegativeSafeInteger(0, "Head delayBetweenTicksMs");
        assertNonNegativeSafeInteger(Number.MAX_SAFE_INTEGER, "Head delayBetweenTicksMs");
    }).not.toThrow();
});

test.each(INVALID_INTEGERS)("assertNonNegativeSafeInteger rejects %p", (value) => {
    expect(() => {
        assertNonNegativeSafeInteger(value, "Head delayBetweenTicksMs");
    }).toThrow("Head delayBetweenTicksMs must be a non-negative safe integer");
});
