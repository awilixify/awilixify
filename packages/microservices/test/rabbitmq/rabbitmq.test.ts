// Register driver mocks before importing the adapter.
import "../helpers/rabbitmq-fixture.js";

import { setImmediate } from "node:timers/promises";
import type { ConfirmChannel, ConsumeMessage, Replies } from "amqplib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageBinding } from "../../index.js";
import * as ERRORS from "../../lib/errors.js";
import * as RABBIT_ERRORS from "../../lib/rabbitmq/errors.js";
import {
	defineRabbitExchange,
	type RabbitContext,
	type RabbitMqOptions,
	rabbitmq,
} from "../../lib/rabbitmq/index.js";
import type { RabbitBinding } from "../../lib/rabbitmq/message.js";
import { required } from "../helpers/assert.js";
import {
	OrderCancelled,
	QueuedCancellation,
	QueuedOrder,
} from "../helpers/message-fixture.js";
import {
	OrderCreated,
	PaymentReceived,
} from "../helpers/microservices-fixture.js";
import {
	connectMock,
	createChannelMock,
	createRabbitAdapterFixture,
} from "../helpers/rabbitmq-fixture.js";

let fixture: ReturnType<typeof createRabbitAdapterFixture>;
let onError: ReturnType<typeof vi.fn<(error: unknown) => void>>;

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((yes) => {
		resolve = yes;
	});

	return { promise, resolve };
}

function createIncomingMessage(
	content = '{"id":"1"}',
	binding: RabbitBinding = OrderCreated.binding,
) {
	return {
		content: Buffer.from(content),
		fields: { exchange: binding.exchange.name, routingKey: binding.routingKey },
		properties: { type: binding.type },
	} as ConsumeMessage;
}

describe("RabbitMQ adapter", () => {
	beforeEach(() => {
		onError = vi.fn();
		fixture = createRabbitAdapterFixture({ onError });
	});

	afterEach(async () => {
		vi.useRealTimers();
		await fixture.adapter.close();
	});

	describe("construction", () => {
		it("creates one confirm publisher without waiting for the broker", () => {
			const { definition, connection, publisherChannel } = fixture;

			expect(definition.transport).toBe("rabbitmq");
			expect(definition.defaultClientKey).toBe("rabbitMq");
			expect(fixture.adapter.devtoolsMetadata?.connectionId).toBeTypeOf(
				"string",
			);
			expect(connectMock).toHaveBeenCalledExactlyOnceWith(
				"amqp://localhost",
				undefined,
			);
			expect(connection.createChannel).toHaveBeenCalledExactlyOnceWith({
				confirm: true,
				publishTimeout: 10_000,
				setup: expect.any(Function),
			});
			expect(publisherChannel.waitForConnect).not.toHaveBeenCalled();
			expect(publisherChannel.publish).not.toHaveBeenCalled();
		});

		it("resolves a custom identity once from the original RabbitMQ options", async () => {
			await fixture.adapter.close();
			const connectionId = vi.fn(() => "shared-cluster");
			const options = { urls: "amqp://rabbit.example/team", connectionId };
			fixture = createRabbitAdapterFixture(options);

			expect(connectionId).toHaveBeenCalledExactlyOnceWith(options);
			expect(fixture.adapter.devtoolsMetadata?.connectionId).toBe(
				"shared-cluster",
			);
			expect(fixture.adapter.subscriptionConnection).toEqual({
				id: "shared-cluster",
				vhost: "team",
			});
		});

		it.each(["", undefined])(
			"closes the connection without creating channels for an invalid identity: %j",
			(value) => {
				const connection = {
					close: vi.fn(async () => {}),
					createChannel: vi.fn(),
				};
				connectMock.mockReturnValueOnce(connection);
				expect(() =>
					rabbitmq({
						urls: "amqp://localhost",
						connectionId: () => value as string,
					}).create(),
				).toThrow("connectionId");
				expect(connection.close).toHaveBeenCalledExactlyOnceWith();
				expect(connection.createChannel).not.toHaveBeenCalled();
			},
		);

		it("passes connection options and a custom publisher timeout to the driver", async () => {
			await fixture.adapter.close();

			const connectionOptions = { heartbeatIntervalInSeconds: 15 };
			fixture = createRabbitAdapterFixture({
				onError,
				urls: ["amqp://primary", "amqp://secondary"],
				connectionOptions,
				publishTimeoutMs: 250,
			});
			const { connection } = fixture;

			expect(connectMock).toHaveBeenLastCalledWith(
				["amqp://primary", "amqp://secondary"],
				connectionOptions,
			);
			expect(connection.createChannel).toHaveBeenCalledWith(
				expect.objectContaining({ publishTimeout: 250 }),
			);
		});

		describe("validation", () => {
			it("rejects a non-function connectionId option before connecting", () => {
				connectMock.mockClear();

				expect(() =>
					rabbitmq({
						urls: "amqp://localhost",
						connectionId:
							"cluster" as unknown as RabbitMqOptions["connectionId"],
					}),
				).toThrow("must be a function");
				expect(connectMock).not.toHaveBeenCalled();
			});

			it.each(["", []])(
				"rejects missing URLs before connecting: %j",
				(urls) => {
					connectMock.mockClear();

					expect(() => rabbitmq({ urls })).toThrow(
						RABBIT_ERRORS.RabbitUrlsRequiredError,
					);
					expect(connectMock).not.toHaveBeenCalled();
				},
			);

			it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
				"rejects invalid publish timeout before connecting: %s",
				(publishTimeoutMs) => {
					connectMock.mockClear();

					expect(() =>
						rabbitmq({ urls: "amqp://localhost", publishTimeoutMs }),
					).toThrow(RABBIT_ERRORS.InvalidRabbitPublishTimeoutError);
					expect(connectMock).not.toHaveBeenCalled();
				},
			);
		});

		it("closes the connection when publisher creation throws", () => {
			const { adapter, connection } = fixture;

			const error = new Error("cannot create publisher");
			connectMock.mockReturnValueOnce(adapter.connection as never);
			connection.createChannel.mockImplementationOnce(() => {
				throw error;
			});
			expect(() =>
				rabbitmq({ urls: "amqp://localhost", onError }).create(),
			).toThrow(error);
			expect(connection.close).toHaveBeenCalledOnce();
		});

		it("contains errors thrown by the error observer", () => {
			const { connection } = fixture;

			const error = new Error("connection failed");
			const observerError = new Error("observer failed");
			const logged = vi.spyOn(console, "error").mockImplementation(() => {});
			onError.mockImplementationOnce(() => {
				throw observerError;
			});

			expect(() => connection.emit("error", error)).not.toThrow();

			expect(logged).toHaveBeenCalledWith(
				"[RabbitMQ] error observer failed",
				observerError,
			);
		});

		it("reports connection and publisher errors without treating a clean disconnect as a failure", () => {
			const { connection, publisherChannel } = fixture;

			const errors = Array.from(
				{ length: 4 },
				(_, index) => new Error(`failure ${index}`),
			);
			connection.emit("error", errors[0]);
			connection.emit("connectFailed", { err: errors[1] });
			connection.emit("disconnect", { err: errors[2] });
			publisherChannel.emit("error", errors[3]);
			connection.emit("disconnect", {});
			expect(onError.mock.calls.map(([error]) => error)).toEqual(errors);
		});
	});

	describe("consumer IDs", () => {
		it.each([
			["direct", "order.created"],
			["topic", "order.created"],
			["fanout", ""],
			["headers", ""],
		] as const)(
			"generates a route ID for a %s exchange",
			(type, routingKey) => {
				const exchange = defineRabbitExchange({ name: "events", type });
				class Event extends exchange.defineMessage({
					type: "order.created.v1",
					routingKey: "order.created",
				}) {}
				const metadata = required(fixture.adapter.devtoolsMetadata);

				expect(metadata.getConsumerId(Event)).toBe(
					JSON.stringify([
						"rabbitmq",
						metadata.connectionId,
						"events",
						type,
						routingKey,
					]),
				);
			},
		);
	});

	describe("publish", () => {
		it("serializes JSON and passes caller options without mutating headers or overriding managed metadata", async () => {
			const { adapter, publisherChannel } = fixture;
			const headers = { traceId: "trace", "x-awilixify-publish-id": "caller" };

			await adapter.publish(
				OrderCreated.binding,
				{ id: "é" },
				{
					expiration: "500",
					messageId: "message",
					correlationId: "correlation",
					headers,
					type: "wrong",
					contentType: "wrong",
				},
			);

			expect(publisherChannel.assertExchange).toHaveBeenCalledExactlyOnceWith(
				"orders",
				"topic",
				{ autoDelete: false, durable: true },
			);
			expect(publisherChannel.publish).toHaveBeenCalledExactlyOnceWith(
				"orders",
				"order.created",
				Buffer.from('{"id":"é"}'),
				{
					persistent: true,
					mandatory: true,
					expiration: "500",
					messageId: "message",
					correlationId: "correlation",
					timeout: expect.any(Number),
					type: "order.created",
					contentType: "application/json",
					headers: {
						traceId: "trace",
						// This header is managed internally, so any caller-supplied value must be overwritten.
						"x-awilixify-publish-id": expect.stringMatching(/^(?!caller$).+$/),
					},
				},
			);
		});

		it("allows publishing without type metadata or mandatory return tracking", async () => {
			const { adapter, publisherChannel } = fixture;

			await adapter.publish(
				OrderCancelled.binding,
				{ reason: "expired" },
				{ mandatory: false, headers: { traceId: "trace" } },
			);
			expect(publisherChannel.publish).toHaveBeenCalledWith(
				"orders",
				"orders.cancelled",
				Buffer.from('{"reason":"expired"}'),
				expect.objectContaining({
					type: undefined,
					mandatory: false,
					headers: { traceId: "trace" },
				}),
			);
		});

		it("passes topology options through before publishing and shares concurrent setup", async () => {
			const { adapter, publisherChannel } = fixture;

			const binding = {
				...OrderCreated.binding,
				exchange: {
					name: "headers",
					type: "headers",
					options: { autoDelete: true, durable: false },
				},
				routingKey: "",
				queue: {
					name: "regional.orders",
					options: { durable: false, deadLetterExchange: "dead" },
					bindingArguments: { "x-match": "all", region: "eu" },
				},
			};

			const gate = deferred<Replies.AssertQueue>();
			publisherChannel.assertQueue.mockReturnValueOnce(gate.promise);

			const first = adapter.publish(binding, { id: "1" }, undefined);
			const second = adapter.publish(binding, { id: "2" }, undefined);

			try {
				await vi.waitFor(() =>
					expect(publisherChannel.assertQueue).toHaveBeenCalledOnce(),
				);
				expect(publisherChannel.publish).not.toHaveBeenCalled();
				expect(publisherChannel.addSetup).toHaveBeenCalledOnce();
			} finally {
				gate.resolve({
					queue: "regional.orders",
					messageCount: 0,
					consumerCount: 0,
				});
				await Promise.all([first, second]);
			}

			expect(publisherChannel.assertExchange).toHaveBeenCalledExactlyOnceWith(
				"headers",
				"headers",
				{ autoDelete: true, durable: false },
			);
			expect(publisherChannel.assertQueue).toHaveBeenCalledExactlyOnceWith(
				"regional.orders",
				{ durable: false, deadLetterExchange: "dead" },
			);
			expect(publisherChannel.bindQueue).toHaveBeenCalledExactlyOnceWith(
				"regional.orders",
				"headers",
				"",
				{ "x-match": "all", region: "eu" },
			);
			expect(publisherChannel.bindQueue).toHaveBeenCalledBefore(
				publisherChannel.publish,
			);
			await adapter.publish(binding, {}, undefined);
			expect(publisherChannel.addSetup).toHaveBeenCalledOnce();
		});

		it("caches distinct exchanges, queue names, and queue routes separately", async () => {
			const { adapter, publisherChannel } = fixture;

			for (const binding of [
				OrderCreated.binding,
				OrderCancelled.binding,
				PaymentReceived.binding,
				QueuedOrder.binding,
				QueuedCancellation.binding,
				{ ...QueuedOrder.binding, queue: "other.queue" },
			])
				await adapter.publish(binding, {}, undefined);

			expect(publisherChannel.addSetup).toHaveBeenCalledTimes(5);
			expect(publisherChannel.bindQueue).toHaveBeenCalledTimes(3);
		});

		it.each(["assertExchange", "assertQueue", "bindQueue"] as const)(
			"does not send after %s fails and retries setup on the next call",
			async (operation) => {
				const { adapter, publisherChannel } = fixture;

				const error = new Error("topology failed");
				publisherChannel[operation].mockRejectedValueOnce(error);

				await expect(
					adapter.publish(QueuedOrder.binding, {}, undefined),
				).rejects.toBe(error);
				expect(publisherChannel.publish).not.toHaveBeenCalled();

				await adapter.publish(QueuedOrder.binding, {}, undefined);
				expect(publisherChannel.publish).toHaveBeenCalledOnce();
			},
		);

		describe("validation", () => {
			const circularPayload: { self?: unknown } = {};
			circularPayload.self = circularPayload;

			it.each([
				[undefined, {}],
				[() => {}, {}],
				[Symbol("payload"), {}],
				[1n, { cause: expect.any(TypeError) }],
				[circularPayload, { cause: expect.any(TypeError) }],
			] as const)(
				"rejects a non-serializable payload before setup: %s",
				async (payload, details) => {
					const { adapter, publisherChannel } = fixture;

					await expect(
						adapter.publish(OrderCreated.binding, payload, undefined),
					).rejects.toMatchObject({
						constructor: RABBIT_ERRORS.RabbitPayloadSerializationError,
						...details,
					});
					expect(publisherChannel.addSetup).not.toHaveBeenCalled();
					expect(publisherChannel.publish).not.toHaveBeenCalled();
				},
			);

			it.each([
				{ binding: {}, error: RABBIT_ERRORS.InvalidRabbitBindingError },
				{
					binding: { ...OrderCreated.binding, transport: "kafka" },
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
				{
					binding: {
						...OrderCreated.binding,
						exchange: { name: "", type: "topic" },
					},
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
				{
					binding: { ...OrderCreated.binding, routingKey: 1 },
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
				{
					binding: { ...OrderCreated.binding, type: 42 },
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
			])(
				"rejects an invalid binding at the adapter boundary: %j",
				async ({ binding, error }) => {
					const { adapter, publisherChannel } = fixture;

					await expect(
						adapter.publish(binding as MessageBinding, {}, undefined),
					).rejects.toBeInstanceOf(error);
					expect(publisherChannel.addSetup).not.toHaveBeenCalled();
					expect(publisherChannel.publish).not.toHaveBeenCalled();
				},
			);

			it.each(["order.*", "order.#", "#", "*.created"])(
				"rejects topic patterns in publish routing keys: %s",
				async (routingKey) => {
					const { adapter, publisherChannel } = fixture;
					const binding = { ...OrderCreated.binding, routingKey };

					await expect(
						adapter.publish(binding, {}, undefined),
					).rejects.toBeInstanceOf(RABBIT_ERRORS.InvalidRabbitRoutingKeyError);

					expect(publisherChannel.addSetup).not.toHaveBeenCalled();
					expect(publisherChannel.publish).not.toHaveBeenCalled();
				},
			);

			it.each([
				"",
				null,
				42,
				{},
				{ name: "" },
				{ name: 42 },
				{ name: "q", options: null },
				{ name: "q", options: [] },
				{ name: "q", bindingArguments: "wrong" },
			])(
				"rejects invalid message queue definitions before publishing: %j",
				async (queue) => {
					const { adapter, publisherChannel } = fixture;

					await expect(
						adapter.publish(
							{ ...OrderCreated.binding, queue } as MessageBinding,
							{},
							undefined,
						),
					).rejects.toBeInstanceOf(RABBIT_ERRORS.InvalidRabbitQueueError);
					expect(publisherChannel.addSetup).not.toHaveBeenCalled();
					expect(publisherChannel.publish).not.toHaveBeenCalled();
				},
			);

			it("measures UTF-8 bytes, accepts the exact limit, and rejects larger payloads", async () => {
				await fixture.adapter.close();
				const payload = { id: "é" };
				const size = Buffer.byteLength(JSON.stringify(payload));

				fixture = createRabbitAdapterFixture(
					{ onError },
					{ maxMessageSizeBytes: size },
				);
				const { adapter, publisherChannel } = fixture;

				await adapter.publish(OrderCreated.binding, payload, undefined);

				expect(publisherChannel.publish).toHaveBeenCalledOnce();
				publisherChannel.publish.mockClear();

				await expect(
					adapter.publish(OrderCreated.binding, { id: "éé" }, undefined),
				).rejects.toMatchObject({
					constructor: RABBIT_ERRORS.MessageTooLargeError,
					sizeBytes: size + 2,
					maxMessageSizeBytes: size,
				});
				expect(publisherChannel.publish).not.toHaveBeenCalled();
			});

			it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
				"rejects timeout %s before setup",
				async (timeout) => {
					const { adapter, publisherChannel } = fixture;

					await expect(
						adapter.publish(OrderCreated.binding, {}, { timeout }),
					).rejects.toBeInstanceOf(
						RABBIT_ERRORS.InvalidRabbitPublishTimeoutError,
					);
					expect(publisherChannel.addSetup).not.toHaveBeenCalled();
				},
			);
		});

		describe("timeouts and confirms", () => {
			it.each([
				// No timeout supplied: blocked setup expires at the built-in default.
				{ configured: undefined, timeout: undefined, deadline: 10_000 },
				// The adapter's configured timeout replaces the built-in default.
				{ configured: 80, timeout: undefined, deadline: 80 },
				// The per-call timeout wins, so blocked setup expires at 20 ms, not 80 ms.
				{ configured: 80, timeout: 20, deadline: 20 },
			])(
				"bounds topology setup using $deadline ms",
				async ({ configured, timeout, deadline }) => {
					await fixture.adapter.close();

					fixture = createRabbitAdapterFixture({
						onError,
						publishTimeoutMs: configured,
					});
					const { adapter, publisherChannel } = fixture;

					vi.useFakeTimers();
					const gate = deferred<Replies.AssertQueue>();
					publisherChannel.assertQueue.mockReturnValueOnce(gate.promise);

					const publication = adapter.publish(
						QueuedOrder.binding,
						{},
						{ timeout },
					);

					const rejected = expect(publication).rejects.toBeInstanceOf(
						RABBIT_ERRORS.RabbitPublishTimeoutError,
					);
					await vi.advanceTimersByTimeAsync(deadline);
					await rejected;
					gate.resolve({
						queue: "billing.orders",
						messageCount: 0,
						consumerCount: 0,
					});
					await vi.advanceTimersByTimeAsync(0);
					expect(publisherChannel.publish).not.toHaveBeenCalled();
				},
			);

			it("subtracts topology setup time from the driver confirmation deadline", async () => {
				const { adapter, publisherChannel } = fixture;

				vi.useFakeTimers();
				const gate = deferred<Replies.AssertExchange>();
				publisherChannel.assertExchange.mockReturnValueOnce(gate.promise);

				const publication = adapter.publish(
					OrderCreated.binding,
					{},
					{ timeout: 100 },
				);

				await vi.advanceTimersByTimeAsync(40);
				gate.resolve({ exchange: "orders" });
				await publication;

				expect(publisherChannel.publish).toHaveBeenCalledWith(
					"orders",
					"order.created",
					expect.any(Buffer),
					expect.objectContaining({ timeout: 60 }),
				);
			});

			it("rejects a mandatory publication when broker confirmation fails", async () => {
				const { adapter, publisherChannel } = fixture;

				const error = new Error("confirm timeout or nack");
				publisherChannel.publish.mockRejectedValueOnce(error);
				await expect(
					adapter.publish(OrderCreated.binding, {}, undefined),
				).rejects.toBe(error);
			});

			it("rejects a mandatory return even when the driver confirms the publication", async () => {
				const { adapter, publisherChannel } = fixture;

				publisherChannel.publish.mockImplementationOnce(
					async (exchange, routingKey, content, options) => {
						publisherChannel.emit("return", {
							content,
							fields: { exchange, routingKey },
							properties: { headers: options?.headers },
						});

						return true;
					},
				);

				await expect(
					adapter.publish(OrderCreated.binding, {}, undefined),
				).rejects.toMatchObject({
					constructor: RABBIT_ERRORS.RabbitUnroutableMessageError,
					exchange: "orders",
					routingKey: "order.created",
				});
			});

			it("correlates concurrent returns independently of caller message IDs and ignores late returns", async () => {
				const { adapter, publisherChannel } = fixture;

				const firstConfirm = deferred<boolean>();
				const secondConfirm = deferred<boolean>();

				publisherChannel.publish
					.mockReturnValueOnce(firstConfirm.promise)
					.mockReturnValueOnce(secondConfirm.promise);

				const first = adapter.publish(
					OrderCreated.binding,
					{ id: "1" },
					{ messageId: "shared" },
				);
				const second = adapter.publish(
					OrderCreated.binding,
					{ id: "2" },
					{ messageId: "shared" },
				);

				const rejected = expect(second).rejects.toBeInstanceOf(
					RABBIT_ERRORS.RabbitUnroutableMessageError,
				);
				await vi.waitFor(() =>
					expect(publisherChannel.publish).toHaveBeenCalledTimes(2),
				);

				const firstHeaders = required(publisherChannel.publish.mock.calls[0])[3]
					?.headers;
				const secondHeaders = required(
					publisherChannel.publish.mock.calls[1],
				)[3]?.headers;

				expect(firstHeaders).not.toEqual(secondHeaders);

				const returned = {
					fields: { exchange: "orders", routingKey: "order.created" },
					properties: { headers: secondHeaders },
				};
				publisherChannel.emit("return", returned);

				await rejected;
				firstConfirm.resolve(true);
				secondConfirm.resolve(true);
				await first; // proves first if OK

				// proves next publish calls are independent
				publisherChannel.publish.mockImplementationOnce(async () => {
					publisherChannel.emit("return", returned);
					publisherChannel.emit("return", { fields: {}, properties: {} });
					return true;
				});
				await expect(
					adapter.publish(OrderCreated.binding, {}, undefined),
				).resolves.toBeUndefined();
			});
		});
	});

	describe("subscribe", () => {
		it("creates an independent channel for each subscription", async () => {
			const { adapter, consumerChannels } = fixture;

			const orders = vi.fn(async () => {});
			const payments = vi.fn(async () => {});

			adapter.subscribe(
				{ bindings: [OrderCreated.binding] },
				{ queueName: "orders.consumer" },
				orders,
			);
			adapter.subscribe(
				{ bindings: [PaymentReceived.binding] },
				{ queueName: "payments.consumer" },
				payments,
			);

			await adapter.ready?.();

			expect(consumerChannels).toHaveLength(2);

			const ordersChannel = required(consumerChannels[0]);
			const paymentsChannel = required(consumerChannels[1]);
			expect(ordersChannel).not.toBe(paymentsChannel);
			expect(ordersChannel.prefetch).toHaveBeenCalledWith(0);
			expect(ordersChannel.consume).toHaveBeenCalledWith(
				"orders.consumer",
				expect.any(Function),
				{ noAck: false },
			);
			expect(paymentsChannel.consume).toHaveBeenCalledWith(
				"payments.consumer",
				expect.any(Function),
				{ noAck: false },
			);

			const message = createIncomingMessage();
			required(ordersChannel.consume.mock.calls[0])[1](message);

			await vi.waitFor(() =>
				expect(ordersChannel.ack).toHaveBeenCalledWith(message),
			);
			expect(orders).toHaveBeenCalledOnce();
			expect(payments).not.toHaveBeenCalled();
			expect(paymentsChannel.ack).not.toHaveBeenCalled();
		});

		it("creates one non-confirm consumer across exchanges and passes native options without auto-ack", async () => {
			const { adapter, connection, consumerChannels } = fixture;

			const handler = vi.fn(async () => {});
			adapter.subscribe(
				{ bindings: [OrderCreated.binding, PaymentReceived.binding] },
				{
					queueName: "billing",
					prefetch: 5,
					queueOptions: { durable: false, deadLetterExchange: "dead" },
					bindingArguments: { region: "eu" },
					consumeOptions: {
						exclusive: true,
						consumerTag: "billing-consumer",
						noAck: true,
					},
				},
				handler,
			);

			await adapter.ready?.();
			// first call is publisher, second is our subscribe
			expect(connection.createChannel).toHaveBeenNthCalledWith(2, {
				confirm: false,
			});

			const consumerChannel = required(consumerChannels[0]);

			expect(consumerChannel.assertExchange).toHaveBeenCalledTimes(2);
			expect(consumerChannel.assertQueue).toHaveBeenCalledExactlyOnceWith(
				"billing",
				{ durable: false, deadLetterExchange: "dead" },
			);
			expect(consumerChannel.bindQueue).toHaveBeenCalledWith(
				"billing",
				"orders",
				"order.created",
				{ region: "eu" },
			);
			expect(consumerChannel.bindQueue).toHaveBeenCalledWith(
				"billing",
				"payments",
				"payment.received",
				{ region: "eu" },
			);
			expect(consumerChannel.prefetch).toHaveBeenCalledWith(5);
			expect(consumerChannel.consume).toHaveBeenCalledExactlyOnceWith(
				"billing",
				expect.any(Function),
				{ exclusive: true, consumerTag: "billing-consumer", noAck: false },
			);
			const message = createIncomingMessage(
				'{"id":"paid"}',
				PaymentReceived.binding,
			);
			required(consumerChannel.consume.mock.calls[0])[1](message);
			await vi.waitFor(() =>
				expect(consumerChannel.ack).toHaveBeenCalledWith(message),
			);
			expect(handler).toHaveBeenCalledExactlyOnceWith({
				payload: { id: "paid" },
				handlerPayload: { id: "paid" },
				context: { message, channel: consumerChannel },
				binding: PaymentReceived.binding,
			});
		});

		it("inherits message-owned topology and allows consumer settings", async () => {
			const { adapter, consumerChannels } = fixture;
			const queue = {
				name: "billing.orders",
				options: { durable: false, deadLetterExchange: "dead" },
				bindingArguments: { region: "eu" },
			};
			const bindings = [QueuedOrder.binding, QueuedCancellation.binding].map(
				(binding) => ({ ...binding, queue }),
			);
			adapter.subscribe(
				{ bindings },
				{
					prefetch: 0,
				},
				async () => {},
			);
			await adapter.ready?.();

			const consumerChannel = required(consumerChannels[0]);
			expect(consumerChannel.assertQueue).toHaveBeenCalledExactlyOnceWith(
				"billing.orders",
				{ durable: false, deadLetterExchange: "dead" },
			);
			expect(consumerChannel.bindQueue).toHaveBeenCalledTimes(2);
			expect(consumerChannel.bindQueue).toHaveBeenCalledWith(
				"billing.orders",
				"orders",
				"orders.queued",
				{ region: "eu" },
			);
			expect(consumerChannel.consume).toHaveBeenCalledOnce();
			expect(consumerChannel.prefetch).toHaveBeenCalledWith(0);
		});

		it.each(["fanout", "headers"] as const)(
			"accepts a different delivery routing key for %s exchanges",
			async (type) => {
				const { adapter, consumerChannels } = fixture;

				const binding = {
					...OrderCreated.binding,
					exchange: { name: "events", type },
					routingKey: "",
				};
				const handler = vi.fn(async () => {});
				adapter.subscribe(
					{ bindings: [binding] },
					{ queueName: "billing" },
					handler,
				);
				await adapter.ready?.();

				const message = createIncomingMessage("{}", binding);
				// RabbitMQ delivers this despite the binding's empty key; this exchange type ignores routing keys.
				message.fields.routingKey = "anything";
				const consumerChannel = required(consumerChannels[0]);
				const consume = required(consumerChannel.consume.mock.calls[0])[1];
				consume(message);

				await vi.waitFor(() =>
					expect(handler).toHaveBeenCalledWith(
						expect.objectContaining({ binding }),
					),
				);
			},
		);

		describe("validation", () => {
			it.each([
				{ target: {}, error: RABBIT_ERRORS.InvalidRabbitBindingError },
				{ target: { bindings: [] }, error: ERRORS.EmptyMessageListError },
				{
					target: { bindings: "wrong" },
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
				{
					target: { native: undefined },
					error: RABBIT_ERRORS.InvalidRabbitNativeSubscriptionError,
				},
				{
					target: { bindings: [OrderCreated.binding], native: {} },
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
				{
					target: { bindings: [{ transport: "kafka" }] },
					error: RABBIT_ERRORS.InvalidRabbitBindingError,
				},
			])(
				"rejects malformed targets before creating a channel: %j",
				({ target, error }) => {
					const { adapter, connection } = fixture;

					expect(() =>
						adapter.subscribe(
							target as never,
							{ queueName: "billing" },
							async () => {},
						),
					).toThrow(error);
					expect(connection.createChannel).toHaveBeenCalledTimes(1);
				},
			);

			it.each([
				{
					options: undefined,
					error: RABBIT_ERRORS.RabbitQueueNameRequiredError,
				},
				{ options: {}, error: RABBIT_ERRORS.RabbitQueueNameRequiredError },
				{
					options: { queueName: "" },
					error: RABBIT_ERRORS.RabbitQueueNameRequiredError,
				},
				{
					options: { queueName: "billing", ackMode: "auto" },
					error: RABBIT_ERRORS.InvalidRabbitAckModeError,
				},
				...[-1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY].map(
					(prefetch) => ({
						options: { queueName: "billing", prefetch },
						error: RABBIT_ERRORS.InvalidRabbitPrefetchError,
					}),
				),
			])(
				"rejects invalid options without reserving a queue: %j",
				({ options, error }) => {
					const { adapter, connection } = fixture;

					expect(() =>
						adapter.subscribe(
							{ bindings: [OrderCreated.binding] },
							options,
							async () => {},
						),
					).toThrow(error);
					expect(connection.createChannel).toHaveBeenCalledTimes(1);
					expect(() =>
						adapter.subscribe(
							{ bindings: [OrderCreated.binding] },
							{ queueName: "billing" },
							async () => {},
						),
					).not.toThrow();
				},
			);

			it.each([
				{ queueName: "billing.orders" },
				{ queueName: "another.queue" },
				{ queueOptions: {} },
				{ queueOptions: { durable: true } },
				{ queueOptions: { durable: false } },
				{ bindingArguments: {} },
				{ bindingArguments: { region: "eu" } },
			])(
				"rejects consumer topology options for message-owned queues: %j",
				async (options) => {
					expect(() =>
						fixture.adapter.subscribe(
							{ bindings: [QueuedOrder.binding] },
							options,
							async () => {},
						),
					).toThrow(RABBIT_ERRORS.RabbitMessageQueueOverrideError);
				},
			);

			it.each([
				{
					bindings: [
						OrderCreated.binding,
						{ ...OrderCreated.binding, type: "different" },
					],
					options: { queueName: "billing" },
					error: RABBIT_ERRORS.AmbiguousRabbitBindingsError,
				},
				{
					bindings: [QueuedOrder.binding, OrderCreated.binding],
					options: {},
					error: RABBIT_ERRORS.RabbitMessageQueueOwnershipError,
				},
				{
					bindings: [
						QueuedOrder.binding,
						{ ...QueuedCancellation.binding, queue: "another.queue" },
					],
					options: {},
					error: RABBIT_ERRORS.RabbitMessageQueueConflictError,
				},
			])(
				"rejects incompatible contracts or queue ownership: %#",
				({ bindings, options, error }) => {
					const { adapter } = fixture;

					expect(() =>
						adapter.subscribe({ bindings }, options, async () => {}),
					).toThrow(error);
				},
			);

			it("rejects duplicate queues across inherited and explicit ownership", () => {
				const { adapter, connection } = fixture;

				adapter.subscribe(
					{ bindings: [QueuedOrder.binding] },
					{},
					async () => {},
				);
				expect(() =>
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing.orders" },
						async () => {},
					),
				).toThrow(RABBIT_ERRORS.DuplicateRabbitConsumerQueueError);
				expect(connection.createChannel).toHaveBeenCalledTimes(2);
			});
		});

		describe("delivery and acknowledgement", () => {
			it("acks only after the handler resolves", async () => {
				const { adapter, consumerChannels } = fixture;

				const gate = deferred<void>();
				const handler = vi.fn(() => gate.promise);
				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					handler,
				);
				await adapter.ready?.();
				const message = createIncomingMessage();
				const consumerChannel = required(consumerChannels[0]);
				required(consumerChannel.consume.mock.calls[0])[1](message);
				try {
					expect(handler).toHaveBeenCalledOnce();
					expect(consumerChannel.ack).not.toHaveBeenCalled();
				} finally {
					gate.resolve();
				}
				await vi.waitFor(() =>
					expect(consumerChannel.ack).toHaveBeenCalledExactlyOnceWith(message),
				);
			});

			it.each([false, true])(
				"nacks handler failures with requeue=%s",
				async (requeueOnError) => {
					const { adapter, consumerChannels } = fixture;

					const error = new Error("handler failed");
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing", requeueOnError },
						async () => {
							throw error;
						},
					);
					await adapter.ready?.();
					const message = createIncomingMessage();
					const consumerChannel = required(consumerChannels[0]);
					required(consumerChannel.consume.mock.calls[0])[1](message);
					await vi.waitFor(() =>
						expect(consumerChannel.nack).toHaveBeenCalledExactlyOnceWith(
							message,
							false,
							requeueOnError,
						),
					);
					expect(consumerChannel.ack).not.toHaveBeenCalled();
					expect(onError).toHaveBeenCalledWith(error);
				},
			);

			it.each(["onSuccess", "manual"])(
				"rejects malformed JSON and unknown routes before a %s handler",
				async (ackMode) => {
					const { adapter, consumerChannels } = fixture;

					const handler = vi.fn(async () => {});
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing", ackMode },
						handler,
					);
					await adapter.ready?.();

					const consumerChannel = required(consumerChannels[0]);
					const consume = required(consumerChannel.consume.mock.calls[0])[1];
					const malformed = createIncomingMessage("not JSON");
					const unknown = createIncomingMessage();
					unknown.fields.routingKey = "unknown";
					consume(malformed);
					consume(unknown);

					await vi.waitFor(() =>
						expect(consumerChannel.nack).toHaveBeenCalledTimes(2),
					);
					expect(consumerChannel.nack).toHaveBeenCalledWith(
						malformed,
						false,
						false,
					);
					expect(consumerChannel.nack).toHaveBeenCalledWith(
						unknown,
						false,
						false,
					);
					expect(handler).not.toHaveBeenCalled();
				},
			);

			it("checks incoming byte size before parsing and never requeues oversized messages", async () => {
				await fixture.adapter.close();

				fixture = createRabbitAdapterFixture(
					{ onError },
					{ maxMessageSizeBytes: 4 },
				);
				const { adapter, consumerChannels } = fixture;

				const handler = vi.fn(async () => {});
				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing", requeueOnError: true },
					handler,
				);
				await adapter.ready?.();

				const consumerChannel = required(consumerChannels[0]);
				const consume = required(consumerChannel.consume.mock.calls[0])[1];
				const accepted = createIncomingMessage('"é"');
				const oversized = createIncomingMessage("not JSON");
				consume(accepted);
				consume(oversized);
				await vi.waitFor(() =>
					expect(consumerChannel.ack).toHaveBeenCalledWith(accepted),
				);
				expect(consumerChannel.nack).toHaveBeenCalledWith(
					oversized,
					false,
					false,
				);
				expect(onError).toHaveBeenCalledWith(
					expect.objectContaining({
						constructor: RABBIT_ERRORS.MessageTooLargeError,
						sizeBytes: 8,
					}),
				);
				expect(handler).toHaveBeenCalledOnce();
			});

			it.each([false, true])(
				"does not settle a manual delivery when the handler does not acknowledge, fails=%s",
				async (fails) => {
					const { adapter, consumerChannels } = fixture;

					const error = new Error("manual handler failed");
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing", ackMode: "manual", requeueOnError: true },
						async () => {
							if (fails) throw error;
						},
					);
					await adapter.ready?.();

					const consumerChannel = required(consumerChannels[0]);
					required(consumerChannel.consume.mock.calls[0])[1](
						createIncomingMessage(),
					);

					await adapter.stop();

					expect(consumerChannel.ack).not.toHaveBeenCalled();
					expect(consumerChannel.nack).not.toHaveBeenCalled();
					if (fails) expect(onError).toHaveBeenCalledWith(error);
				},
			);

			it.each([false, true])(
				"leaves settlement to a manual handler, throws=%s",
				async (fails) => {
					const { adapter, consumerChannels } = fixture;

					const error = new Error("after ack");
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing", ackMode: "manual", requeueOnError: true },
						async ({ context }) => {
							const { channel, message } = context as RabbitContext;
							channel.ack(message);

							if (fails) throw error;
						},
					);

					await adapter.ready?.();
					const consumerChannel = required(consumerChannels[0]);
					required(consumerChannel.consume.mock.calls[0])[1](
						createIncomingMessage(),
					);

					await adapter.stop();

					expect(consumerChannel.ack).toHaveBeenCalledOnce();
					if (fails) expect(onError).toHaveBeenCalledWith(error);
				},
			);

			it.each([false, true])(
				"rejects validation errors even in manual mode, requeue=%s",
				async (requeueOnError) => {
					const { adapter, consumerChannels } = fixture;

					const error = new Error("invalid payload");
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing", ackMode: "manual", requeueOnError },
						async () => {
							throw new ERRORS.MessageValidationError(error);
						},
					);
					await adapter.ready?.();

					const message = createIncomingMessage();
					const consumerChannel = required(consumerChannels[0]);
					required(consumerChannel.consume.mock.calls[0])[1](message);
					await vi.waitFor(() =>
						expect(consumerChannel.nack).toHaveBeenCalledWith(
							message,
							false,
							requeueOnError,
						),
					);
					expect(onError).toHaveBeenCalledWith(error);
				},
			);

			it("reports settlement errors as well as the original handler error", async () => {
				const { adapter, connection } = fixture;

				const handlerError = new Error("handler failed");
				const nackError = new Error("channel closed");

				const consumerChannel = createChannelMock();
				connection.createChannel.mockReturnValueOnce(consumerChannel);
				consumerChannel.nack.mockImplementationOnce(() => {
					throw nackError;
				});

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {
						throw handlerError;
					},
				);

				await adapter.ready?.();

				required(consumerChannel.consume.mock.calls[0])[1](
					createIncomingMessage(),
				);
				await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(nackError));
				expect(onError).toHaveBeenCalledWith(handlerError);
			});
		});

		describe("readiness and recovery", () => {
			it.each(["publisher", "consumer"] as const)(
				"waits for both publisher and consumer readiness when %s finishes first",
				async (first) => {
					const { adapter, connection, publisherChannel } = fixture;

					const connected = deferred<void>();
					const consuming = deferred<{ consumerTag: string }>();

					publisherChannel.waitForConnect.mockReturnValueOnce(
						connected.promise,
					);
					const consumerChannel = createChannelMock();
					connection.createChannel.mockReturnValueOnce(consumerChannel);
					consumerChannel.consume.mockReturnValueOnce(consuming.promise);

					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing" },
						async () => {},
					);

					let ready = false;
					const waiting = required(adapter.ready?.()).then(() => {
						ready = true;
					});

					await vi.waitFor(() =>
						expect(consumerChannel.consume).toHaveBeenCalledOnce(),
					);

					if (first === "publisher") connected.resolve();
					else consuming.resolve({ consumerTag: "consumer" });

					await setImmediate();
					expect(ready).toBe(false);

					if (first === "publisher")
						consuming.resolve({ consumerTag: "consumer" });
					else connected.resolve();

					await waiting;
					expect(ready).toBe(true);
				},
			);

			it("does not confuse offline setup registration with readiness", async () => {
				const { adapter, connection } = fixture;

				const consumerChannel = createChannelMock();
				connection.createChannel.mockReturnValueOnce(consumerChannel);
				consumerChannel.addSetup.mockResolvedValue(undefined);

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				let ready = false;
				const waiting = required(adapter.ready?.()).then(() => {
					ready = true;
				});

				await required(consumerChannel.addSetup.mock.results[0]).value;
				expect(ready).toBe(false);
				expect(consumerChannel.consume).not.toHaveBeenCalled();
				await Promise.all(
					consumerChannel.addSetup.mock.calls.map(([setup]) =>
						setup(consumerChannel as unknown as ConfirmChannel, () => {}),
					),
				);
				await waiting;

				expect(consumerChannel.consume).toHaveBeenCalledOnce();
				expect(ready).toBe(true);
			});

			it("reports asynchronous setup errors and retains them for readiness", async () => {
				const { adapter, connection } = fixture;

				const error = new Error("queue conflict");
				const consumerChannel = createChannelMock();
				connection.createChannel.mockReturnValueOnce(consumerChannel);
				consumerChannel.assertQueue.mockRejectedValueOnce(error);

				expect(() =>
					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing" },
						async () => {},
					),
				).not.toThrow();

				await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
				await expect(adapter.ready?.()).rejects.toBe(error);
			});

			it("rejects readiness when an offline consumer emits an error", async () => {
				const { adapter, connection } = fixture;

				const consumerChannel = createChannelMock();
				connection.createChannel.mockReturnValueOnce(consumerChannel);
				consumerChannel.addSetup.mockImplementation(async () => {});

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				const error = new Error("offline setup failed");
				consumerChannel.emit("error", error);
				await expect(adapter.ready?.()).rejects.toBe(error);
				expect(onError).toHaveBeenCalledWith(error);
			});

			it("restores topology after cancellation and ignores repeated stale notifications", async () => {
				const { adapter, consumerChannels } = fixture;

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await adapter.ready?.();

				const consumerChannel = required(consumerChannels[0]);
				consumerChannel.consume.mockResolvedValueOnce({
					consumerTag: "replacement",
				});
				const cancelled = required(consumerChannel.consume.mock.calls[0])[1];
				cancelled(null);
				cancelled(null);
				await vi.waitFor(
					() => expect(consumerChannel.consume).toHaveBeenCalledTimes(2), // init + first null
				);
				cancelled(null);
				expect(consumerChannel.assertQueue).toHaveBeenCalledTimes(2);
				expect(consumerChannel.bindQueue).toHaveBeenCalledTimes(2);
				expect(consumerChannel.addSetup).toHaveBeenCalledOnce();
				expect(onError).toHaveBeenCalledExactlyOnceWith(
					expect.any(RABBIT_ERRORS.RabbitConsumerCancelledError),
				);
				await adapter.stop();
				expect(consumerChannel.cancel).toHaveBeenCalledWith("replacement");
			});

			it("reports cancellation recovery failures", async () => {
				const { adapter, consumerChannels } = fixture;

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await adapter.ready?.();

				const error = new Error("recovery failed");
				const consumerChannel = required(consumerChannels[0]);
				consumerChannel.assertQueue.mockRejectedValueOnce(error);
				required(consumerChannel.consume.mock.calls[0])[1](null);

				await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(error));
				expect(consumerChannel.consume).toHaveBeenCalledOnce();
			});

			it("ignores old-channel cancellations and keeps acknowledgements on the delivery channel", async () => {
				const { adapter, consumerChannels } = fixture;

				const gate = deferred<void>();

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					() => gate.promise,
				);

				await adapter.ready?.();

				const consumerChannel = required(consumerChannels[0]);
				const consume = required(consumerChannel.consume.mock.calls[0])[1];
				const message = createIncomingMessage();
				consume(message);

				const reconnected = createChannelMock();
				reconnected.consume.mockResolvedValueOnce({
					consumerTag: "replacement-consumer",
				});
				await Promise.all(
					consumerChannel.addSetup.mock.calls.map(([setup]) =>
						setup(reconnected as unknown as ConfirmChannel, () => {}),
					),
				);
				consume(null);

				gate.resolve();
				await adapter.stop();

				expect(reconnected.consume).toHaveBeenCalledOnce();
				expect(consumerChannel.ack).toHaveBeenCalledWith(message);
				expect(reconnected.ack).not.toHaveBeenCalled();
				expect(reconnected.cancel).toHaveBeenCalledWith("replacement-consumer");
				expect(onError).not.toHaveBeenCalled();
			});

			it("does not start a stale recovery consumer when reconnection wins a setup race", async () => {
				const { adapter, consumerChannels } = fixture;

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await adapter.ready?.();

				const gate = deferred<Replies.AssertQueue>();
				const consumerChannel = required(consumerChannels[0]);
				consumerChannel.assertQueue.mockReturnValueOnce(gate.promise);

				required(consumerChannel.consume.mock.calls[0])[1](null);

				const reconnected = createChannelMock();
				await Promise.all(
					consumerChannel.addSetup.mock.calls.map(([setup]) =>
						setup(reconnected as unknown as ConfirmChannel, () => {}),
					),
				);
				gate.resolve({
					queue: "billing.orders",
					messageCount: 0,
					consumerCount: 0,
				});
				await vi.waitFor(() =>
					expect(consumerChannel.prefetch).toHaveBeenCalledTimes(2),
				);
				expect(consumerChannel.consume).toHaveBeenCalledOnce();
				expect(reconnected.consume).toHaveBeenCalledOnce();
			});
		});
	});

	describe("lifecycle", () => {
		describe("stop", () => {
			it("cancels once, drains active handlers, and leaves publishing available", async () => {
				const { adapter, publisherChannel, consumerChannels } = fixture;

				const gate = deferred<void>();

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					() => gate.promise,
				);

				await adapter.ready?.();

				const message = createIncomingMessage();
				const consumerChannel = required(consumerChannels[0]);
				required(consumerChannel.consume.mock.calls[0])[1](message);

				let stopped = false;
				const stopping = adapter.stop();
				void stopping.then(() => {
					stopped = true;
				});

				try {
					expect(adapter.stop()).toBe(stopping);
					await adapter.publish(OrderCreated.binding, {}, undefined);
					expect(stopped).toBe(false);
					expect(consumerChannel.cancel).toHaveBeenCalledExactlyOnceWith(
						"consumer",
					);
					expect(consumerChannel.close).not.toHaveBeenCalled();
					expect(publisherChannel.close).not.toHaveBeenCalled();
				} finally {
					gate.resolve();
					await stopping;
				}
				expect(consumerChannel.ack).toHaveBeenCalledWith(message);
			});

			it("requeues late deliveries and does not recover or restart consumers", async () => {
				const { adapter, consumerChannels } = fixture;

				const handler = vi.fn(async () => {});
				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					handler,
				);

				await adapter.ready?.();
				await adapter.stop();

				const consumerChannel = required(consumerChannels[0]);
				const consume = required(consumerChannel.consume.mock.calls[0])[1];
				const message = createIncomingMessage();
				// Simulate a late delivery after stop: requeue it instead of invoking the handler.
				consume(message);
				consume(null);

				const reconnected = createChannelMock();
				await Promise.all(
					consumerChannel.addSetup.mock.calls.map(([setup]) =>
						setup(reconnected as unknown as ConfirmChannel, () => {}),
					),
				);
				// Requeue only this late message so another consumer can handle it.
				expect(consumerChannel.nack).toHaveBeenCalledExactlyOnceWith(
					message,
					false,
					true,
				);
				expect(handler).not.toHaveBeenCalled();
				expect(reconnected.consume).not.toHaveBeenCalled();
				expect(consumerChannel.consume).toHaveBeenCalledOnce();
				await expect(adapter.ready?.()).rejects.toBeInstanceOf(
					ERRORS.MessagingNotRunningError,
				);
			});

			it("cancels a consumer whose registration completes after stop", async () => {
				const { adapter, connection } = fixture;

				const consuming = deferred<{ consumerTag: string }>();

				const consumerChannel = createChannelMock();
				connection.createChannel.mockReturnValueOnce(consumerChannel);
				consumerChannel.consume.mockReturnValueOnce(consuming.promise);

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await vi.waitFor(() =>
					expect(consumerChannel.consume).toHaveBeenCalledOnce(),
				);
				await adapter.stop();
				consuming.resolve({ consumerTag: "late-consumer" });
				await vi.waitFor(() =>
					expect(consumerChannel.cancel).toHaveBeenCalledWith("late-consumer"),
				);
			});

			it("reports cancellation failure without preventing drain", async () => {
				const { adapter, consumerChannels } = fixture;

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await adapter.ready?.();

				const error = new Error("cancel failed");
				const consumerChannel = required(consumerChannels[0]);
				consumerChannel.cancel.mockRejectedValueOnce(error);

				await expect(adapter.stop()).resolves.toBeUndefined();
				expect(onError).toHaveBeenCalledWith(error);
			});
		});

		describe("close", () => {
			it("closes every channel before closing the connection, without requiring stop", async () => {
				const { adapter, connection, publisherChannel, consumerChannels } =
					fixture;

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await adapter.ready?.();
				await adapter.close();

				const consumerChannel = required(consumerChannels[0]);

				expect(publisherChannel.close).toHaveBeenCalledOnce();
				expect(consumerChannel.close).toHaveBeenCalledOnce();
				expect(connection.close).toHaveBeenCalledOnce();
				expect(consumerChannel.close).toHaveBeenCalledBefore(connection.close);
				expect(publisherChannel.close).toHaveBeenCalledBefore(connection.close);
			});

			it.each([false, true])(
				"does not settle an in-flight delivery after close, handler fails=%s",
				async (fails) => {
					const { adapter, consumerChannels } = fixture;

					const gate = deferred<void>();
					const error = new Error("late handler failure");

					adapter.subscribe(
						{ bindings: [OrderCreated.binding] },
						{ queueName: "billing" },
						async () => {
							await gate.promise;
							if (fails) throw error;
						},
					);

					await adapter.ready?.();

					const consumerChannel = required(consumerChannels[0]);
					const consume = required(consumerChannel.consume.mock.calls[0])[1];
					consume(createIncomingMessage());

					await adapter.close();

					consume(createIncomingMessage());

					gate.resolve();
					await adapter.stop();
					expect(consumerChannel.ack).not.toHaveBeenCalled();
					expect(consumerChannel.nack).not.toHaveBeenCalled();
					if (fails) expect(onError).toHaveBeenCalledWith(error);
				},
			);

			it("attempts every cleanup and aggregates channel and connection failures", async () => {
				const { adapter, connection, publisherChannel, consumerChannels } =
					fixture;

				adapter.subscribe(
					{ bindings: [OrderCreated.binding] },
					{ queueName: "billing" },
					async () => {},
				);

				await adapter.ready?.();

				const errors = [
					new Error("publisher"),
					new Error("consumer"),
					new Error("connection"),
				];
				publisherChannel.close.mockRejectedValueOnce(errors[0]);
				const consumerChannel = required(consumerChannels[0]);
				consumerChannel.close.mockRejectedValueOnce(errors[1]);
				connection.close.mockRejectedValueOnce(errors[2]);

				await expect(adapter.close()).rejects.toMatchObject({
					constructor: RABBIT_ERRORS.RabbitCleanupError,
					errors,
				});
				expect(publisherChannel.close).toHaveBeenCalledOnce();
				expect(consumerChannel.close).toHaveBeenCalledOnce();
				expect(connection.close).toHaveBeenCalledOnce();
			});
		});
	});
});

describe("RabbitMQ message definitions", () => {
	it.each(["direct", "topic"] as const)(
		"requires an explicit routing key for %s messages",
		(type) => {
			const Exchange = defineRabbitExchange({ name: "events", type });

			expect(Object.isFrozen(Exchange)).toBe(true);
			expect(
				() =>
					Exchange.defineMessage({ type: "metadata" } as never)<{ id: string }>,
			).toThrow(RABBIT_ERRORS.InvalidRabbitRoutingKeyError);
			class EmptyKey extends Exchange.defineMessage({
				routingKey: "",
			})<{ id: string }> {}
			expect(EmptyKey.binding.routingKey).toBe("");
		},
	);

	it.each(["fanout", "headers"] as const)(
		"defaults omitted routing keys to empty for %s, independently of type metadata",
		(type) => {
			const Exchange = defineRabbitExchange({ name: "events", type });

			class WithoutType extends Exchange.defineMessage({})<{ id: string }> {}
			class WithType extends Exchange.defineMessage({
				type: "metadata",
			})<{ id: string }> {}

			expect(WithoutType.binding.routingKey).toBe("");
			expect(WithType.binding.routingKey).toBe("");
			expect(WithType.binding.type).toBe("metadata");
		},
	);
});
