import type { EventReactionMatch, TransactionReactionMatch } from "../../interfaces/reaction.js";

const TOPIC_FIELDS = ["topic0", "topic1", "topic2", "topic3"] as const;

export function buildEventConditionsSql(conditions: readonly EventReactionMatch[], params: unknown[]): string {
    return joinConditions(conditions.map((condition) => {
        const parts: string[] = [];
        if (condition.address !== undefined) {
            parts.push(`address = ANY(${pushParam(params, condition.address)}::text[])`);
        }

        TOPIC_FIELDS.forEach((field, index) => {
            const values = condition[field];
            if (values !== undefined) {
                parts.push(`topics[${String(index + 1)}] = ANY(${pushParam(params, values)}::text[])`);
            }
        });

        return parts;
    }));
}

export function buildTransactionConditionsSql(
    conditions: readonly TransactionReactionMatch[],
    params: unknown[],
): string {
    return joinConditions(conditions.map((condition) => {
        const parts: string[] = [];
        if (condition.from !== undefined) {
            parts.push(`from_address = ANY(${pushParam(params, condition.from)}::text[])`);
        }

        if (condition.to !== undefined) {
            parts.push(buildToSql(condition.to, params));
        }

        if (condition.selectors !== undefined) {
            parts.push(`lower(left(data, 10)) = ANY(${pushParam(params, condition.selectors)}::text[])`);
        }

        return parts;
    }));
}

function buildToSql(values: readonly (string | null)[], params: unknown[]): string {
    const addresses = values.filter((value) => value !== null);
    const parts: string[] = [];
    if (addresses.length > 0) {
        parts.push(`to_address = ANY(${pushParam(params, addresses)}::text[])`);
    }

    if (addresses.length < values.length) {
        parts.push("to_address IS NULL");
    }

    return `(${parts.join(" OR ")})`;
}

function joinConditions(conditions: readonly (readonly string[])[]): string {
    return conditions
        .map((parts) => (parts.length === 0 ? "TRUE" : `(${parts.join(" AND ")})`))
        .join(" OR ");
}

function pushParam(params: unknown[], value: unknown): string {
    params.push(value);
    return `$${String(params.length)}`;
}
