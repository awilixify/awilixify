import type {
	ContextOf,
	MessageConstructor,
	SubscribeOptionsOf,
} from "../message.js";
import type { ConsumableInput, MessageCallback } from "../messaging-client.js";
import type {
	MessageInput,
	MessageOf,
	PatternEvent,
	PatternTarget,
	SameTransport,
} from "../on-message.decorator.js";
import type {
	RabbitBinding,
	RabbitContext,
	RabbitQueue,
	RabbitSubscribeOptions,
	RabbitTopicExchange,
} from "./message.js";

type SplitWords<
	S extends string,
	Words extends string[] = [],
> = S extends `${infer Head}.${infer Tail}`
	? SplitWords<Tail, [...Words, Head]>
	: [...Words, S];

type TopicWords<S extends string> = S extends "" ? [] : SplitWords<S>;

type IsDynamicNumber<S extends string> = S extends `${infer N extends number}`
	? number extends N
		? true
		: false
	: S extends `${infer N extends bigint}`
		? bigint extends N
			? true
			: false
		: false;

// Only match fully known strings at compile time. For example, `order.${string}`
// could be "order.*", so rejecting it here could reject a valid subscription.
// Dynamic strings and templates are checked at runtime instead.
type IsLiteral<S extends string> = string extends S
	? false
	: S extends ""
		? true
		: S extends `${infer Head}${infer Tail}`
			? IsDynamicNumber<Head> extends true
				? false
				: IsLiteral<Tail>
			: false;

type MatchHashWildcard<
	RemainingPattern extends string[],
	Key extends string[],
> =
	MatchWords<RemainingPattern, Key> extends true
		? true
		: Key extends [string, ...infer Rest extends string[]]
			? MatchHashWildcard<RemainingPattern, Rest>
			: false;

// Example: "order.*.created" matches "order.eu.created" by consuming one word per step:
// ["order", "*", "created"] vs ["order", "eu", "created"]
//          ["*", "created"] vs          ["eu", "created"]
//               ["created"] vs                ["created"]
//                        [] vs                         [] → true
type MatchWords<
	Pattern extends string[],
	Key extends string[],
> = Pattern extends [infer Head extends string, ...infer Tail extends string[]]
	? Head extends "#"
		? MatchHashWildcard<Tail, Key>
		: Key extends [infer Word extends string, ...infer Rest extends string[]]
			? Head extends "*" | Word
				? MatchWords<Tail, Rest>
				: false
			: false
	: Key extends []
		? true
		: false;

type MatchesTopic<Pattern extends string, Key extends string> =
	| IsLiteral<Pattern>
	| IsLiteral<Key> extends true
	? Pattern extends unknown
		? Key extends unknown
			? MatchWords<TopicWords<Pattern>, TopicWords<Key>>
			: never
		: never
	: true;

// Check each contract before combining results, so a dynamic key cannot erase a literal key.
type MatchesMessage<
	M extends MessageConstructor,
	Pattern extends string,
> = M extends MessageConstructor
	? M["binding"] extends { routingKey: infer K extends string }
		? MatchesTopic<Pattern, K>
		: false
	: never;

type MatchesInput<
	TInput extends MessageInput,
	Pattern extends string,
> = TInput extends readonly MessageConstructor[]
	? {
			[I in keyof TInput]: MatchesMessage<
				Extract<TInput[I], MessageConstructor>,
				Pattern
			>;
		}[number]
	: TInput extends MessageConstructor
		? MatchesMessage<TInput, Pattern>
		: never;

type HasDeclaredQueue<M> = M extends {
	binding: RabbitBinding & { queue: string | RabbitQueue };
}
	? true
	: false;

// Check tuple entries separately so a queue-less contract cannot hide a queued one.
type QueueOwnership<TInput extends MessageInput> =
	TInput extends readonly MessageConstructor[]
		? { [I in keyof TInput]: HasDeclaredQueue<TInput[I]> }[number]
		: HasDeclaredQueue<TInput>;

export type RabbitQueueOwnershipOptions<TInput extends MessageInput> =
	MessageOf<TInput> extends MessageConstructor<"rabbitmq">
		? QueueOwnership<TInput> extends true
			? { queueName?: never; queueOptions?: never; bindingArguments?: never }
			: QueueOwnership<TInput> extends false
				? { queueName: string }
				: never
		: unknown;

/** Reject only statically known mismatches; dynamic strings are checked by RabbitValidator. */
export type RabbitPatternOptions<
	TInput extends MessageInput,
	TPattern extends string,
> = { pattern: TPattern } & RabbitQueueOwnershipOptions<NoInfer<TInput>> &
	(MatchesInput<NoInfer<TInput>, NoInfer<TPattern>> extends true
		? unknown
		: never);

export type RabbitNativeSubscription = {
	kind: "exchange";
	exchange: RabbitTopicExchange;
};

export interface RabbitSubscribe<
	TConsumable extends readonly MessageConstructor[],
	TTransport extends string,
> {
	<
		const TInput extends ConsumableInput<TConsumable>,
		const TPattern extends string,
	>(
		input: TInput & SameTransport<TInput> & PatternTarget<TInput>,
		options: Omit<
			Partial<SubscribeOptionsOf<NoInfer<MessageOf<TInput>>>>,
			"pattern"
		> &
			RabbitPatternOptions<TInput, TPattern>,
		handler: MessageCallback<
			PatternEvent<MessageOf<TInput>>,
			ContextOf<MessageOf<TInput>>
		>,
	): Promise<void>;

	(
		native: "rabbitmq" extends TTransport ? RabbitNativeSubscription : never,
		options: Omit<Partial<RabbitSubscribeOptions>, "pattern"> & {
			pattern: string;
			queueName: string;
		},
		handler: MessageCallback<unknown, RabbitContext>,
	): Promise<void>;
}
