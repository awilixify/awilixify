import * as ERRORS from "./errors.js";
import type {
	ContextOf,
	MessageConstructor,
	PayloadOf,
	SubscribeOptionsOf,
} from "./message.js";
import type { RabbitBinding } from "./rabbitmq/message.js";
import type {
	RabbitPatternOptions,
	RabbitQueueOwnershipOptions,
} from "./rabbitmq/subscription.types.js";
import { subscriptionState } from "./subscription.state.js";

export type MessageInput =
	| MessageConstructor
	| readonly [MessageConstructor, ...MessageConstructor[]];

export type MessageOf<T extends MessageInput> =
	T extends readonly MessageConstructor[]
		? T[number]
		: Extract<T, MessageConstructor>;

// One subscription uses one adapter; every remaining message must use the first message's transport.
export type SameTransport<T extends MessageInput> = T extends readonly [
	infer First extends MessageConstructor,
	...infer Rest extends MessageConstructor[],
]
	? Rest[number] extends MessageConstructor<First["binding"]["transport"]>
		? unknown
		: never
	: unknown;

type HandlerDecorator<P, C> = <TThis, TReturn>(
	target: (this: TThis, payload: P, context: C) => TReturn,
	context: ClassMethodDecoratorContext<
		TThis,
		(this: TThis, payload: P, context: C) => TReturn
	>,
) => void;

type OperationMetadataOptions<M extends MessageConstructor> = {
	/** Override the AsyncAPI operation ID for a message in this handler. */
	operationIds?: readonly (readonly [message: M, operationId: string])[];
	/** AsyncAPI tags applied to each operation for this handler. */
	operationTags?: readonly string[];
};

type ExactMessageOptions<TInput extends MessageInput> = Omit<
	Partial<SubscribeOptionsOf<NoInfer<MessageOf<TInput>>>>,
	"pattern"
> & { pattern?: never } & RabbitQueueOwnershipOptions<NoInfer<TInput>> &
	OperationMetadataOptions<NoInfer<MessageOf<TInput>>>;

// *****************************************************************************
// RabbitMQ-only topic patterns
// *****************************************************************************

type IsUnion<T, Whole = T> = T extends Whole
	? [Whole] extends [T]
		? false
		: true
	: never;

// Allow a shared pattern only for topic messages from one exchange
export type PatternTarget<T extends MessageInput> =
	MessageOf<T>["binding"] extends RabbitBinding & {
		exchange: { type: "topic" };
	}
		? true extends IsUnion<MessageOf<T>["binding"]["exchange"]["name"]>
			? never
			: unknown
		: never;

/** Pattern subscriptions include unmatched events without pretending their payloads are typed. */
export type PatternEvent<M extends MessageConstructor> =
	| (M extends MessageConstructor
			? {
					readonly known: true;
					readonly routingKey: M["binding"] extends {
						routingKey: infer K extends string;
					}
						? K
						: string;
					readonly payload: PayloadOf<M>;
				}
			: never)
	| {
			readonly known: false;
			readonly routingKey: string;
			readonly payload: unknown;
	  };

export function onMessage<
	const TInput extends MessageInput,
	const TPattern extends string,
>(
	input: TInput & SameTransport<TInput> & PatternTarget<TInput>,
	options: Omit<
		Partial<SubscribeOptionsOf<NoInfer<MessageOf<TInput>>>>,
		"pattern"
	> &
		RabbitPatternOptions<TInput, TPattern> &
		OperationMetadataOptions<NoInfer<MessageOf<TInput>>>,
): HandlerDecorator<
	PatternEvent<MessageOf<TInput>>,
	ContextOf<MessageOf<TInput>>
>;

// *****************************************************************************
// End of RabbitMQ-only topic patterns
// *****************************************************************************

export function onMessage<const TInput extends MessageInput>(
	input: TInput & SameTransport<TInput>,
	...args: RabbitQueueOwnershipOptions<NoInfer<TInput>> extends {
		queueName: string;
	}
		? [options: ExactMessageOptions<TInput>]
		: [options?: ExactMessageOptions<TInput>]
): HandlerDecorator<PayloadOf<MessageOf<TInput>>, ContextOf<MessageOf<TInput>>>;

export function onMessage(
	input: MessageInput,
	options?: Readonly<Record<string, unknown>> &
		OperationMetadataOptions<MessageConstructor>,
) {
	const messages: readonly MessageConstructor[] = Array.isArray(input)
		? [...input]
		: [input];

	const first = messages[0];

	if (!first) throw new ERRORS.EmptyMessageListError();

	if (typeof first !== "function")
		throw new ERRORS.InvalidMessageConstructorError();

	const {
		operationIds: overrides,
		operationTags: tags,
		...subscribeOptions
	} = options ?? {};

	if (
		tags !== undefined &&
		(!Array.isArray(tags) ||
			tags.some((tag) => typeof tag !== "string" || !tag.trim()))
	) {
		throw new Error(
			"@onMessage operationTags must be an array of non-empty strings",
		);
	}

	const operationTags = tags && [...new Set(tags)];
	const operationIds = new Map(overrides);

	if (operationIds.size !== (overrides?.length ?? 0))
		throw new Error(
			"@onMessage operationIds cannot list the same message twice",
		);

	for (const message of operationIds.keys()) {
		if (!messages.includes(message))
			throw new Error(
				"@onMessage operationIds must reference subscribed messages",
			);
	}

	const state = subscriptionState(first.binding.transport);

	return <TThis, TReturn>(
		_target: (this: TThis, payload: unknown, context: unknown) => TReturn,
		context: ClassMethodDecoratorContext<
			TThis,
			(this: TThis, payload: unknown, context: unknown) => TReturn
		>,
	) => {
		state.update(context, {
			method: (previous) => {
				if (previous) throw new ERRORS.MultipleOnMessageDecoratorsError();

				return {
					// Preserve the validated non-empty tuple type required by client.subscribe().
					input: [first, ...messages.slice(1)],
					options: subscribeOptions,
					operationIds,
					operationTags,
				};
			},
		});
	};
}
