import { expect, test } from "vitest";

import { normalizeEventMatch, normalizeTransactionMatch } from "../../../src/utils/reaction-match.js";

const ADDRESS = "0x90661cE00457cDDFb0d2396E619FeC80cBEF2B2f";
const TOPIC = "0xDDF252AD1BE2C89B69C2B068FC378DAA952BA7F163C4A11628F55A4DF523B3EF";
const SELECTOR = "0xA9059CBB";

test("normalizeEventMatch lowercases one condition and keeps absent fields unrestricted", () => {
    expect(normalizeEventMatch({ address: [ADDRESS], topic0: [TOPIC], topic3: [TOPIC] })).toEqual([{
        address: [ADDRESS.toLowerCase()],
        topic0: [TOPIC.toLowerCase()],
        topic3: [TOPIC.toLowerCase()],
    }]);
    expect(normalizeEventMatch({})).toEqual([{}]);
    expect(normalizeEventMatch({ topic1: undefined })).toEqual([{}]);
    expect(normalizeEventMatch(Object.create(null))).toEqual([{}]);
});

test("normalizeEventMatch drops conditions with an empty list", () => {
    expect(normalizeEventMatch([])).toEqual([]);
    expect(normalizeEventMatch({ topic0: [TOPIC], address: [] })).toEqual([]);
    expect(normalizeEventMatch([{ address: [] }, { topic2: [TOPIC] }])).toEqual([{ topic2: [TOPIC.toLowerCase()] }]);
});

test("normalizeTransactionMatch lowercases values and keeps null recipients", () => {
    expect(normalizeTransactionMatch([
        { from: [ADDRESS] },
        { to: [ADDRESS, null], selectors: [SELECTOR] },
        { to: [null] },
    ])).toEqual([
        { from: [ADDRESS.toLowerCase()] },
        { to: [ADDRESS.toLowerCase(), null], selectors: [SELECTOR.toLowerCase()] },
        { to: [null] },
    ]);
    expect(normalizeTransactionMatch([{ selectors: [] }, { to: [] }])).toEqual([]);
});

test.each([
    ["a promise", Promise.resolve({}), "Reaction match must return a condition object"],
    ["null", null, "Reaction match must return a condition object"],
    ["a string", "0x01", "Reaction match must return a condition object"],
    ["a nested array", [[{}]], "Reaction match must return a condition object"],
    ["a class instance", new Map(), "Reaction match must return a condition object"],
    ["an unknown field", { topics: [TOPIC] }, "Reaction match has unknown field \"topics\""],
    ["a transaction field", { from: [ADDRESS] }, "Reaction match has unknown field \"from\""],
    ["a non-array field", { address: ADDRESS }, "Reaction match field \"address\" must be an array"],
    ["a short address", { address: ["0x1234"] }, "Reaction match field \"address\" must contain 0x-prefixed 20-byte"],
    ["a short topic", { topic1: [ADDRESS] }, "Reaction match field \"topic1\" must contain 0x-prefixed 32-byte"],
    ["a null topic", { topic0: [null] }, "Reaction match field \"topic0\" must contain 0x-prefixed 32-byte"],
    ["a non-hex topic", { topic0: ["0xzz"] }, "Reaction match field \"topic0\" must contain 0x-prefixed 32-byte"],
])("normalizeEventMatch rejects %s", (_name, value, message) => {
    expect(() => normalizeEventMatch(value)).toThrow(message);
});

test.each([
    ["a promise", Promise.resolve([]), "Reaction match must return a condition object"],
    ["an event field", { topic0: [TOPIC] }, "Reaction match has unknown field \"topic0\""],
    ["a null sender", { from: [null] }, "Reaction match field \"from\" must contain 0x-prefixed 20-byte"],
    ["a short recipient", { to: ["0x12"] }, "Reaction match field \"to\" must contain 0x-prefixed 20-byte"],
    ["a non-array recipient", { to: null }, "Reaction match field \"to\" must be an array"],
    [
        "a long selector",
        { selectors: ["0xa9059cbb00"] },
        "Reaction match field \"selectors\" must contain 0x-prefixed 4-byte",
    ],
])("normalizeTransactionMatch rejects %s", (_name, value, message) => {
    expect(() => normalizeTransactionMatch(value)).toThrow(message);
});
