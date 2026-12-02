import type { ModuleDef } from "awilixify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onMessage } from "../index.js";
import * as ERRORS from "../lib/errors.js";
import * as RABBIT_ERRORS from "../lib/rabbitmq/errors.js";
import { onRabbitExchange } from "../lib/rabbitmq/index.js";
import { createAppFixture } from "./helpers/create-app.js";
import {
	createMessagingFixture,
	KafkaOrder,
	OrderCreated,
	OrdersExchange,
	PaymentReceived,
} from "./helpers/microservices-fixture.js";

const { app, closeApps } = createAppFixture();

afterEach(closeApps);

describe("scoped messaging client", () => {
	it("publishes only registered messages and overrides publication defaults", async () => {
		const { adapter: rabbit, MicroservicesModule } = createMessagingFixture();

		const feature = MicroservicesModule({
			publishable: { OrderCreated },
			consumable: [PaymentReceived],
			publishOptions: { persistent: false, expiration: "5000" },
		});
		type Deps = ModuleDef<{ imports: [typeof feature] }>["deps"];

		const application = app({ imports: [feature] });

		await application.init();

		const client = application.scope.resolve<Deps["rabbitMq"]>("rabbitMq");
		const message = new client.messages.OrderCreated({ id: "1" });

		await client.publish(message, { persistent: true });

		expect(rabbit.adapter.publish).toHaveBeenCalledExactlyOnceWith(
			OrderCreated.binding,
			message.payload,
			{ persistent: true, expiration: "5000" },
		);
		expect(() =>
			client.publish(new PaymentReceived({ id: "2" }) as never),
		).toThrow(ERRORS.MessageNotPublishableError);
		expect(() =>
			client.publish({
				payload: { id: "1" },
				binding: OrderCreated.binding,
			} as never),
		).toThrow(ERRORS.MessageNotPublishableError);

		class Impostor extends OrderCreated {}
		expect(() => client.publish(new Impostor({ id: "1" }))).toThrow(
			ERRORS.MessageNotPublishableError,
		);
		expect(rabbit.adapter.publish).toHaveBeenCalledOnce();
	});

	it("subscribes to an exchange without registering any consumable messages or exchanges", async () => {
		const { adapter: rabbit, MicroservicesModule } = createMessagingFixture();

		class Consumer {
			@onRabbitExchange(OrdersExchange, { queueName: "audit", pattern: "#" })
			handle() {}
		}
		const application = app({
			imports: [MicroservicesModule({ publishable: {}, consumable: [] })],
			controllers: [Consumer],
		});

		await application.init();

		expect(rabbit.adapter.subscribe).toHaveBeenCalledExactlyOnceWith(
			{ native: { kind: "exchange", exchange: OrdersExchange } },
			{ queueName: "audit", pattern: "#" },
			expect.any(Function),
		);
	});

	it("registers both decorators and applies per-subscription overrides", async () => {
		const { adapter: rabbit, MicroservicesModule } = createMessagingFixture();

		class Consumer {
			@onRabbitExchange(OrdersExchange, { queueName: "audit", pattern: "#" })
			handle() {}
			@onMessage(OrderCreated, { queueName: "created", prefetch: 2 })
			created() {}
		}
		const feature = MicroservicesModule({
			publishable: {},
			consumable: [OrderCreated],
			subscribeOptions: { prefetch: 5, ackMode: "manual" },
		});
		type Deps = ModuleDef<{ imports: [typeof feature] }>["deps"];

		const application = app({ imports: [feature], controllers: [Consumer] });

		const client = application.scope.resolve<Deps["rabbitMq"]>("rabbitMq");
		const subscribe = vi.spyOn(client, "subscribe");

		await application.init();

		expect(subscribe).toHaveBeenCalledTimes(2);
		expect(subscribe).toHaveBeenCalledWith(
			[OrderCreated],
			{ queueName: "created", prefetch: 2 },
			expect.any(Function),
		);
		expect(subscribe).toHaveBeenCalledWith(
			{ kind: "exchange", exchange: OrdersExchange },
			{ queueName: "audit", pattern: "#" },
			expect.any(Function),
		);
		expect(rabbit.adapter.subscribe).toHaveBeenCalledWith(
			{ bindings: [OrderCreated.binding] },
			{ queueName: "created", prefetch: 2, ackMode: "manual" },
			expect.any(Function),
		);
		expect(rabbit.adapter.subscribe).toHaveBeenCalledWith(
			{ native: { kind: "exchange", exchange: OrdersExchange } },
			{ queueName: "audit", pattern: "#", prefetch: 5, ackMode: "manual" },
			expect.any(Function),
		);
		expect(rabbit.adapter.subscribe).toHaveBeenCalledTimes(2);
	});

	it.each([
		{
			caseName: "empty list",
			messages: [],
			error: ERRORS.EmptyMessageListError,
		},
		{
			caseName: "duplicate contracts",
			messages: [OrderCreated, OrderCreated],
			error: ERRORS.DuplicateMessageError,
		},
		{
			caseName: "non-constructor value",
			messages: [OrderCreated, {}],
			error: ERRORS.InvalidMessageConstructorError,
		},
		{
			caseName: "constructor without a binding",
			messages: [class NotAMessage {}],
			error: ERRORS.InvalidMessageConstructorError,
		},
		{
			caseName: "null binding",
			messages: [Object.assign(class Invalid {}, { binding: null })],
			error: ERRORS.InvalidMessageConstructorError,
		},
		{
			caseName: "primitive binding",
			messages: [Object.assign(class Invalid {}, { binding: 42 })],
			error: ERRORS.InvalidMessageConstructorError,
		},
		{
			caseName: "binding without a transport",
			messages: [Object.assign(class Invalid {}, { binding: {} })],
			error: ERRORS.InvalidMessageConstructorError,
		},
		{
			caseName: "non-string transport",
			messages: [
				Object.assign(class Invalid {}, { binding: { transport: 42 } }),
			],
			error: ERRORS.InvalidMessageConstructorError,
		},
		{
			caseName: "unregistered contract in a group",
			messages: [OrderCreated, PaymentReceived],
			error: ERRORS.MessageNotConsumableError,
		},
		{
			caseName: "mixed transports",
			messages: [OrderCreated, KafkaOrder],
			error: ERRORS.MessageTransportMismatchError,
		},
	])("rejects $caseName before subscribing", async ({ messages, error }) => {
		const { adapter: rabbit, MicroservicesModule } = createMessagingFixture();

		const feature = MicroservicesModule({
			publishable: {},
			consumable: [OrderCreated],
		});
		type Deps = ModuleDef<{ imports: [typeof feature] }>["deps"];

		const application = app({ imports: [feature] });

		await application.init();

		const client = application.scope.resolve<Deps["rabbitMq"]>("rabbitMq");

		expect(() =>
			client.subscribe(
				messages as [typeof OrderCreated],
				{ queueName: "billing" },
				() => {},
			),
		).toThrow(error);
		expect(rabbit.adapter.subscribe).not.toHaveBeenCalled();
	});
});

describe("subscription decorators", () => {
	it("rejects an exchange in a message array", () => {
		const messages = [OrdersExchange] as unknown as [typeof OrderCreated];

		expect(() => onMessage(messages, { queueName: "orders" })).toThrow(
			ERRORS.InvalidMessageConstructorError,
		);
	});

	it("rejects duplicate exchange decorators on one method", () => {
		expect(() => {
			class Consumer {
				@onRabbitExchange(OrdersExchange, { queueName: "a", pattern: "#" })
				@onRabbitExchange(OrdersExchange, { queueName: "b", pattern: "#" })
				handle() {}
			}
			void Consumer;
		}).toThrow(RABBIT_ERRORS.MultipleOnRabbitExchangeDecoratorsError);
	});

	it("shares one metadata slot between RabbitMQ message and exchange decorators", () => {
		expect(() => {
			class Consumer {
				@onMessage(OrderCreated, { queueName: "created" })
				@onRabbitExchange(OrdersExchange, { queueName: "audit", pattern: "#" })
				handle() {}
			}
			void Consumer;
		}).toThrow(ERRORS.MultipleOnMessageDecoratorsError);
	});
});
