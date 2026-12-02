import { afterEach, describe, expect, it, vi } from "vitest";
import { type ContextOf, onMessage, type PatternEvent } from "../index.js";
import * as ERRORS from "../lib/errors.js";
import type { MessagingRegistry } from "../lib/messaging-registry.js";
import type { MicroservicesOptions } from "../lib/microservices.module.js";
import { createAppFixture } from "./helpers/create-app.js";
import {
	createMessagingFixture,
	OrderCreated,
	PaymentReceived,
} from "./helpers/microservices-fixture.js";

const { app, closeApps } = createAppFixture();

afterEach(closeApps);

async function createRegistryFixture(
	validate: MicroservicesOptions["validate"],
) {
	const {
		adapter: { adapter },
		MicroservicesModule,
		simulateDelivery,
	} = createMessagingFixture(undefined, { validate });

	const feature = MicroservicesModule({ publishable: {}, consumable: [] });
	const application = app({ imports: [feature] });
	const featureScope = application.importedScopes.get(feature.name)!;
	const registry =
		featureScope.scope.resolve<MessagingRegistry>("messagingRegistry");

	await application.init();

	return { adapter, registry, simulateDelivery };
}

describe("message delivery and validation", () => {
	it("forwards adapter pattern events and validates raw known payloads", async () => {
		const validate = vi.fn();
		const { MicroservicesModule, simulateDelivery } = createMessagingFixture(
			undefined,
			{
				validate,
			},
		);

		const received = vi.fn();
		class Consumer {
			@onMessage(OrderCreated, { queueName: "orders", pattern: "order.#" })
			handle(
				event: PatternEvent<typeof OrderCreated>,
				context: ContextOf<typeof OrderCreated>,
			) {
				received(event, context);
			}
		}
		const application = app({
			imports: [
				MicroservicesModule({ publishable: {}, consumable: [OrderCreated] }),
			],
			controllers: [Consumer],
		});

		await application.init();

		const context = {
			message: {
				fields: { routingKey: "order.created" },
				properties: { type: "order.created" },
			},
		};

		await simulateDelivery({
			payload: { id: "1" },
			handlerPayload: {
				known: true,
				routingKey: "order.created",
				payload: { id: "1" },
			},
			context,
			binding: OrderCreated.binding,
		});

		expect(received).toHaveBeenLastCalledWith(
			{
				known: true,
				routingKey: "order.created",
				payload: { id: "1" },
			},
			context,
		);
		expect(validate).toHaveBeenCalledExactlyOnceWith(OrderCreated, { id: "1" });

		const unknownContext = {};
		await simulateDelivery({
			payload: { reason: "cancelled" },
			handlerPayload: {
				known: false,
				routingKey: "order.cancelled",
				payload: { reason: "cancelled" },
			},
			context: unknownContext,
			binding: undefined,
		});

		expect(received).toHaveBeenLastCalledWith(
			{
				known: false,
				routingKey: "order.cancelled",
				payload: { reason: "cancelled" },
			},
			unknownContext,
		);
		expect(validate).toHaveBeenCalledOnce();

		const validationError = new Error("invalid payload");
		validate.mockRejectedValueOnce(validationError);

		await expect(
			simulateDelivery({
				payload: {},
				handlerPayload: {},
				context,
				binding: OrderCreated.binding,
			}),
		).rejects.toMatchObject({
			constructor: ERRORS.MessageValidationError,
			cause: validationError,
		});
		expect(received).toHaveBeenCalledTimes(2);
	});

	it("skips contract validation for native subscriptions", async () => {
		const validate = vi.fn();
		const { registry, simulateDelivery } =
			await createRegistryFixture(validate);
		const handler = vi.fn();
		await registry.subscribe({
			kind: "native",
			native: {},
			options: {},
			handler,
		});

		await simulateDelivery({
			payload: "raw",
			handlerPayload: "raw",
			context: {},
			binding: OrderCreated.binding,
		});

		expect(handler).toHaveBeenCalledExactlyOnceWith("raw", {});
		expect(validate).not.toHaveBeenCalled();
	});

	it("resolves scoped controllers separately for each delivery", async () => {
		const { MicroservicesModule, simulateDelivery } = createMessagingFixture();

		let nextId = 0;
		const instances: number[] = [];
		class Consumer {
			readonly id = ++nextId;
			@onMessage(OrderCreated, { queueName: "billing" }) handle() {
				instances.push(this.id);
			}
		}
		const application = app({
			imports: [
				MicroservicesModule({ publishable: {}, consumable: [OrderCreated] }),
			],
			controllers: [{ useClass: Consumer, lifetime: "SCOPED" }],
		});

		await application.init();

		await simulateDelivery({
			payload: { id: "1" },
			handlerPayload: { id: "1" },
			context: {},
			binding: OrderCreated.binding,
		});
		await simulateDelivery({
			payload: { id: "2" },
			handlerPayload: { id: "2" },
			context: {},
			binding: OrderCreated.binding,
		});
		expect(instances).toEqual([1, 2]);
	});

	it("validates the selected contract in grouped deliveries", async () => {
		const validate = vi.fn();
		const handler = vi.fn();
		const { registry, simulateDelivery } =
			await createRegistryFixture(validate);

		await registry.subscribe({
			kind: "messages",
			messages: [OrderCreated, PaymentReceived],
			options: { queueName: "billing" },
			handler,
		});

		await simulateDelivery({
			payload: { id: "paid" },
			handlerPayload: { id: "paid" },
			context: {},
			binding: PaymentReceived.binding,
		});

		expect(validate).toHaveBeenCalledExactlyOnceWith(PaymentReceived, {
			id: "paid",
		});
		expect(handler).toHaveBeenCalledExactlyOnceWith({ id: "paid" }, {});
	});
});
