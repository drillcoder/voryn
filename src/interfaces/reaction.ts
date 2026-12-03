import type { DbExecutor } from "./db.js";
import type { PipelineEvent, PipelineTransaction } from "./pipeline.js";

export interface EventReactionMatch {
    readonly address?: readonly string[];
    readonly topic0?: readonly string[];
    readonly topic1?: readonly string[];
    readonly topic2?: readonly string[];
    readonly topic3?: readonly string[];
}

export interface TransactionReactionMatch {
    readonly from?: readonly string[];
    readonly to?: readonly (string | null)[];
    readonly selectors?: readonly string[];
}

type ReactionFilter<TItem, TContext> = (item: TItem, context: TContext | undefined) => boolean;
type ReactionHandler<TItem, TContext> = (
    item: TItem,
    db: DbExecutor,
    workerName: string,
    context: TContext | undefined
) => Promise<void>;

type ReactionMatcher<TMatch, TContext> = (context: TContext | undefined) => TMatch | readonly TMatch[];

export type EventReactionPrepare<TContext = undefined> = () => Promise<TContext>;
export type EventReactionMatcher<TContext = undefined> = ReactionMatcher<EventReactionMatch, TContext>;
export type EventReactionFilter<TContext = undefined> = ReactionFilter<PipelineEvent, TContext>;
export type EventReactionHandler<TContext = undefined> = ReactionHandler<PipelineEvent, TContext>;

export type TransactionReactionPrepare<TContext = undefined> = () => Promise<TContext>;
export type TransactionReactionMatcher<TContext = undefined> = ReactionMatcher<TransactionReactionMatch, TContext>;
export type TransactionReactionFilter<TContext = undefined> = ReactionFilter<PipelineTransaction, TContext>;
export type TransactionReactionHandler<TContext = undefined> = ReactionHandler<PipelineTransaction, TContext>;

export interface ReactionCallbacks<TItem, TMatch, TContext = undefined> {
    prepare?: () => Promise<TContext>;
    match?: ReactionMatcher<TMatch, NoInfer<TContext>>;
    filter?: ReactionFilter<TItem, NoInfer<TContext>>;
    handler: ReactionHandler<TItem, NoInfer<TContext>>;
}
