import { isDeepStrictEqual } from "node:util";
import type { SubscriptionTarget } from "../adapter.js";
import * as SHARED_ERRORS from "../errors.js";
import type { MessageBinding } from "../message.js";
import type { RabbitMqOptions } from "./adapter.js";
import { RABBITMQ_TRANSPORT } from "./adapter.js";
import * as ERRORS from "./errors.js";
import type {
	RabbitBinding,
	RabbitExchange,
	RabbitQueue,
	RabbitSubscribeOptions,
} from "./message.js";

import type { RabbitNativeSubscription } from "./subscription.types.js";

// biome-ignore lint/complexity/noStaticOnlyClass: Group stateless RabbitMQ invariants with private validation helpers.
export class RabbitValidator {
	static validateOptions(options: RabbitMqOptions): void {
		if (!options.urls || (Array.isArray(options.urls) && !options.urls.length))
			throw new ERRORS.RabbitUrlsRequiredError();

		if (
			options.connectionId !== undefined &&
			typeof options.connectionId !== "function"
		)
			throw new SHARED_ERRORS.InvalidMicroservicesOptionsError(
				"connectionId",
				"must be a function",
			);

		RabbitValidator.validatePublishTimeout(
			options.publishTimeoutMs,
			"publishTimeoutMs",
		);
	}

	static validateConnectionId(connectionId: unknown): void {
		if (typeof connectionId !== "string" || !connectionId.trim())
			throw new SHARED_ERRORS.InvalidMicroservicesOptionsError(
				"connectionId",
				"must be a non-empty string",
			);
	}

	static validatePublish(
		binding: MessageBinding,
		payload: unknown,
		timeout: number,
		maxMessageSizeBytes?: number,
	): { binding: RabbitBinding; content: Buffer } {
		const rabbit = RabbitValidator.validateBinding(binding);

		RabbitValidator.validatePublishTimeout(timeout);

		let json: string | undefined;

		try {
			json = JSON.stringify(payload);
		} catch (cause) {
			throw new ERRORS.RabbitPayloadSerializationError({ cause });
		}

		if (json === undefined) throw new ERRORS.RabbitPayloadSerializationError();

		const content = Buffer.from(json);

		RabbitValidator.validateMessageSize(content.length, maxMessageSizeBytes);

		return { binding: rabbit, content };
	}

	static validateMessageSize(sizeBytes: number, limit?: number): void {
		if (limit !== undefined && sizeBytes > limit)
			throw new ERRORS.MessageTooLargeError(sizeBytes, limit);
	}

	static validateExchange(exchange: RabbitExchange): void {
		if (
			!exchange ||
			typeof exchange.name !== "string" ||
			!exchange.name ||
			!["direct", "topic", "fanout", "headers"].includes(exchange.type)
		)
			throw new ERRORS.InvalidRabbitBindingError();
	}

	static validateRoutingKey(
		exchangeType: RabbitExchange["type"],
		routingKey: unknown,
	): void {
		if (
			routingKey === undefined &&
			(exchangeType === "headers" || exchangeType === "fanout")
		)
			return;

		if (
			typeof routingKey !== "string" ||
			(exchangeType === "topic" &&
				routingKey.split(".").some((word) => word === "*" || word === "#"))
		)
			throw new ERRORS.InvalidRabbitRoutingKeyError();
	}

	static validateQueue(queue: unknown): RabbitQueue {
		const definition = typeof queue === "string" ? { name: queue } : queue;

		if (
			!definition ||
			typeof definition !== "object" ||
			!("name" in definition) ||
			typeof definition.name !== "string" ||
			!definition.name
		)
			throw new ERRORS.InvalidRabbitQueueError();

		const validated = definition as RabbitQueue;

		for (const value of [validated.options, validated.bindingArguments]) {
			if (
				value !== undefined &&
				(!value || typeof value !== "object" || Array.isArray(value))
			)
				throw new ERRORS.InvalidRabbitQueueError();
		}

		return validated;
	}

	static validateSubscription(
		target: SubscriptionTarget,
		options: RabbitSubscribeOptions,
		queues: ReadonlySet<string>,
	) {
		const { bindings, exchanges, exchangeOnly } =
			RabbitValidator.resolveTarget(target);

		if (
			options?.ackMode !== undefined &&
			options.ackMode !== "onSuccess" &&
			options.ackMode !== "manual"
		)
			throw new ERRORS.InvalidRabbitAckModeError();

		RabbitValidator.assertDistinctBindings(bindings);
		RabbitValidator.validatePattern(
			bindings,
			exchanges,
			options?.pattern,
			exchangeOnly,
		);
		const resolvedOptions = RabbitValidator.resolveSubscriptionQueue(
			bindings,
			options,
		);
		RabbitValidator.validateQueueOptions(resolvedOptions, queues);

		const patterned = resolvedOptions.pattern !== undefined;

		return {
			bindings,
			exchanges: patterned ? exchanges.slice(0, 1) : exchanges,
			patterned,
			options: resolvedOptions,
		};
	}

	private static validatePublishTimeout(
		timeout: number | undefined,
		field: "publishTimeoutMs" | "timeout" = "timeout",
	): void {
		if (timeout === undefined) return;

		if (!Number.isFinite(timeout) || timeout <= 0)
			throw new ERRORS.InvalidRabbitPublishTimeoutError(field);
	}

	private static validateBinding(binding: MessageBinding): RabbitBinding {
		const rabbit = binding as RabbitBinding;

		if (
			!rabbit ||
			rabbit.transport !== RABBITMQ_TRANSPORT ||
			(rabbit.type !== undefined && typeof rabbit.type !== "string") ||
			typeof rabbit.routingKey !== "string"
		)
			throw new ERRORS.InvalidRabbitBindingError();

		RabbitValidator.validateExchange(rabbit.exchange);
		RabbitValidator.validateRoutingKey(rabbit.exchange.type, rabbit.routingKey);

		if (rabbit.queue !== undefined) RabbitValidator.validateQueue(rabbit.queue);

		return rabbit;
	}

	private static validateNativeSubscription(
		native: unknown,
	): RabbitNativeSubscription {
		const subscription = native as Partial<RabbitNativeSubscription> | null;

		if (
			!subscription ||
			typeof subscription !== "object" ||
			subscription.kind !== "exchange"
		)
			throw new ERRORS.InvalidRabbitNativeSubscriptionError();

		const { exchange } = subscription;

		if (exchange?.type !== "topic")
			throw new ERRORS.InvalidRabbitPatternError();

		RabbitValidator.validateExchange(exchange);

		return { kind: "exchange", exchange };
	}

	private static resolveSubscriptionQueue(
		bindings: readonly RabbitBinding[],
		options: RabbitSubscribeOptions,
	): RabbitSubscribeOptions {
		const declared = bindings.flatMap((binding) =>
			binding.queue === undefined
				? []
				: [RabbitValidator.validateQueue(binding.queue)],
		);
		const queue = declared[0];

		if (!queue) return options;

		if (declared.length !== bindings.length)
			throw new ERRORS.RabbitMessageQueueOwnershipError();

		for (const option of [
			"queueName",
			"queueOptions",
			"bindingArguments",
		] as const)
			if (options?.[option] !== undefined)
				throw new ERRORS.RabbitMessageQueueOverrideError(option);

		const defaults = {
			durable: true,
			exclusive: false,
			autoDelete: false,
			arguments: {},
		};

		const expectedOptions = { ...defaults, ...queue.options };
		const expectedArguments = queue.bindingArguments ?? {};

		for (const candidate of declared) {
			if (
				candidate.name !== queue.name ||
				!isDeepStrictEqual(
					{ ...defaults, ...candidate.options },
					expectedOptions,
				) ||
				!isDeepStrictEqual(candidate.bindingArguments ?? {}, expectedArguments)
			)
				throw new ERRORS.RabbitMessageQueueConflictError();
		}

		return {
			...options,
			queueName: queue.name,
			queueOptions: queue.options,
			bindingArguments: queue.bindingArguments,
		};
	}

	private static resolveTarget(target: SubscriptionTarget): {
		bindings: readonly RabbitBinding[];
		exchanges: readonly RabbitExchange[];
		exchangeOnly: boolean;
	} {
		if (
			!target ||
			typeof target !== "object" ||
			("bindings" in target && "native" in target)
		)
			throw new ERRORS.InvalidRabbitBindingError();

		if ("native" in target) {
			const { exchange } = RabbitValidator.validateNativeSubscription(
				target.native,
			);

			return { bindings: [], exchanges: [exchange], exchangeOnly: true };
		}

		if (!Array.isArray(target.bindings))
			throw new ERRORS.InvalidRabbitBindingError();

		if (!target.bindings.length)
			throw new SHARED_ERRORS.EmptyMessageListError();

		const bindings = target.bindings.map((binding) =>
			RabbitValidator.validateBinding(binding),
		);

		return {
			bindings,
			exchanges: bindings.map((binding) => binding.exchange),
			exchangeOnly: false,
		};
	}

	private static validatePattern(
		bindings: readonly RabbitBinding[],
		exchanges: readonly RabbitExchange[],
		pattern: unknown,
		required: boolean,
	): void {
		if (pattern === undefined) {
			if (required) throw new ERRORS.InvalidRabbitPatternError();

			return;
		}

		const expectedExchange = JSON.stringify(exchanges[0]);

		if (
			typeof pattern !== "string" ||
			exchanges.some(
				(exchange) =>
					exchange.type !== "topic" ||
					JSON.stringify(exchange) !== expectedExchange,
			)
		)
			throw new ERRORS.InvalidRabbitPatternError();

		for (const binding of bindings) {
			if (!RabbitValidator.matchesTopic(pattern, binding.routingKey))
				throw new ERRORS.RabbitPatternRoutingKeyMismatchError(
					pattern,
					binding.routingKey,
				);
		}
	}

	private static matchesTopic(pattern: string, routingKey: string): boolean {
		const parts = pattern ? pattern.split(".") : [];
		const words = routingKey ? routingKey.split(".") : [];
		// Each entry tracks whether the pattern so far matches that many key words.
		let previousMatches = [true, ...words.map(() => false)];

		for (const part of parts) {
			const nextMatches = [part === "#" && previousMatches[0] === true];

			for (let wordCount = 1; wordCount <= words.length; wordCount++) {
				if (part === "#") {
					// Consume zero words, or extend this '#' match by one word.
					nextMatches[wordCount] =
						previousMatches[wordCount] === true ||
						nextMatches[wordCount - 1] === true;
				} else {
					const wordMatches = part === "*" || part === words[wordCount - 1];

					nextMatches[wordCount] =
						previousMatches[wordCount - 1] === true && wordMatches;
				}
			}

			previousMatches = nextMatches;
		}

		return previousMatches[words.length] === true;
	}

	private static validateQueueOptions(
		options: RabbitSubscribeOptions,
		queues: ReadonlySet<string>,
	): void {
		if (typeof options?.queueName !== "string" || !options.queueName)
			throw new ERRORS.RabbitQueueNameRequiredError();

		if (queues.has(options.queueName))
			throw new ERRORS.DuplicateRabbitConsumerQueueError(options.queueName);

		if (
			options.prefetch !== undefined &&
			(!Number.isInteger(options.prefetch) ||
				options.prefetch < 0 ||
				options.prefetch > 65_535)
		)
			throw new ERRORS.InvalidRabbitPrefetchError();
	}

	private static assertDistinctBindings(
		bindings: readonly RabbitBinding[],
	): void {
		for (let i = 0; i < bindings.length; i++) {
			const first = bindings[i];

			if (!first) continue;

			for (const second of bindings.slice(i + 1)) {
				const sameRoute =
					first.exchange.name === second.exchange.name &&
					(first.exchange.type === "fanout" ||
						first.exchange.type === "headers" ||
						first.routingKey === second.routingKey);

				if (sameRoute) throw new ERRORS.AmbiguousRabbitBindingsError();
			}
		}
	}
}
