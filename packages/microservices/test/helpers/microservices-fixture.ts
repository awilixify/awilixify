import { EventEmitter } from "node:events";
import { vi } from "vitest";
import {
	createMicroservicesModuleFactory,
	type MessageBinding,
	type MessagingAdapter,
} from "../../index.js";
import type {
	SubscriptionDelivery,
	SubscriptionHandler,
} from "../../lib/adapter.js";
import { defineMessage } from "../../lib/message.js";
import type { MicroservicesOptions } from "../../lib/microservices.module.js";
import { defineRabbitExchange } from "../../lib/rabbitmq/index.js";

export const OrdersExchange = defineRabbitExchange({
	name: "orders",
	type: "topic",
});

export const PaymentsExchange = defineRabbitExchange({
	name: "payments",
	type: "topic",
});

export class OrderCreated extends OrdersExchange.defineMessage({
	type: "order.created",
	routingKey: "order.created",
})<{ id: string }> {}

export class PaymentReceived extends PaymentsExchange.defineMessage({
	type: "payment.received",
	routingKey: "payment.received",
})<{ id: string }> {}

export class KafkaOrder extends defineMessage()({
	transport: "kafka",
} as MessageBinding<
	{ groupId: string },
	{ partition: number },
	{ key: string },
	{ offset: string }
> & { transport: "kafka" })<{ id: string }> {}

export function adapterDelivery(
	payload: unknown,
	context: unknown,
	binding?: MessageBinding,
	handlerPayload: unknown = payload,
): SubscriptionDelivery {
	return { payload, handlerPayload, context, binding };
}

export function patternDelivery(
	payload: unknown,
	context: { message: { fields: { routingKey: string } } },
	binding?: MessageBinding,
): SubscriptionDelivery {
	return adapterDelivery(payload, context, binding, {
		known: binding !== undefined,
		routingKey: context.message.fields.routingKey,
		payload,
	});
}

export function fakeAdapter<
	const TTransport extends string = "rabbitmq",
	const TKey extends string = "rabbitMq",
>(
	transport: TTransport = "rabbitmq" as TTransport,
	defaultClientKey: TKey = "rabbitMq" as TKey,
) {
	const connection = Object.assign(new EventEmitter(), {
		isConnected: vi.fn(() => false),
	});

	const adapter: MessagingAdapter<typeof connection> = {
		connection,
		subscriptionConnection: { id: transport },
		ready: vi.fn(async () => {}),
		publish: vi.fn(async () => undefined),
		subscribe: vi.fn<MessagingAdapter<typeof connection>["subscribe"]>(),
		stop: vi.fn(async () => {}),
		close: vi.fn(async () => {}),
	};

	return {
		adapter,
		definition: { transport, defaultClientKey, create: vi.fn(() => adapter) },
	};
}

export function createMessagingFixture<
	const TTransport extends string = "rabbitmq",
	const TDefaultKey extends string = "rabbitMq",
	const TKey extends string = TDefaultKey,
>(
	adapter = fakeAdapter<TTransport, TDefaultKey>(),
	options: Omit<MicroservicesOptions, "adapter" | "clientKey"> & {
		clientKey?: TKey;
	} = {},
) {
	const MicroservicesModule = createMicroservicesModuleFactory({
		adapter: adapter.definition,
		...options,
		clientKey: options.clientKey ?? adapter.definition.defaultClientKey,
	} as MicroservicesOptions<
		typeof adapter.adapter.connection,
		TTransport,
		TDefaultKey,
		TKey
	>);

	let handler!: SubscriptionHandler;
	vi.mocked(adapter.adapter.subscribe).mockImplementation(
		(_target, _options, callback) => {
			handler = callback;
		},
	);

	return {
		adapter,
		MicroservicesModule,
		simulateDelivery: (delivery: SubscriptionDelivery) => handler(delivery),
	};
}
