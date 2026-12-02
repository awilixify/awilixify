import type { ModuleDef } from "awilixify";
import { describe, expect, test } from "tstyche";
import {
	createMicroservicesModuleFactory,
	type MessageBinding,
	type MessageConstructor,
	type PatternEvent,
} from "../../index.js";
import {
	defineRabbitExchange,
	type RabbitContext,
	type RabbitNativeSubscription,
	rabbitmq,
} from "../../lib/rabbitmq/index.js";
import type { RabbitPatternOptions } from "../../lib/rabbitmq/subscription.types.js";
import {
	DirectExchange,
	DirectOrder,
	EmptyTopic,
	OrderCancelled,
	OrdersExchange,
	OrderUpdated,
	ordersMessagingConfig,
} from "../helpers/message-fixture.js";
import type { topicPatternCases } from "./cases.js";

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

test("topic matching follows the shared routing matrix", () => {
	type TopicContract<K extends string> = MessageConstructor & {
		readonly binding: MessageBinding & { readonly routingKey: K };
	};
	type CheckTopicCase<C> = C extends readonly [
		infer P extends string,
		infer K extends string,
		infer Matches extends boolean,
	]
		? [RabbitPatternOptions<TopicContract<K>, P>] extends [never]
			? Matches extends false
				? true
				: false
			: Matches extends true
				? true
				: false
		: never;

	expect<
		CheckTopicCase<(typeof topicPatternCases)[number]>
	>().type.toBe<true>();
	expect<
		[RabbitPatternOptions<MessageConstructor, "#">] extends [never]
			? true
			: false
	>().type.toBe<true>();
	expect<
		CheckTopicCase<
			| ["payment.#", `order.${number}`, true]
			| ["payment.#", `order.${bigint}`, true]
			| [`payment.${number}`, "order.created", true]
			| [`payment.${bigint}`, "order.created", true]
			| ["payment.#", `order.${123}`, false]
			| ["payment.#", `order.${123n}`, false]
		>
	>().type.toBe<true>();
});

describe("topic subscriptions", () => {
	test("infers known and unknown events", () => {
		client.subscribe(
			[OrderCancelled, OrderUpdated],
			{ queueName: "billing.orders", pattern: "orders.*" },
			(event) => {
				expect(event).type.toBe<
					PatternEvent<typeof OrderCancelled | typeof OrderUpdated>
				>();
				if (!event.known) {
					expect(event.payload).type.toBe<unknown>();
				} else if (event.routingKey === "orders.cancelled") {
					expect(event.payload).type.toBe<{ reason: string }>();
				} else {
					expect(event.payload).type.toBe<{ id: string }>();
				}
			},
		);
	});

	test("requires every known route to match the pattern", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			[OrderCancelled, OrderUpdated],
			{ queueName: "billing.orders", pattern: "orders.cancelled" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			OrderUpdated,
			{ queueName: "billing.orders", pattern: "payments.#" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			EmptyTopic,
			{ queueName: "billing.orders", pattern: "*" },
			() => {},
		);
	});

	test("allows multiple exchanges only without a shared pattern", () => {
		const OtherExchange = defineRabbitExchange({
			name: "other",
			type: "topic",
		});
		class OtherOrder extends OtherExchange.defineMessage({
			routingKey: "orders.other",
		})<{ id: string }> {}
		const MixedModule = RabbitMqModule({
			publishable: {},
			consumable: [OrderUpdated, OtherOrder],
		});
		type MixedDeps = ModuleDef<{ imports: [typeof MixedModule] }>["deps"];
		let mixedClient!: MixedDeps["rabbitMq"];

		expect(mixedClient.subscribe).type.toBeCallableWith(
			[OrderUpdated, OtherOrder],
			{ queueName: "billing.orders" },
			() => {},
		);
		expect(mixedClient.subscribe).type.not.toBeCallableWith(
			[OrderUpdated, OtherOrder],
			{ queueName: "billing.orders", pattern: "orders.#" },
			() => {},
		);
	});

	test("accepts runtime and template patterns", () => {
		let runtimePattern!: string;
		let templatePattern!: `orders.${string}`;

		client.subscribe(
			OrderUpdated,
			{ queueName: "billing.orders", pattern: runtimePattern },
			() => {},
		);
		client.subscribe(
			OrderUpdated,
			{ queueName: "billing.orders", pattern: templatePattern },
			() => {},
		);
	});

	test("does not let dynamic routes hide incompatible known routes", () => {
		let dynamicKey!: string;
		class DynamicOrder extends OrdersExchange.defineMessage({
			routingKey: dynamicKey,
		}) {}
		const DynamicModule = RabbitMqModule({
			publishable: {},
			consumable: [OrderUpdated, DynamicOrder],
		});

		type DynamicDeps = ModuleDef<{ imports: [typeof DynamicModule] }>["deps"];
		let dynamicClient!: DynamicDeps["rabbitMq"];

		expect(dynamicClient.subscribe).type.not.toBeCallableWith(
			[OrderUpdated, DynamicOrder],
			{ queueName: "billing.orders", pattern: "payments.#" },
			() => {},
		);
	});

	test("rejects wildcard subscriptions for direct-exchange messages", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			DirectOrder,
			{ queueName: "billing.orders", pattern: "#" },
			() => {},
		);
	});
});

describe("native exchange subscriptions", () => {
	const native: RabbitNativeSubscription = {
		kind: "exchange",
		exchange: OrdersExchange,
	};

	test("accepts unregistered exchanges and infers unknown payloads", () => {
		emptyClient.subscribe(
			native,
			{ queueName: "billing.orders", pattern: "#" },
			(payload, context) => {
				expect(payload).type.toBe<unknown>();
				expect(context).type.toBe<RabbitContext>();
			},
		);
	});

	test("requires a tagged topic exchange and a pattern", () => {
		expect(client.subscribe).type.not.toBeCallableWith(
			OrdersExchange, // wrong native
			{ queueName: "billing.orders", pattern: "#" },
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			{ kind: "queue", queueName: "unsupported" },
			{ queueName: "billing.orders", pattern: "#" }, // wrong native
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			{ kind: "exchange", exchange: DirectExchange },
			{ queueName: "billing.orders", pattern: "#" }, // direct exchange
			() => {},
		);
		expect(client.subscribe).type.not.toBeCallableWith(
			native,
			{ queueName: "billing.orders" }, // no pattern
			() => {},
		);
	});
});
