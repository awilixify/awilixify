import { Type } from "@sinclair/typebox";
import type { AmqpConnectionManager } from "amqp-connection-manager";
import type { Options } from "amqplib";
import type { ModuleDef } from "awilixify";
import { describe, expect, test } from "tstyche";
import {
	type ContextOf,
	createMicroservicesModuleFactory,
	type MessageConstructor,
	onMessage,
	type PatternEvent,
	type PayloadOf,
} from "../index.js";
import {
	onRabbitExchange,
	type RabbitContext,
	type RabbitPublishOptions,
	type RabbitQueue,
	type RabbitSubscribeOptions,
	rabbitmq,
} from "../lib/rabbitmq/index.js";
import { messageWithSchema } from "../lib/typebox.js";

import {
	type OrderArchived,
	OrderCancelled,
	OrderCreated,
	OrdersExchange,
	OrderUpdated,
	ordersMessagingConfig,
	QueuedCancellation,
	QueuedOrder,
} from "./helpers/message-fixture.js";

const RabbitMqModule = createMicroservicesModuleFactory({
	adapter: rabbitmq({ urls: "amqp://localhost" }),
});
const OrdersMessagingModule = RabbitMqModule(ordersMessagingConfig);
type OrdersDeps = ModuleDef<{
	imports: [typeof OrdersMessagingModule];
}>["deps"];
declare const client: OrdersDeps["rabbitMq"];

const EmptyModule = RabbitMqModule({ publishable: {}, consumable: [] });
type EmptyDeps = ModuleDef<{ imports: [typeof EmptyModule] }>["deps"];
declare const emptyClient: EmptyDeps["rabbitMq"];

test("empty modules expose no message contracts", () => {
	expect<keyof typeof emptyClient.messages>().type.toBe<never>();
	expect(emptyClient.publish).type.toBe<
		(message: never, options?: never) => Promise<never>
	>();
	expect(emptyClient.subscribe).type.not.toBeInstantiableWith<
		[typeof OrderCreated]
	>();
});

test("defineMessage preserves payload and binding types", () => {
	const message = new OrderCreated({ id: "1" });
	expect(message.payload).type.toBe<{ id: string }>();
	expect(OrderCreated).type.not.toBeConstructableWith({ id: 1 });
	expect(OrderCreated.binding.transport).type.toBe<"rabbitmq">();
	expect(OrderCreated.binding.exchange.name).type.toBe<"orders">();
	expect(OrderCreated.binding.exchange.type).type.toBe<"topic">();
	expect(OrderCreated.binding.routingKey).type.toBe<"orders.created">();
	expect(message.binding).type.toBe<typeof OrderCreated.binding>();
});

test("infers the payload without widening the RabbitMQ binding", () => {
	const schema = Type.Object({ id: Type.String() });
	const Message = messageWithSchema(
		schema,
		OrdersExchange.defineMessage({
			routingKey: "orders.updated",
			queue: "order-updates",
		}),
	);

	expect<PayloadOf<typeof Message>>().type.toBe<{ id: string }>();
	expect<ContextOf<typeof Message>>().type.toBe<RabbitContext>();
	expect(Message).type.not.toBeConstructableWith({ id: 1 });
	expect(Message.binding.routingKey).type.toBe<"orders.updated">();
	expect(Message.schema).type.toBe<typeof schema>();
	expect(onMessage<typeof Message>).type.toBeCallableWith(Message);
});

describe("publish", () => {
	test("publish options exclude managed metadata", () => {
		expect<RabbitPublishOptions>().type.not.toHaveProperty("type");
		expect<RabbitPublishOptions>().type.not.toHaveProperty("contentType");
	});

	test("exposes and publishes only declared publishable messages", () => {
		expect(client.messages).type.toBe<{
			readonly OrderCreated: typeof OrderCreated;
		}>();

		expect(client.publish).type.toBe<
			(message: OrderCreated, options?: RabbitPublishOptions) => Promise<void>
		>();
	});
});

describe("subscribe", () => {
	test("subscribes only to consumable messages and infers handler types", () => {
		expect(client.subscribe<typeof OrderCancelled>).type.toBe<
			(
				input: typeof OrderCancelled,
				options: Omit<Partial<RabbitSubscribeOptions>, "pattern"> & {
					queueName: string;
					pattern?: never;
				},
				handler: (
					payload: { reason: string },
					context: RabbitContext,
				) => unknown,
			) => Promise<void>
		>();

		const registration = client.subscribe(
			OrderCancelled,
			{ queueName: "billing.cancelled" },
			(payload, context) => {
				expect(payload).type.toBe<{ reason: string }>();
				expect(context).type.toBe<RabbitContext>();
			},
		);
		expect(registration).type.toBe<Promise<void>>();

		client.subscribe(
			[OrderCancelled, OrderUpdated],
			{ queueName: "billing.orders" },
			(payload, context) => {
				expect(payload).type.toBe<{ reason: string } | { id: string }>();
				expect(context).type.toBe<RabbitContext>();
			},
		);

		expect(client.subscribe).type.not.toBeInstantiableWith<
			[typeof OrderCreated]
		>();
		expect(client.subscribe).type.not.toBeInstantiableWith<
			[typeof OrderArchived]
		>();
	});

	test("requires an explicit queueName for queue-less subscriptions", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			OrderCancelled,
			{},
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			OrderCancelled,
			{ pattern: "orders.#" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			[OrderCancelled, OrderUpdated],
			{},
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			{ kind: "exchange", exchange: OrdersExchange },
			{ pattern: "#" },
			() => {},
		);
	});

	test("requires every grouped message to be consumable", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			[OrderCancelled, OrderCreated],
			{ queueName: "billing.orders" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			[],
			{ queueName: "billing.orders" },
			() => {},
		);
	});
});

describe("message-owned queues", () => {
	test("inherits the queue for exact, pattern, and grouped subscriptions", () => {
		// no queue in params
		expect(client.subscribe).type.toBeCallableWith(QueuedOrder, {}, () => {});
		expect(client.subscribe).type.toBeCallableWith(
			QueuedOrder,
			{ pattern: "orders.#" }, // correct pattern
			() => {},
		);
		expect(client.subscribe).type.toBeCallableWith(
			[QueuedOrder, QueuedCancellation], // same queueName
			{},
			() => {},
		);
	});

	test("allows consumer settings and subscription-owned topology", () => {
		expect(client.subscribe).type.toBeCallableWith(
			QueuedOrder,
			{
				prefetch: 5,
				ackMode: "manual",
				requeueOnError: true,
				consumeOptions: { exclusive: true },
			},
			() => {},
		);
		expect(client.subscribe).type.toBeCallableWith(
			OrderCancelled,
			{
				queueName: "billing.cancelled",
				queueOptions: { durable: false },
				bindingArguments: {},
			},
			() => {},
		);
	});

	test("rejects consumer topology options for message-owned queues", () => {
		for (const options of [
			{ queueOptions: {} },
			{ queueOptions: { durable: true } },
			{ bindingArguments: {} },
		] as const) {
			expect(client.subscribe).type.not.toBeCallableWith(
				QueuedOrder,
				options,
				() => {},
			);
			expect(client.subscribe).type.not.toBeCallableWith(
				QueuedOrder,
				{ ...options, pattern: "orders.#" },
				() => {},
			);
			expect(client.subscribe).type.not.toBeCallableWith(
				[QueuedOrder, QueuedCancellation],
				options,
				() => {},
			);
			expect(onMessage).type.not.toBeCallableWith(QueuedOrder, options);
			expect(onMessage).type.not.toBeCallableWith(QueuedOrder, {
				...options,
				pattern: "orders.#",
			});
		}
	});

	test("rejects mixed queued and queue-less groups", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			[OrderUpdated, QueuedOrder], // no queueName/with queueName
			{},
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			[OrderUpdated, QueuedOrder],
			{ pattern: "orders.#" }, // pattern doesn't help
			() => {},
		);
	});

	test("rejects queue overrides even when the name matches", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			QueuedOrder,
			{ queueName: "billing.orders" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			QueuedOrder,
			{ pattern: "orders.#", queueName: "billing.orders" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			[QueuedOrder, QueuedCancellation],
			{ queueName: "billing.orders" },
			() => {},
		);
	});
});

test("exposes the native connection through the custom client key", () => {
	const Analytics = createMicroservicesModuleFactory({
		adapter: rabbitmq({ urls: ["amqp://analytics"] }),
		clientKey: "analyticsMessaging",
	});
	const analytics = Analytics({
		publishable: { OrderCreated },
		consumable: [],
	});
	type AnalyticsDeps = ModuleDef<{ imports: [typeof analytics] }>["deps"];

	let client!: AnalyticsDeps["analyticsMessaging"];
	expect(client.connection).type.toBe<AmqpConnectionManager>();
	expect<AnalyticsDeps>().type.not.toHaveProperty("messaging");
});

test("a feature client key overrides the factory key and keeps its message types", () => {
	const Analytics = createMicroservicesModuleFactory({
		adapter: rabbitmq({ urls: ["amqp://analytics"] }),
		clientKey: "analyticsMessaging",
	});
	const orders = Analytics({
		clientKey: "ordersClient",
		exportInitializer: false,
		publishable: { OrderCreated },
		consumable: [],
	});
	type Deps = ModuleDef<{ imports: [typeof orders] }>["deps"];

	expect(orders.exports).type.toBe<["ordersClient"]>();
	expect<Deps>().type.not.toHaveProperty("analyticsMessaging");
	expect<Deps["ordersClient"]["messages"]["OrderCreated"]>().type.toBe<
		typeof OrderCreated
	>();
});

test("adapter and registered messages determine module configuration types", () => {
	type AllowedConfig = Parameters<typeof RabbitMqModule>[0];
	expect<AllowedConfig["publishable"]>().type.toBe<
		Record<string, MessageConstructor<"rabbitmq">>
	>();
	expect<AllowedConfig["consumable"]>().type.toBe<
		readonly MessageConstructor<"rabbitmq">[]
	>();

	type Config = Parameters<
		typeof RabbitMqModule<
			{ OrderCreated: typeof OrderCreated },
			readonly [typeof OrderCreated]
		>
	>[0];
	expect<Config["publishOptions"]>().type.toBe<
		Partial<RabbitPublishOptions> | undefined
	>();
	expect<Config["subscribeOptions"]>().type.toBe<
		| (Omit<Partial<RabbitSubscribeOptions>, "pattern" | "queueName"> & {
				pattern?: never;
				queueName?: never;
		  })
		| undefined
	>();

	expect(createMicroservicesModuleFactory).type.not.toBeCallableWith({
		adapter: rabbitmq({ urls: "amqp://localhost" }),
		publishOptions: { persistent: "wrong" },
	});
	expect(createMicroservicesModuleFactory).type.not.toBeCallableWith({
		adapter: rabbitmq({ urls: "amqp://localhost" }),
		subscribeOptions: { prefetch: "wrong" },
	});
});

test("topic messages reject wildcard publish routing keys", () => {
	expect(OrdersExchange.defineMessage).type.not.toBeCallableWith({
		routingKey: "orders.*",
	});
	expect(OrdersExchange.defineMessage).type.not.toBeCallableWith({
		routingKey: "orders.#",
	});
});

test("topic definitions expose native options and require routingKey", () => {
	type Definition = Parameters<typeof OrdersExchange.defineMessage>[0];
	expect<Definition>().type.toBe<
		{ type?: string; queue?: string | RabbitQueue } & { routingKey: string } & {
			exchange?: never;
			transport?: never;
		}
	>();
	expect(
		OrdersExchange.options,
	).type.toBeAssignableTo<Options.AssertExchange>();
	expect(OrdersExchange.options.autoDelete).type.toBe<boolean>();
	expect(OrdersExchange.options.durable).type.toBe<boolean>();
});

test("operation ID overrides only accept subscribed message types", () => {
	const messages = [OrderCreated, OrderCancelled] as const;
	const options = {
		queueName: "billing.orders",
		operationIds: [[OrderCancelled, "publishOrderCancelled"]],
	} as const;
	const invalidOptions = {
		queueName: "billing.orders",
		operationIds: [[OrderUpdated, "publishOrderUpdated"]],
	} as const;

	onMessage(messages, options);
	onMessage(messages, { ...options, pattern: "orders.#" });

	expect(onMessage).type.not.toBeCallableWith(messages, invalidOptions);
	expect(onMessage).type.not.toBeCallableWith(messages, {
		...invalidOptions,
		pattern: "orders.#",
	} as const);
});

declare function methodContext<T, Method extends (...args: any[]) => unknown>(
	method: Method,
): ClassMethodDecoratorContext<T, Method>;

describe("decorated method parameters", () => {
	class Controller {
		@onMessage(OrderCreated, { queueName: "billing" })
		handle(_payload: PayloadOf<typeof OrderCreated>, _context: RabbitContext) {}
		@onMessage(OrderCreated, { queueName: "billing" })
		payloadOnly(_payload: { id: string }) {}
		@onMessage(OrderCreated, { queueName: "billing" })
		noArguments() {}
		wrongPayload(_payload: { id: number }) {}
		wrongContext(_payload: { id: string }, _context: { partition: number }) {}

		@onMessage([OrderCreated, OrderCancelled], { queueName: "billing.orders" })
		grouped(
			_payload: PayloadOf<typeof OrderCreated | typeof OrderCancelled>,
			_context: RabbitContext,
		) {}
		tooNarrow(_payload: PayloadOf<typeof OrderCreated>) {}

		@onMessage(OrderCreated, { queueName: "billing.orders", pattern: "#" })
		known(_event: PatternEvent<typeof OrderCreated>, _context: RabbitContext) {}
		@onRabbitExchange(OrdersExchange, {
			queueName: "billing.orders",
			pattern: "#",
		})
		raw(_payload: unknown, _context: RabbitContext) {}
		unsafe(_payload: { id: string }) {}
		unsafeRaw(_payload: { id: string }) {}
	}

	test("rejects incompatible decorated handlers", () => {
		// Wrong payload
		expect(
			onMessage(OrderCreated, { queueName: "billing" }),
		).type.not.toBeCallableWith(
			Controller.prototype.wrongPayload,
			methodContext(Controller.prototype.wrongPayload),
		);

		// Wrong context
		expect(
			onMessage(OrderCreated, { queueName: "billing" }),
		).type.not.toBeCallableWith(
			Controller.prototype.wrongContext,
			methodContext(Controller.prototype.wrongContext),
		);

		// Handler must accept every listed payload
		expect(
			onMessage([OrderCreated, OrderCancelled], { queueName: "billing" }),
		).type.not.toBeCallableWith(
			Controller.prototype.tooNarrow,
			methodContext(Controller.prototype.tooNarrow),
		);

		// Pattern handlers must account for unknown events.
		expect(
			onMessage(OrderCreated, { queueName: "billing.orders", pattern: "#" }),
		).type.not.toBeCallableWith(
			Controller.prototype.unsafe,
			methodContext(Controller.prototype.unsafe),
		);

		// Exchange-only subscriptions cannot promise a known payload.
		expect(
			onRabbitExchange(OrdersExchange, {
				queueName: "billing.orders",
				pattern: "#",
			}),
		).type.not.toBeCallableWith(
			Controller.prototype.unsafeRaw,
			methodContext(Controller.prototype.unsafeRaw),
		);
	});
});
