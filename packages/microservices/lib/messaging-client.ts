import {
	CONNECTION_METADATA,
	type DevtoolsConnectionMetadata,
	type TransportClient,
} from "awilixify/devtools";
import * as ERRORS from "./errors.js";
import type {
	ContextOf,
	MessageConstructor,
	PayloadOf,
	PublishOptionsOf,
	PublishResultOf,
	SubscribeOptionsOf,
} from "./message.js";
import type { MessagingRegistry } from "./messaging-registry.js";
import type { MessageOf, SameTransport } from "./on-message.decorator.js";
import type {
	RabbitQueueOwnershipOptions,
	RabbitSubscribe,
} from "./rabbitmq/subscription.types.js";

export type ConsumableInput<T extends readonly MessageConstructor[]> =
	| T[number]
	| readonly [T[number], ...T[number][]];

export type MessageCallback<P, C> = (payload: P, context: C) => unknown;

export type MessageSubscribe<
	TConsumable extends readonly MessageConstructor[],
> = <const TInput extends ConsumableInput<TConsumable>>(
	input: TInput & SameTransport<TInput>,
	options: Omit<
		Partial<SubscribeOptionsOf<NoInfer<MessageOf<TInput>>>>,
		"pattern"
	> & { pattern?: never } & RabbitQueueOwnershipOptions<NoInfer<TInput>>,
	handler: MessageCallback<
		PayloadOf<MessageOf<TInput>>,
		ContextOf<MessageOf<TInput>>
	>,
) => Promise<void>;

export class MessagingClient<
	TMessages extends Record<string, MessageConstructor>,
	TConnection = unknown,
	TConsumable extends
		readonly MessageConstructor[] = readonly MessageConstructor[],
	TTransport extends string = string,
> implements TransportClient
{
	readonly messages: Readonly<TMessages>;
	private readonly allowed: ReadonlySet<MessageConstructor>;
	private readonly consumable: ReadonlySet<unknown>;

	constructor(
		private readonly messagingRegistry: MessagingRegistry<TConnection>,
		publishableMessages: TMessages,
		consumableMessages: TConsumable,
		private readonly subscribeOptions: Readonly<Record<string, unknown>>,
		private readonly publishOptions: Readonly<Record<string, unknown>> = {},
	) {
		this.messages = Object.freeze({ ...publishableMessages });
		this.allowed = new Set(Object.values(publishableMessages));
		this.consumable = new Set(consumableMessages);
	}

	get [CONNECTION_METADATA](): DevtoolsConnectionMetadata | undefined {
		return this.messagingRegistry.devtoolsMetadata;
	}

	/** Native connection for status/events and unmanaged operations. Do not close it yourself. */
	get connection(): TConnection {
		return this.messagingRegistry.connection;
	}

	publish(
		message: InstanceType<TMessages[keyof TMessages]>,
		options: PublishOptionsOf<TMessages[keyof TMessages]> = {},
	): Promise<PublishResultOf<TMessages[keyof TMessages]>> {
		if (!this.allowed.has(message?.constructor))
			throw new ERRORS.MessageNotPublishableError();

		return this.messagingRegistry.publish(message, {
			...this.publishOptions,
			...(options as Readonly<Record<string, unknown>>),
		});
	}

	/** Register a lifecycle-managed subscription, merging module defaults without waiting for broker readiness. */
	readonly subscribe: MessageSubscribe<TConsumable> &
		RabbitSubscribe<TConsumable, TTransport> = (
		input: unknown,
		options: Readonly<Record<string, unknown>>,
		handler: MessageCallback<never, never>,
	): Promise<void> => {
		const messages: readonly unknown[] | undefined = Array.isArray(input)
			? input
			: typeof input === "function"
				? [input]
				: undefined;

		if (messages) this.validateMessages(messages);

		return this.messagingRegistry.subscribe({
			...(messages
				? { kind: "messages", messages }
				: { kind: "native", native: input }),
			options: { ...this.subscribeOptions, ...options },
			handler: handler as MessageCallback<unknown, unknown>,
		});
	};

	private validateMessages(
		messages: readonly unknown[],
	): asserts messages is readonly MessageConstructor[] {
		if (!messages.length) throw new ERRORS.EmptyMessageListError();

		if (new Set(messages).size !== messages.length)
			throw new ERRORS.DuplicateMessageError();

		for (const message of messages) {
			if (typeof message !== "function" || !("binding" in message))
				throw new ERRORS.InvalidMessageConstructorError();

			const binding = message.binding;
			if (
				!binding ||
				(typeof binding !== "object" && typeof binding !== "function") ||
				!("transport" in binding) ||
				typeof binding.transport !== "string"
			)
				throw new ERRORS.InvalidMessageConstructorError();

			if (binding.transport !== this.messagingRegistry.transport)
				throw new ERRORS.MessageTransportMismatchError(
					binding.transport,
					this.messagingRegistry.transport,
				);
		}

		if (messages.some((message) => !this.consumable.has(message)))
			throw new ERRORS.MessageNotConsumableError();
	}
}
