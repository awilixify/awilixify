import type { Options as ManagedOptions } from "amqp-connection-manager";
import type { Channel, ConsumeMessage, Options } from "amqplib";
import { defineMessage, type MessageBinding } from "../message.js";
import { RABBITMQ_TRANSPORT } from "./adapter.js";
import { RabbitValidator } from "./validator.js";

export type RabbitContext = {
	readonly message: ConsumeMessage;
	/** Native channel. Use ack/nack only when ackMode is "manual". */
	readonly channel: Channel;
};

export type RabbitSubscribeOptions = {
	queueName: string;
	/** Defaults to "onSuccess". In "manual" mode, handlers own delivery acknowledgement. */
	ackMode?: "onSuccess" | "manual";
	/** Topic-only subscription filter. Known contracts are still resolved by their concrete keys. */
	pattern?: string;
	queueOptions?: Options.AssertQueue;
	bindingArguments?: Record<string, unknown>;
	consumeOptions?: Omit<Options.Consume, "noAck">;
	prefetch?: number;
	/** Defaults to false. Configure a dead-letter exchange to retain rejected messages. */
	requeueOnError?: boolean;
};

// type is application metadata supplied by the message definition, not a routing discriminator.
// contentType is managed because payloads are always serialized as JSON.
export type RabbitPublishOptions = Omit<
	ManagedOptions.Publish,
	"type" | "contentType"
>;

export type RabbitExchange = {
	name: string;
	type: "direct" | "topic" | "fanout" | "headers";
	options?: Options.AssertExchange;
};

export type RabbitTopicExchange = RabbitExchange & { type: "topic" };

export type RabbitQueue = {
	name: string;
	options?: Options.AssertQueue;
	bindingArguments?: Record<string, unknown>;
};

/** Routing keys are required unless the exchange ignores them. */
export type RabbitMessageDefinition<
	TExchangeType extends RabbitExchange["type"] = RabbitExchange["type"],
> = {
	type?: string;
	/** Optional destination declared and bound by publishers before sending. */
	queue?: string | RabbitQueue;
} & ([TExchangeType] extends ["fanout" | "headers"]
	? { routingKey?: string }
	: { routingKey: string });

export type RabbitBinding = RabbitMessageDefinition &
	MessageBinding<
		RabbitSubscribeOptions,
		RabbitContext,
		RabbitPublishOptions,
		void
	> & {
		readonly exchange: RabbitExchange;
		readonly transport: typeof RABBITMQ_TRANSPORT;
		readonly routingKey: string;
	};

type ConcreteKey<K extends string> = K extends `${infer Head}.${infer Tail}`
	? Head extends "*" | "#"
		? never
		: ConcreteKey<Tail> extends never
			? never
			: K
	: K extends "*" | "#"
		? never
		: K;

// Prevent overriding exchange or transport, and reject '*' or '#' segments in topic message routing keys.
type MessageDefinitionConstraints<
	TExchangeType extends RabbitExchange["type"],
	TDefinition,
> = {
	exchange?: never;
	transport?: never;
} & (TExchangeType extends "topic"
	? TDefinition extends { routingKey: infer K extends string }
		? { routingKey: ConcreteKey<K> }
		: unknown
	: unknown);

export function resolveRabbitExchangeOptions(options?: Options.AssertExchange) {
	return {
		...options,
		autoDelete: options?.autoDelete ?? false,
		durable: options?.durable ?? true,
	};
}

export function defineRabbitExchange<const TExchange extends RabbitExchange>(
	exchange: TExchange,
) {
	RabbitValidator.validateExchange(exchange);
	const options = resolveRabbitExchangeOptions(exchange.options);

	return Object.freeze({
		...exchange,
		options,
		defineMessage<
			const TDefinition extends RabbitMessageDefinition<TExchange["type"]>,
		>(
			definition: TDefinition &
				MessageDefinitionConstraints<TExchange["type"], TDefinition>,
		) {
			RabbitValidator.validateRoutingKey(exchange.type, definition.routingKey);
			if (definition.queue !== undefined)
				RabbitValidator.validateQueue(definition.queue);

			return defineMessage<RabbitBinding>()({
				...(definition as TDefinition),
				exchange: { ...exchange, options },
				routingKey: definition.routingKey ?? "",
				transport: RABBITMQ_TRANSPORT,
			});
		},
	});
}
