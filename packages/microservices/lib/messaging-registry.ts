import type { AfterInit, BeforeShutdown, OnShutdown } from "awilixify";
import type { DevtoolsConnectionMetadata } from "awilixify/devtools";
import type {
	MessageHandler,
	MessagingAdapter,
	SubscriptionConnection,
	SubscriptionHandler,
} from "./adapter.js";
import * as ERRORS from "./errors.js";
import type { MessageConstructor } from "./message.js";
import type { MicroservicesOptions } from "./microservices.module.js";

export type SubscriptionInput =
	| { kind: "messages"; messages: readonly MessageConstructor[] }
	| { kind: "native"; native: unknown };

type Subscription = SubscriptionInput & {
	options: unknown;
	handler: MessageHandler;
};

export class MessagingRegistry<TConnection = unknown>
	implements AfterInit, BeforeShutdown, OnShutdown
{
	readonly devtoolsMetadata: DevtoolsConnectionMetadata | undefined;
	private readonly adapter: MessagingAdapter<TConnection>;
	private readonly pending = new Set<Promise<unknown>>();
	private state: "running" | "draining" | "stopped" | "closed" = "running";
	private shutdownTask?: Promise<void>;
	private closeTask?: Promise<void>;

	constructor(
		private readonly microservicesOptions: MicroservicesOptions<TConnection>,
	) {
		this.adapter = microservicesOptions.adapter.create({
			maxMessageSizeBytes: microservicesOptions.maxMessageSizeBytes,
		});
		this.devtoolsMetadata = this.adapter.devtoolsMetadata;
	}

	async afterInit(): Promise<void> {
		if (!this.microservicesOptions.waitForReady) return;

		let timer: ReturnType<typeof setTimeout> | undefined;

		try {
			if (!this.adapter.ready)
				throw new ERRORS.AdapterReadinessUnsupportedError();

			await Promise.race([
				this.adapter.ready(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new ERRORS.MessagingStartupTimeoutError()),
						this.microservicesOptions.startupTimeout,
					);
				}),
			]);
		} catch (error) {
			await this.onShutdown();

			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	get transport(): string {
		return this.microservicesOptions.adapter.transport;
	}

	get connection(): TConnection {
		return this.adapter.connection;
	}

	get subscriptionConnection(): SubscriptionConnection {
		return this.adapter.subscriptionConnection;
	}

	async subscribe(subscription: Subscription): Promise<void> {
		if (this.state !== "running") throw new ERRORS.MessagingNotRunningError();

		const { options, handler } = subscription;

		try {
			const target =
				subscription.kind === "messages"
					? {
							bindings: subscription.messages.map((message) => message.binding),
						}
					: { native: subscription.native };
			// A subscription can handle multiple messages; map the matched binding back to
			// its exact message class so validation uses the correct contract.
			const contracts =
				subscription.kind === "messages"
					? new Map(
							subscription.messages.map((message) => [
								message.binding,
								message,
							]),
						)
					: undefined;

			const deliver: SubscriptionHandler = async ({
				payload,
				handlerPayload,
				context,
				binding,
			}) => {
				if (contracts && binding) {
					const contract = contracts.get(binding);

					if (!contract) throw new ERRORS.UnknownSubscriptionBindingError();

					try {
						await this.microservicesOptions.validate?.(contract, payload);
					} catch (error) {
						throw new ERRORS.MessageValidationError(error);
					}
				}

				await handler(handlerPayload, context);
			};

			this.adapter.subscribe(target, options, deliver);
		} catch (error) {
			await this.beforeShutdown().catch(() => {});
			await this.onShutdown().catch(() => {});

			throw error;
		}
	}

	publish(
		message: InstanceType<MessageConstructor>,
		options: unknown,
	): Promise<unknown> {
		if (this.state !== "running" && this.state !== "draining")
			throw new ERRORS.MessagingNotRunningError();

		const publication = this.adapter.publish(
			message.binding,
			message.payload,
			options,
		);
		this.pending.add(publication);

		publication.then(
			() => this.pending.delete(publication),
			() => this.pending.delete(publication),
		);

		return publication;
	}

	beforeShutdown(): Promise<void> {
		if (this.shutdownTask) return this.shutdownTask;

		if (this.state === "stopped" || this.state === "closed")
			return Promise.resolve();

		this.state = "draining";
		this.shutdownTask = this.shutdown();

		return this.shutdownTask;
	}

	private async shutdown(): Promise<void> {
		if (this.microservicesOptions.gracefulShutdown === false) {
			await this.onShutdown();

			return;
		}

		let timer: ReturnType<typeof setTimeout> | undefined;

		try {
			await Promise.race([
				this.drain(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new ERRORS.MessagingGracefulShutdownTimeoutError()),
						this.microservicesOptions.gracefulTimeout,
					);
				}),
			]);
		} catch (error) {
			await this.onShutdown();

			throw error;
		} finally {
			clearTimeout(timer);

			if (this.state === "draining") this.state = "stopped";
		}
	}

	private async drain(): Promise<void> {
		try {
			await this.adapter.stop();
		} finally {
			while (this.pending.size) await Promise.allSettled([...this.pending]);
		}
	}

	onShutdown(): Promise<void> {
		this.state = "closed";
		this.closeTask ??= this.adapter.close();

		return this.closeTask;
	}
}
