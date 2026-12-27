import { randomUUID } from "node:crypto";
import { connect } from "amqplib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createMicroservicesModuleFactory,
	type MessagingClient,
	onMessage,
	type PatternEvent,
	type PayloadOf,
} from "../../index.js";
import {
	RabbitConsumerCancelledError,
	RabbitUnroutableMessageError,
} from "../../lib/rabbitmq/errors.js";
import { onRabbitExchange, rabbitmq } from "../../lib/rabbitmq/index.js";
import { createAppFixture } from "../helpers/create-app.js";
import {
	OrderCancelled,
	OrderCreated,
	OrdersExchange,
	OrderUpdated,
} from "../helpers/message-fixture.js";

const { app, closeApps } = createAppFixture();

async function createLiveFixture() {
	const queueName = `awilixify-test-${randomUUID()}`;
	const patternQueueName = `${queueName}.pattern`;
	const rawQueueName = `${queueName}.raw`;
	const errors: unknown[] = [];
	const messages = { OrderCreated, OrderCancelled, OrderUpdated };

	const Feature = createMicroservicesModuleFactory({
		adapter: rabbitmq({
			urls: process.env.RABBITMQ_URL ?? "",
			onError: (error) => errors.push(error),
		}),
		waitForReady: true,
	});

	const admin = await connect(process.env.RABBITMQ_URL ?? "");

	try {
		const adminChannel = await admin.createChannel();

		return {
			queueName,
			patternQueueName,
			rawQueueName,
			errors,
			adminChannel,
			createApp(
				controllers: NonNullable<Parameters<typeof app>[0]["controllers"]> = [],
			) {
				const application = app({
					imports: [
						Feature({
							publishable: messages,
							consumable: Object.values(messages),
						}),
					],
					controllers,
				});
				const client =
					application.scope.resolve<MessagingClient<typeof messages>>(
						"rabbitMq",
					);

				return { application, client };
			},
			async consumerCount() {
				const probe = await admin.createChannel();
				// checkQueue also emits an error on a missing queue; polling handles its rejection.
				probe.on("error", () => {});
				try {
					return (await probe.checkQueue(queueName)).consumerCount;
				} finally {
					// A passive check closes its channel while the queue is absent.
					await probe.close().catch(() => {});
				}
			},
			async close() {
				try {
					await closeApps();
					for (const name of [queueName, patternQueueName, rawQueueName])
						await adminChannel.deleteQueue(name);
				} finally {
					await admin.close();
				}
			},
		};
	} catch (error) {
		await admin.close();
		throw error;
	}
}

let fixture: Awaited<ReturnType<typeof createLiveFixture>>;

describe.skipIf(!process.env.RABBITMQ_URL)("RabbitMQ end-to-end", () => {
	beforeEach(async () => {
		fixture = await createLiveFixture();
	});
	afterEach(async () => {
		await fixture?.close();
	});

	it("delivers both contracts through one queue and acknowledges handled messages", async () => {
		const received: unknown[] = [];
		class Consumer {
			@onMessage([OrderCreated, OrderCancelled], {
				queueName: fixture.queueName,
			})
			handle(payload: PayloadOf<typeof OrderCreated | typeof OrderCancelled>) {
				received.push(payload);
			}
		}

		const { application, client } = fixture.createApp([Consumer]);
		await application.init();

		await client.publish(new OrderCreated({ id: "1" }));
		await client.publish(new OrderCancelled({ reason: "expired" }));

		await expect
			.poll(() => received)
			.toEqual([{ id: "1" }, { reason: "expired" }]);
		// Closing the consumer would requeue any delivery left unacknowledged.
		await application.close();

		expect(
			await fixture.adminChannel.checkQueue(fixture.queueName),
		).toMatchObject({
			messageCount: 0,
			consumerCount: 0,
		});
		expect(fixture.errors).toEqual([]);
	}, 15_000);

	it("rejects an unroutable publish without rejecting a concurrent routed publish", async () => {
		const received: unknown[] = [];
		class Consumer {
			@onMessage(OrderCreated, { queueName: fixture.queueName })
			handle(payload: PayloadOf<typeof OrderCreated>) {
				received.push(payload);
			}
		}

		const { application, client } = fixture.createApp([Consumer]);
		await application.init();

		const results = await Promise.allSettled([
			client.publish(new OrderUpdated({ id: "unroutable" })),
			client.publish(new OrderCreated({ id: "routed" })),
		]);

		expect(results).toMatchObject([
			{
				status: "rejected",
				reason: expect.any(RabbitUnroutableMessageError),
			},
			{ status: "fulfilled" },
		]);
		await expect.poll(() => received).toEqual([{ id: "routed" }]);
	}, 15_000);

	it("routes exact, contract-pattern, and exchange-pattern subscriptions independently", async () => {
		const exact: unknown[] = [];
		const patterned: unknown[] = [];
		const raw: unknown[] = [];

		class Consumer {
			@onMessage(OrderCreated, { queueName: fixture.queueName })
			exact(payload: PayloadOf<typeof OrderCreated>) {
				exact.push(payload);
			}

			@onMessage(OrderCreated, {
				queueName: fixture.patternQueueName,
				pattern: "orders.#",
			})
			pattern(event: PatternEvent<typeof OrderCreated>) {
				patterned.push(event);
			}

			@onRabbitExchange(OrdersExchange, {
				queueName: fixture.rawQueueName,
				pattern: "orders.#",
			})
			raw(payload: unknown) {
				raw.push(payload);
			}
		}

		const { application, client } = fixture.createApp([Consumer]);
		await application.init();

		await client.publish(new OrderCreated({ id: "1" }));
		await client.publish(new OrderCancelled({ reason: "expired" }));

		await expect
			.poll(() => ({ exact, patterned, raw }))
			.toEqual({
				exact: [{ id: "1" }],
				patterned: [
					{
						known: true,
						routingKey: OrderCreated.binding.routingKey,
						payload: { id: "1" },
					},
					{
						known: false,
						routingKey: OrderCancelled.binding.routingKey,
						payload: { reason: "expired" },
					},
				],
				raw: [{ id: "1" }, { reason: "expired" }],
			});
		expect(fixture.errors).toEqual([]);
	}, 15_000);

	it("recreates a broker-deleted queue and resumes consumption", async () => {
		const received: unknown[] = [];
		class Consumer {
			@onMessage(OrderCreated, { queueName: fixture.queueName })
			handle(payload: PayloadOf<typeof OrderCreated>) {
				received.push(payload);
			}
		}

		const { application, client } = fixture.createApp([Consumer]);
		await application.init();

		expect(await fixture.consumerCount()).toBe(1);

		await fixture.adminChannel.deleteQueue(fixture.queueName);

		await expect
			.poll(() => fixture.errors)
			.toEqual([expect.any(RabbitConsumerCancelledError)]);
		await expect
			.poll(() => fixture.consumerCount(), { timeout: 10_000 })
			.toBe(1);
		await client.publish(new OrderCreated({ id: "recovered" }));
		await expect.poll(() => received).toEqual([{ id: "recovered" }]);
	}, 15_000);
});
