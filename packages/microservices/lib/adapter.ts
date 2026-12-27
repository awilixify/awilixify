import type { DevtoolsConnectionMetadata } from "awilixify/devtools";
import type { MessageBinding } from "./message.js";

export type MessageHandler = (payload: unknown, context: unknown) => unknown;

export type SubscriptionDelivery = {
	/** Raw payload passed to contract validation. */
	payload: unknown;
	/** Value delivered to the application, including any transport-specific envelope. */
	handlerPayload: unknown;
	context: unknown;
	binding: MessageBinding | undefined;
};

export type SubscriptionHandler = (
	delivery: SubscriptionDelivery,
) => Promise<void>;

export type SubscriptionTarget<
	TBinding extends MessageBinding = MessageBinding,
	TNative = unknown,
> = { bindings: readonly TBinding[] } | { native: TNative };

export type SubscriptionConnection = {
	readonly id: string;
	readonly vhost?: string;
};

/** Runtime boundary. Each adapter validates its own bindings and options. */
export interface MessagingAdapter<TConnection = unknown> {
	/** Native client. The integration owns its lifecycle. */
	readonly connection: TConnection;
	/** Optional devtools correlation support. */
	readonly devtoolsMetadata?: DevtoolsConnectionMetadata;
	/** Logical connection identity used when reporting subscriptions. */
	readonly subscriptionConnection: SubscriptionConnection;
	/** Wait for the connection and subscriptions registered before this call to be ready. */
	ready?(): Promise<void>;
	publish(
		binding: MessageBinding,
		payload: unknown,
		options: unknown,
	): Promise<unknown>;
	/** Native targets are adapter-owned. */
	subscribe(
		target: SubscriptionTarget,
		options: unknown,
		handler: SubscriptionHandler,
	): void;
	/** Stop delivery and await handlers, keeping publishing available until close. */
	stop(): Promise<void>;
	/** Close resources even if stop was skipped or is still draining. */
	close(): Promise<void>;
}

export type AdapterOptions = {
	/** Maximum encoded payload size in bytes, checked before sending or decoding. */
	maxMessageSizeBytes?: number;
};

/** Type-only transport capabilities used to infer factory defaults. */
declare const adapterTypes: unique symbol;

export type AdapterDefinition<
	TConnection = unknown,
	TTransport extends string = string,
	TClientKey extends string = string,
	TPublishOptions = unknown,
	TSubscribeOptions = unknown,
> = {
	readonly [adapterTypes]?: {
		publishOptions: TPublishOptions;
		subscribeOptions: TSubscribeOptions;
	};
	readonly transport: TTransport;
	/** Default exported dependency key for feature-module clients. */
	readonly defaultClientKey: TClientKey;
	/** Create a native client immediately; establish the connection in the background. */
	create(options?: AdapterOptions): MessagingAdapter<TConnection>;
};
