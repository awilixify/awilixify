import { createModule, type ModuleDef } from "awilixify";
import { getConnectionMetadata } from "awilixify/devtools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMicroservicesModuleFactory, onMessage } from "../index.js";
import * as ERRORS from "../lib/errors.js";
import { createMessageInitializer } from "../lib/message.initializer.js";
import type { MessagingRegistry } from "../lib/messaging-registry.js";
import { onRabbitExchange } from "../lib/rabbitmq/index.js";
import { createAppFixture } from "./helpers/create-app.js";
import {
	createMessagingFixture,
	fakeAdapter,
	KafkaOrder,
	OrderCreated,
	OrdersExchange,
	PaymentReceived,
} from "./helpers/microservices-fixture.js";

const { app, closeApps } = createAppFixture();

afterEach(closeApps);

describe("factory and feature modules", () => {
	it.each(["auditRabbit", "messagingClient"] as const)(
		"wires the initializer to the custom client key %s",
		async (clientKey) => {
			const { MicroservicesModule } = createMessagingFixture(undefined, {
				clientKey,
			});
			const feature = MicroservicesModule({ publishable: {}, consumable: [] });
			class Consumer {
				@onRabbitExchange(OrdersExchange, { queueName: "audit", pattern: "#" })
				handle() {}
			}

			const application = app({ imports: [feature], controllers: [Consumer] });
			type Deps = ModuleDef<{ imports: [typeof feature] }>["deps"];

			const client =
				application.scope.resolve<Deps[typeof clientKey]>(clientKey);
			const subscribe = vi.spyOn(client, "subscribe");

			await application.init();

			expect(feature.exports).toEqual([clientKey]);
			expect(Object.keys(feature.initializers ?? {})).toEqual([
				"messaging:rabbitmq",
			]);
			expect(subscribe).toHaveBeenCalledOnce();
		},
	);

	it("shares one registry between feature modules but creates separate clients", async () => {
		const { adapter: fake, MicroservicesModule } = createMessagingFixture(
			undefined,
			{ maxMessageSizeBytes: 1024 },
		);
		const orders = MicroservicesModule({
			publishable: { OrderCreated },
			consumable: [OrderCreated],
		});
		const payments = MicroservicesModule({
			publishable: { PaymentReceived },
			consumable: [PaymentReceived],
		});
		const Orders = createModule<ModuleDef<{ imports: [typeof orders] }>>({
			name: "Orders",
			imports: [orders],
		});
		const Payments = createModule<ModuleDef<{ imports: [typeof payments] }>>({
			name: "Payments",
			imports: [payments],
		});

		const application = app({ imports: [Orders, Payments] });
		const ordersScope = application.importedScopes
			.get(Orders.name)!
			.importedScopes.get(orders.name)!.scope;
		const paymentsScope = application.importedScopes
			.get(Payments.name)!
			.importedScopes.get(payments.name)!.scope;

		await application.init();

		expect(fake.definition.create).toHaveBeenCalledExactlyOnceWith({
			maxMessageSizeBytes: 1024,
		});
		expect(ordersScope.resolve<MessagingRegistry>("messagingRegistry")).toBe(
			paymentsScope.resolve<MessagingRegistry>("messagingRegistry"),
		);
		expect(ordersScope.resolve("rabbitMq")).not.toBe(
			paymentsScope.resolve("rabbitMq"),
		);
	});

	it.each([false, true])(
		"merges factory and feature defaults without sharing overrides: %s",
		(override) => {
			const publishOptions = {
				persistent: true,
				expiration: "60000",
				headers: { source: "factory", extra: true },
			};
			const subscribeOptions = {
				prefetch: 8,
				requeueOnError: true,
				queueOptions: { durable: true, exclusive: false },
			};
			const { MicroservicesModule } = createMessagingFixture(undefined, {
				publishOptions,
				subscribeOptions,
			});
			const publishOverrides = override
				? { expiration: "30000", headers: { source: "feature" } }
				: undefined;
			const subscribeOverrides = override
				? { prefetch: 4, queueOptions: { durable: false } }
				: undefined;

			const feature = MicroservicesModule({
				publishable: { OrderCreated },
				consumable: [OrderCreated],
				publishOptions: publishOverrides,
				subscribeOptions: subscribeOverrides,
			});
			const sibling = MicroservicesModule({ publishable: {}, consumable: [] });

			expect(feature.providers?.publishOptions).toEqual({
				...publishOptions,
				...publishOverrides,
			});
			expect(feature.providers?.subscribeOptions).toEqual({
				...subscribeOptions,
				...subscribeOverrides,
			});
			expect(sibling.providers?.publishOptions).toEqual(publishOptions);
			expect(sibling.providers?.subscribeOptions).toEqual(subscribeOptions);
		},
	);

	it("validates factory options before creating an adapter", () => {
		const fake = fakeAdapter();
		expect(() =>
			createMicroservicesModuleFactory({
				adapter: fake.definition,
				gracefulTimeout: 0,
			}),
		).toThrow(ERRORS.InvalidMicroservicesOptionsError);
		expect(fake.definition.create).not.toHaveBeenCalled();
	});

	it("validates feature configuration before registering a module", () => {
		const { MicroservicesModule } = createMessagingFixture();
		expect(() =>
			MicroservicesModule({
				publishable: { KafkaOrder: KafkaOrder as never },
				consumable: [],
			}),
		).toThrow(ERRORS.InvalidMicroservicesOptionsError);
	});

	it("requires separate scopes for integrations of the same transport", () => {
		const { MicroservicesModule: Orders } = createMessagingFixture();
		const { MicroservicesModule: Analytics } = createMessagingFixture(
			undefined,
			{ clientKey: "analyticsMessaging" },
		);

		expect(() =>
			app({
				imports: [
					Orders({ publishable: {}, consumable: [] }),
					Analytics({ publishable: {}, consumable: [] }),
				],
			}),
		).toThrow('initializer named "messaging:rabbitmq"');
	});

	it("wires different transports to their own clients and initializer tokens", async () => {
		const { MicroservicesModule: Rabbit } = createMessagingFixture();
		const { MicroservicesModule: Kafka } = createMessagingFixture(
			fakeAdapter("kafka", "kafka"),
		);

		const rabbitFeature = Rabbit({
			publishable: {},
			consumable: [OrderCreated],
		});
		const kafkaFeature = Kafka({ publishable: {}, consumable: [KafkaOrder] });

		class Consumer {
			@onMessage(OrderCreated, { queueName: "billing" }) rabbit() {}
			@onMessage(KafkaOrder, { groupId: "billing" }) kafka() {}
		}

		const application = app({
			imports: [rabbitFeature, kafkaFeature],
			controllers: [Consumer],
		});
		type Deps = ModuleDef<{
			imports: [typeof rabbitFeature, typeof kafkaFeature];
		}>["deps"];

		const rabbit = application.scope.resolve<Deps["rabbitMq"]>("rabbitMq");
		const kafka = application.scope.resolve<Deps["kafka"]>("kafka");
		const rabbitSubscribe = vi.spyOn(rabbit, "subscribe");
		const kafkaSubscribe = vi.spyOn(kafka, "subscribe");

		await application.init();

		expect(Object.keys(rabbitFeature.initializers ?? {})).toEqual([
			"messaging:rabbitmq",
		]);
		expect(Object.keys(kafkaFeature.initializers ?? {})).toEqual([
			"messaging:kafka",
		]);
		expect(rabbitSubscribe).toHaveBeenCalledOnce();
		expect(kafkaSubscribe).toHaveBeenCalledOnce();
	});
});

it("omits devtools consumers when metadata is absent", () => {
	const MessageInitializer = createMessageInitializer("rabbitmq");
	const subscribe = vi.fn(async () => {});
	const initializer = new MessageInitializer({ subscribe });
	const context = {
		target: class Consumer {},
		methodName: "handle",
		moduleName: "Orders",
		metadata: { input: [OrderCreated] as const, options: {} },
		decoratorState: initializer.token.state,
	};

	expect(initializer.describeConsumers?.(context)).toEqual([]);
});

it("exposes connection metadata and a working consumer ID resolver", async () => {
	const { adapter, MicroservicesModule } = createMessagingFixture();
	const devtoolsMetadata = {
		transport: "rabbitmq",
		connectionId: "shared-cluster",
		getConsumerId: vi.fn(() => "consumer"),
	};

	Object.assign(adapter.adapter, { devtoolsMetadata });

	const application = app({
		imports: [
			MicroservicesModule({ publishable: { OrderCreated }, consumable: [] }),
		],
	});
	await application.init();

	const connection = getConnectionMetadata(
		application.scope.resolve<object>("rabbitMq"),
	);

	expect(connection).toBe(devtoolsMetadata);
	expect(connection?.getConsumerId(OrderCreated)).toBe("consumer");
	expect(devtoolsMetadata.getConsumerId).toHaveBeenCalledExactlyOnceWith(
		OrderCreated,
	);
});
