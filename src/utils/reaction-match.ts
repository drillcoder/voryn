import { isHexString } from "ethers";
import type { EventReactionMatch, TransactionReactionMatch } from "../interfaces/reaction.js";

const ADDRESS_BYTES = 20;
const TOPIC_BYTES = 32;
const SELECTOR_BYTES = 4;

const EVENT_FIELDS = new Set(["address", "topic0", "topic1", "topic2", "topic3"]);
const TRANSACTION_FIELDS = new Set(["from", "to", "selectors"]);

export function normalizeEventMatch(value: unknown): EventReactionMatch[] {
    return toConditions(value, EVENT_FIELDS).flatMap((condition) => {
        const normalized: EventReactionMatch = {
            address: readHexList(condition, "address", ADDRESS_BYTES),
            topic0: readHexList(condition, "topic0", TOPIC_BYTES),
            topic1: readHexList(condition, "topic1", TOPIC_BYTES),
            topic2: readHexList(condition, "topic2", TOPIC_BYTES),
            topic3: readHexList(condition, "topic3", TOPIC_BYTES),
        };

        return keepSatisfiable(normalized);
    });
}

export function normalizeTransactionMatch(value: unknown): TransactionReactionMatch[] {
    return toConditions(value, TRANSACTION_FIELDS).flatMap((condition) => {
        const normalized: TransactionReactionMatch = {
            from: readHexList(condition, "from", ADDRESS_BYTES),
            to: readNullableAddressList(condition, "to"),
            selectors: readHexList(condition, "selectors", SELECTOR_BYTES),
        };

        return keepSatisfiable(normalized);
    });
}

function toConditions(value: unknown, fields: ReadonlySet<string>): Record<string, unknown>[] {
    const conditions = isList(value) ? value : [value];

    return conditions.map((condition) => {
        if (!isPlainObject(condition)) {
            throw new Error("Reaction match must return a condition object or an array of condition objects");
        }
        for (const field of Object.keys(condition)) {
            if (!fields.has(field)) {
                throw new Error(`Reaction match has unknown field "${field}"`);
            }
        }

        return condition;
    });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null) {
        return false;
    }
    const prototype: unknown = Object.getPrototypeOf(value);

    return prototype === Object.prototype || prototype === null;
}

function readList(condition: Record<string, unknown>, field: string): unknown[] | undefined {
    const values = condition[field];
    if (values === undefined) {
        return undefined;
    }
    if (!isList(values)) {
        throw new Error(`Reaction match field "${field}" must be an array`);
    }

    return values;
}

function isList(value: unknown): value is unknown[] {
    return Array.isArray(value);
}

function readHexList(condition: Record<string, unknown>, field: string, bytes: number): string[] | undefined {
    return readList(condition, field)?.map((value) => normalizeHex(value, field, bytes));
}

function readNullableAddressList(condition: Record<string, unknown>, field: string): (string | null)[] | undefined {
    return readList(condition, field)?.map((value) => (
        value === null ? null : normalizeHex(value, field, ADDRESS_BYTES)
    ));
}

function normalizeHex(value: unknown, field: string, bytes: number): string {
    if (!isHexString(value, bytes)) {
        throw new Error(`Reaction match field "${field}" must contain 0x-prefixed ${String(bytes)}-byte hex values`);
    }

    return value.toLowerCase();
}

function keepSatisfiable<TCondition extends object>(condition: TCondition): TCondition[] {
    const lists: unknown[] = Object.values(condition);

    return lists.some((list) => Array.isArray(list) && list.length === 0) ? [] : [condition];
}
