import { randomUUID } from "node:crypto";
import {
	type AmqpConnectionManager,
	type AmqpConnectionManagerOptions,
	type ChannelWrapper,
	type ConnectionUrl,
	connect,
} from "amqp-connection-manager";
import type { Channel, ConsumeMessage, Message } from "amqplib";
import type { DevtoolsConnectionMetadata } from "awilixify/devtools";
import type {
	AdapterDefinition,
	AdapterOptions,
	MessagingAdapter,
	SubscriptionConnection,
	SubscriptionHandler,
	SubscriptionTarget,
} from "../adapter.js";
import * as SHARED_ERRORS from "../errors.js";
import type { MessageConstructor } from "../message.js";
import {
	getRabbitConnectionId,
	getRabbitConnectionVhost,
} from "./connection-id.js";
import * as ERRORS from "./errors.js";
import {
	type RabbitBinding,
	type RabbitExchange,
	type RabbitPublishOptions,
	type RabbitSubscribeOptions,
	resolveRabbitExchangeOptions,
} from "./message.js";
import type { RabbitNativeSubscription } from "./subscription.types.js";
import { RabbitValidator } from "./validator.js";

export const RABBITMQ_TRANSPORT = "rabbitmq" as const;

const RETURN_ID_HEADER = "x-awilixify-publish-id";

export type RabbitMqOptions = {
	urls: ConnectionUrl | ConnectionUrl[];
	connectionOptions?: AmqpConnectionManagerOptions;
	/** Logical broker identity for routing metadata(devtools). Defaults to getRabbitConnectionId. */
	connectionId?: (options: RabbitMqOptions) => string;
	/** Bounds each publication, including exchange setup. Defaults to 10 seconds. */
	publishTimeoutMs?: number;
	/** Error observer. Throwing from it never changes delivery handling. */
	onError?: (error: unknown) => void;
};

type Subscription = {
	wrapper: ChannelWrapper;
	consumerReady: Promise<void>;
	channel?: Channel;
	consumerTag?: string;
};

export function rabbitmq(
	options: RabbitMqOptions,
): AdapterDefinition<
	AmqpConnectionManager,
	typeof RABBITMQ_TRANSPORT,
	"rabbitMq",
	RabbitPublishOptions,
	RabbitSubscribeOptions
> {
	RabbitValidator.validateOptions(options);

	return {
		transport: RABBITMQ_TRANSPORT,
		defaultClientKey: "rabbitMq",
		create(adapterOptions = {}) {
			const connection = connect(options.urls, options.connectionOptions);

			try {
				return new RabbitAdapter(connection, options, adapterOptions);
			} catch (error) {
				void connection
					.close()
					.catch((cleanupError) => report(options, cleanupError));
				throw error;
			}
		},
	};
}

class RabbitAdapter implements MessagingAdapter<AmqpConnectionManager> {
	readonly devtoolsMetadata: DevtoolsConnectionMetadata;
	private readonly publisher: ChannelWrapper;
	private readonly publishSetups = new Map<string, Promise<void>>();
	private readonly subscriptions: Subscription[] = [];
	private readonly pendingReturns = new Map<string, (error: Error) => void>();
	private readonly queues = new Set<string>();
	private readonly activeMessageTasks = new Set<Promise<void>>();
	private stopping = false;
	private closed = false;
	private stopTask?: Promise<void>;

	constructor(
		readonly connection: AmqpConnectionManager,
		private readonly options: RabbitMqOptions,
		private readonly adapterOptions: AdapterOptions,
	) {
		const connectionId = (options.connectionId ?? getRabbitConnectionId)(
			options,
		);
		RabbitValidator.validateConnectionId(connectionId);
		this.devtoolsMetadata = {
			transport: RABBITMQ_TRANSPORT,
			connectionId,
			getConsumerId: this.getConsumerId.bind(this),
		};

		this.publisher = connection.createChannel({
			// Await broker acceptance, not just a client write;
			confirm: true,
			publishTimeout: options.publishTimeoutMs ?? 10_000,
			setup: async (channel: Channel) => {
				channel.on("return", (message: Message) => {
					const id: unknown = message.properties.headers?.[RETURN_ID_HEADER];

					if (typeof id === "string")
						this.pendingReturns.get(id)?.(
							new ERRORS.RabbitUnroutableMessageError(
								message.fields.exchange,
								message.fields.routingKey,
							),
						);
				});
			},
		});

		this.publisher.on("error", (error) => report(options, error));
		connection.on("error", (error) => report(options, error));
		connection.on("connectFailed", ({ err }) => report(options, err));
		connection.on("disconnect", ({ err }) => {
			if (err) report(options, err);
		});
	}

	private getConsumerId(message: MessageConstructor): string {
		const rabbit = message.binding as RabbitBinding;
		// Headers IDs are exchange-level approximations until header filters and
		// per-publication headers are modeled; graph links may overstate delivery.
		const ignoresRoutingKey =
			rabbit.exchange.type === "fanout" || rabbit.exchange.type === "headers";

		return JSON.stringify([
			RABBITMQ_TRANSPORT,
			this.devtoolsMetadata.connectionId,
			rabbit.exchange.name,
			rabbit.exchange.type,
			ignoresRoutingKey ? "" : rabbit.routingKey,
		]);
	}

	get subscriptionConnection(): SubscriptionConnection {
		return {
			id: this.devtoolsMetadata.connectionId,
			vhost: getRabbitConnectionVhost(this.options),
		};
	}

	async ready(): Promise<void> {
		if (this.stopping) throw new SHARED_ERRORS.MessagingNotRunningError();

		await Promise.all([
			this.publisher.waitForConnect(),
			...this.subscriptions.map((subscription) => subscription.consumerReady),
		]);
	}

	async publish(
		binding: RabbitBinding,
		payload: unknown,
		options?: RabbitPublishOptions,
	): Promise<void> {
		const timeout = options?.timeout ?? this.options.publishTimeoutMs ?? 10_000;
		const { binding: rabbit, content } = RabbitValidator.validatePublish(
			binding,
			payload,
			timeout,
			this.adapterOptions.maxMessageSizeBytes,
		);

		const started = Date.now();

		await this.withTimeout(this.ensurePublishTopology(rabbit), timeout);

		const publishOptions = {
			// Unlike amqplib's default, persist messages to survive broker restarts on durable queues.
			persistent: true,
			mandatory: true,
			...options,
			timeout: Math.max(1, timeout - (Date.now() - started)),
			type: rabbit.type,
			contentType: "application/json",
		};

		if (!publishOptions.mandatory) {
			await this.publisher.publish(
				rabbit.exchange.name,
				rabbit.routingKey,
				content,
				publishOptions,
			);

			return;
		}

		// publisher.publish() waits for broker confirmation, but even an unroutable
		// mandatory message can be confirmed. RabbitMQ sends its return before that
		// confirmation. Store a rejection callback under a unique ID carried in the
		// headers; the channel's return listener uses it to reject the matching call.
		// The promise stays pending until that callback runs. Racing it against the
		// confirm promise makes unroutable sends fail and routed sends succeed.
		const id = randomUUID();
		const returned = new Promise<never>((_, reject) => {
			this.pendingReturns.set(id, reject);
		});

		try {
			await Promise.race([
				returned,
				this.publisher.publish(
					rabbit.exchange.name,
					rabbit.routingKey,
					content,
					{
						...publishOptions,
						headers: { ...publishOptions.headers, [RETURN_ID_HEADER]: id },
					},
				),
			]);
		} finally {
			this.pendingReturns.delete(id);
		}
	}

	subscribe(
		target: SubscriptionTarget<RabbitBinding, RabbitNativeSubscription>,
		subscribeOptions: RabbitSubscribeOptions,
		handler: SubscriptionHandler,
	): void {
		const { bindings, exchanges, patterned, options } =
			RabbitValidator.validateSubscription(
				target,
				subscribeOptions,
				this.queues,
			);

		this.queues.add(options.queueName);

		// Consumer channels don't need publisher-confirm overhead.
		const wrapper = this.connection.createChannel({ confirm: false });

		let resolveConsumerReady!: () => void;
		let rejectConsumerReady!: (error: unknown) => void;

		// addSetup() can resolve while disconnected, before a consumer exists.
		// Track readiness separately until RabbitMQ confirms consumer registration.
		const consumerReady = new Promise<void>((resolve, reject) => {
			resolveConsumerReady = resolve;
			rejectConsumerReady = reject;
		});
		// With waitForReady disabled, nobody awaits this promise. Handle its rejection
		// to avoid an unhandled rejection;
		void consumerReady.catch(() => {});
		const onSetupError = (error: unknown) => {
			rejectConsumerReady(error);
			report(this.options, error);
		};
		wrapper.on("error", onSetupError);

		// Cancellation recovery and reconnect setup can overlap:
		// 1. Recovery starts on channel A and awaits queue setup.
		// 2. The connection reconnects and starts newer setup on channel B.
		// 3. Setup on A resumes, but its stale version must not start a consumer
		//    or overwrite B's consumer metadata.
		let setupVersion = 0;
		const subscription: Subscription = { wrapper, consumerReady };
		const queueBindings = patterned
			? exchanges.map((exchange) => ({
					exchange,
					routingKey: options.pattern as string,
				}))
			: bindings;

		this.subscriptions.push(subscription);

		const setup = async (channel: Channel): Promise<void> => {
			if (this.stopping) return;

			const version = ++setupVersion;
			subscription.channel = channel;
			subscription.consumerTag = undefined;

			for (const exchange of exchanges)
				await this.assertExchange(channel, exchange);

			await channel.assertQueue(options.queueName, {
				durable: true,
				...options.queueOptions,
			});

			for (const binding of queueBindings) {
				await channel.bindQueue(
					options.queueName,
					binding.exchange.name,
					binding.routingKey,
					options.bindingArguments,
				);
			}

			// amqplib configures prefetch separately, not through consume options.
			await channel.prefetch(options.prefetch ?? 0);

			if (this.stopping || version !== setupVersion) return;

			const result = await channel.consume(
				options.queueName,
				(message) => {
					// null means the broker cancelled this consumer without disconnecting.
					// Restore its queue, bindings, and consumption unless setup was superseded.
					if (message === null) {
						recover(channel, version);

						return;
					}

					const task = this.processMessage(
						channel,
						message,
						bindings,
						options,
						handler,
					);
					this.activeMessageTasks.add(task);
					void task.then(() => this.activeMessageTasks.delete(task));
				},
				// Ack after handler success; nack on failure instead of auto-acking delivery.
				{ ...options.consumeOptions, noAck: false },
			);

			if (version !== setupVersion) return;

			subscription.consumerTag = result.consumerTag;

			if (this.stopping) {
				await channel.cancel(result.consumerTag);
				return;
			}
			resolveConsumerReady();
		};

		const recover = (channel: Channel, version: number): void => {
			if (this.stopping || version !== setupVersion) return;

			subscription.consumerTag = undefined;
			report(
				this.options,
				new ERRORS.RabbitConsumerCancelledError(options.queueName),
			);
			// Broker cancellation leaves the connection open. Rerun setup directly;
			// its new version also invalidates duplicate or stale cancellation callbacks.
			void setup(channel).catch(onSetupError);
		};

		void wrapper.addSetup(setup).catch(onSetupError);
	}

	private async processMessage(
		channel: Channel,
		message: ConsumeMessage,
		bindings: readonly RabbitBinding[],
		options: RabbitSubscribeOptions,
		handler: SubscriptionHandler,
	): Promise<void> {
		if (this.closed) return;

		if (this.stopping) {
			try {
				// Requeue only this message so another consumer can handle it during shutdown.
				channel.nack(message, false, true);
			} catch (error) {
				report(this.options, error);
			}
			return;
		}

		let manualAck = false;
		let failure: unknown;

		try {
			RabbitValidator.validateMessageSize(
				message.content.length,
				this.adapterOptions.maxMessageSizeBytes,
			);
			const payload: unknown = JSON.parse(message.content.toString("utf8"));
			const hasPattern = options.pattern !== undefined;
			const binding = this.resolveMessageBinding(bindings, message, hasPattern);

			const handlerPayload =
				hasPattern && bindings.length > 0
					? {
							known: binding !== undefined,
							routingKey: message.fields.routingKey,
							payload,
						}
					: payload;

			// Transfer acknowledgement ownership only after decoding and routing succeed,
			// so earlier failures are still rejected even in manual mode.
			manualAck = options.ackMode === "manual";

			await handler({
				payload,
				handlerPayload,
				context: { message, channel },
				binding,
			});

			if (!this.closed && !manualAck) channel.ack(message);

			return;
		} catch (error) {
			failure = error;
		}

		const validationFailed =
			failure instanceof SHARED_ERRORS.MessageValidationError;
		const deliveryError =
			failure instanceof SHARED_ERRORS.MessageValidationError
				? failure.cause
				: failure;
		report(this.options, deliveryError);

		// Validation failures never reach the application handler, so the adapter
		// must reject them even when the handler owns acknowledgement in manual mode.
		if (manualAck && !validationFailed) return;

		const requeue =
			options.requeueOnError === true &&
			!(deliveryError instanceof ERRORS.MessageTooLargeError);

		try {
			if (!this.closed) channel.nack(message, false, requeue);
		} catch (error) {
			report(this.options, error);
		}
	}

	stop(): Promise<void> {
		this.stopping = true;
		this.stopTask ??= this.drainConsumers();
		return this.stopTask;
	}

	private async drainConsumers(): Promise<void> {
		const results = await Promise.allSettled(
			this.subscriptions.map(async ({ channel, consumerTag }) => {
				if (channel && consumerTag) await channel.cancel(consumerTag);
			}),
		);

		while (this.activeMessageTasks.size)
			await Promise.allSettled([...this.activeMessageTasks]);

		for (const result of results)
			if (result.status === "rejected") report(this.options, result.reason);
	}

	async close(): Promise<void> {
		this.stopping = true;
		this.closed = true;

		const results = await Promise.allSettled([
			this.publisher.close(),
			...this.subscriptions.map(({ wrapper }) => wrapper.close()),
		]);

		results.push(...(await Promise.allSettled([this.connection.close()])));
		const errors = results
			.filter((result) => result.status === "rejected")
			.map((result) => result.reason);

		if (errors.length) throw new ERRORS.RabbitCleanupError(errors);
	}

	private resolveMessageBinding(
		bindings: readonly RabbitBinding[],
		message: ConsumeMessage,
		allowUnknown = false,
	): RabbitBinding | undefined {
		const candidates = bindings.filter(
			(binding) =>
				binding.exchange.name === message.fields.exchange &&
				(binding.exchange.type === "fanout" ||
					binding.exchange.type === "headers" ||
					binding.routingKey === message.fields.routingKey),
		);

		if (candidates.length === 1 && candidates[0]) return candidates[0];

		if (!candidates.length && allowUnknown) return undefined;

		throw new SHARED_ERRORS.UnknownSubscriptionBindingError();
	}

	// Replay publisher topology after reconnects and share setup across publications.
	private async ensurePublishTopology(binding: RabbitBinding): Promise<void> {
		const queue =
			binding.queue === undefined
				? undefined
				: RabbitValidator.validateQueue(binding.queue);

		const key = JSON.stringify({
			exchange: binding.exchange,
			queue,
			routingKey: queue ? binding.routingKey : undefined,
		});
		let setup = this.publishSetups.get(key);

		if (!setup) {
			setup = this.publisher.addSetup(async (channel: Channel) => {
				await this.assertExchange(channel, binding.exchange);

				if (!queue) return;

				await channel.assertQueue(queue.name, {
					durable: true,
					...queue.options,
				});
				await channel.bindQueue(
					queue.name,
					binding.exchange.name,
					binding.routingKey,
					queue.bindingArguments,
				);
			});

			this.publishSetups.set(key, setup);
			void setup.catch(() => {
				if (this.publishSetups.get(key) === setup)
					this.publishSetups.delete(key);
			});
		}

		return setup;
	}

	private async assertExchange(
		channel: Channel,
		exchange: RabbitExchange,
	): Promise<void> {
		await channel.assertExchange(
			exchange.name,
			exchange.type,
			resolveRabbitExchangeOptions(exchange.options),
		);
	}

	private async withTimeout<T>(
		promise: Promise<T>,
		timeout: number,
	): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;

		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new ERRORS.RabbitPublishTimeoutError()),
						timeout,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
}

function report(options: RabbitMqOptions, error: unknown): void {
	try {
		if (options.onError) options.onError(error);
		else console.error("[RabbitMQ]", error);
	} catch (observerError) {
		console.error("[RabbitMQ] error observer failed", observerError);
	}
}
