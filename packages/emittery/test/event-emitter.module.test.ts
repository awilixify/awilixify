import type { Constructor } from "awilix";
import { createModule, DIContext, type ModuleDef, Result } from "awilixify";
import { getConnectionMetadata } from "awilixify/devtools";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	createEventEmitterModuleFactory,
	Event,
	type EventEmitterConfig,
	type EventEmitterOptions,
	EventListenerErrors,
	onEvent,
} from "../index.js";
import type { EventBus } from "../lib/event-bus.js";
import type { EventEmitter } from "../lib/event-emitter.service.js";
import {
	type AppEvent,
	InvalidEventPayloadError,
	OrderCreated,
	PaymentReceived,
	validationOptions,
} from "./fixture.js";

async function createTestEventEmitter<
	const TConfig extends EventEmitterConfig<typeof AppEvent>,
	TValidationError extends Error = never,
>(
	config: TConfig,
	controllers?: Constructor<object>[],
	options: EventEmitterOptions<typeof AppEvent, TValidationError> = {},
) {
	const EventsModule = createEventEmitterModuleFactory<
		typeof AppEvent,
		TValidationError
	>(options);
	const events = EventsModule(config);

	type Def = ModuleDef<{ imports: [typeof events] }>;

	const listener = vi.fn<(payload: OrderCreated["payload"]) => void>();
	class Listener {
		@onEvent(OrderCreated)
		onOrder(payload: OrderCreated["payload"]) {
			listener(payload);
		}
	}

	const context = DIContext.create({
		name: "Test",
		imports: [events],
		controllers: controllers ?? [Listener],
	});
	onTestFinished(() => context.close());

	await context.init();

	return {
		emitter: context.scope.resolve<Def["deps"]["eventEmitter"]>("eventEmitter"),
		listener,
	};
}

const orderScope = {
	emittable: { OrderCreated },
	listeners: [OrderCreated],
} as const;

describe("EventEmitter", () => {
	it("exposes registered constructors and emits the payload", async () => {
		const { emitter, listener } = await createTestEventEmitter(orderScope);

		expect(emitter.events).toEqual({ OrderCreated });
		await emitter.emit(new emitter.events.OrderCreated({ id: 1 }));
		expect(listener).toHaveBeenCalledWith({ id: 1 });
	});

	it("rejects events outside the configured scope", async () => {
		const { emitter } = await createTestEventEmitter(orderScope);
		await expect(
			// @ts-expect-error Exercise the runtime scope guard.
			emitter.emit(new PaymentReceived({ paymentId: "p1" })),
		).rejects.toThrow("not emittable");
	});

	it("validates payloads before dispatch", async () => {
		const { emitter, listener } = await createTestEventEmitter(
			orderScope,
			undefined,
			validationOptions,
		);
		await expect(
			// @ts-expect-error Exercise runtime validation.
			emitter.emit(new OrderCreated({ id: "invalid" })),
		).rejects.toThrow(InvalidEventPayloadError);
		expect(listener).not.toHaveBeenCalled();
	});

	it("does not validate schema-bearing events unless configured", async () => {
		const { emitter } = await createTestEventEmitter(orderScope);

		await expect(
			emitter.emit(new OrderCreated({ id: Number.NaN })),
		).resolves.toBeUndefined();
	});

	describe("emitWithResult", () => {
		it("preserves unexpected THROW exceptions from validators", async () => {
			const cause = new Error("custom validation failed");
			const { emitter, listener } = await createTestEventEmitter(
				orderScope,
				undefined,
				{
					validate() {
						throw cause;
					},
				},
			);

			const result = await emitter.emitWithResult(new OrderCreated({ id: 1 }));
			expect(result.ok).toBe(false);
			expect(result.error).toBe(cause);
			expect(listener).not.toHaveBeenCalled();
		});

		it("returns validation errors without dispatch", async () => {
			const { emitter, listener } = await createTestEventEmitter(
				orderScope,
				undefined,
				validationOptions,
			);
			const result = await emitter.emitWithResult(
				new OrderCreated({ id: Number.NaN }),
			);
			expect(result.ok).toBe(false);
			expect(result.error).toBeInstanceOf(InvalidEventPayloadError);
			expect(listener).not.toHaveBeenCalled();
		});

		it("returns success after emission", async () => {
			const { emitter } = await createTestEventEmitter(
				orderScope,
				[],
				validationOptions,
			);
			expect(await emitter.emitWithResult(new OrderCreated({ id: 1 }))).toEqual(
				Result.ok(undefined),
			);
		});

		it("preserves a single listener error in a typed aggregate", async () => {
			const error = new Error("listener failed");
			class Listener {
				@onEvent(OrderCreated)
				onOrder() {
					throw error;
				}
			}
			const { emitter } = await createTestEventEmitter(orderScope, [Listener]);
			const result = await emitter.emitWithResult(new OrderCreated({ id: 1 }));
			expect(result.error).toBeInstanceOf(EventListenerErrors);
			if (result.error instanceof EventListenerErrors) {
				expect(result.error.errors).toEqual([error]);
			}
		});

		it("waits for concurrent listeners and preserves every failure", async () => {
			const first = new Error("first listener failed");
			const second = new Error("second listener failed");
			const success = vi.fn();
			class Listener {
				@onEvent(OrderCreated)
				onFirst() {
					throw first;
				}

				@onEvent(OrderCreated)
				async onSecond() {
					await Promise.resolve();
					throw second;
				}

				@onEvent(OrderCreated)
				onSuccess() {
					success();
				}
			}
			const { emitter } = await createTestEventEmitter(orderScope, [Listener]);

			const result = await emitter.emitWithResult(new OrderCreated({ id: 1 }));

			expect(result.error).toBeInstanceOf(EventListenerErrors);
			if (result.error instanceof EventListenerErrors) {
				expect(result.error.errors).toEqual([first, second]);
				expect(result.error.cause).toBeInstanceOf(AggregateError);
			}
			expect(success).toHaveBeenCalledOnce();

			await expect(
				emitter.emit(new OrderCreated({ id: 1 })),
			).rejects.toMatchObject({
				name: "EventListenerErrors",
				errors: [first, second],
			});
		});
	});

	it("keeps routing stable and distinguishes constructors with the same name", async () => {
		const First = class SameName extends Event<{ id: number }> {};
		const Second = class SameName extends Event<{ id: number }> {};
		const first = vi.fn();
		const second = vi.fn();
		class Listener {
			@onEvent(First)
			onFirst(payload: InstanceType<typeof First>["payload"]) {
				first(payload);
			}

			@onEvent(Second)
			onSecond(payload: InstanceType<typeof Second>["payload"]) {
				second(payload);
			}
		}
		const { emitter } = await createTestEventEmitter(
			{
				emittable: { First, Second },
				listeners: [First, Second],
			},
			[Listener],
		);

		await emitter.emit(new First({ id: 1 }));
		await emitter.emit(new First({ id: 2 }));
		expect(first).toHaveBeenCalledTimes(2);
		expect(second).not.toHaveBeenCalled();
		await emitter.emit(new Second({ id: 3 }));
		expect(second).toHaveBeenCalledExactlyOnceWith({ id: 3 });
		expect(first).toHaveBeenCalledTimes(2);
	});
});

describe("createEventEmitterModuleFactory", () => {
	it("creates an independent bus per application when module definitions are reused", async () => {
		const EventsModule = createEventEmitterModuleFactory();
		const events = EventsModule({
			emittable: { OrderCreated },
			listeners: [OrderCreated],
		});
		const received = vi.fn();
		class Listener {
			@onEvent(OrderCreated)
			onOrder() {
				received();
			}
		}
		const first = DIContext.create({
			name: "First",
			imports: [events],
			controllers: [Listener],
		});
		const second = DIContext.create({
			name: "Second",
			imports: [events],
			controllers: [Listener],
		});

		const firstBus = first.importedScopes
			.get(events.name)
			?.scope.resolve<EventBus>("eventBus");
		const secondBus = second.importedScopes
			.get(events.name)
			?.scope.resolve<EventBus>("eventBus");

		if (!firstBus || !secondBus) throw new Error("Missing event bus");
		expect(firstBus).not.toBe(secondBus);
		expect(firstBus.emittery).not.toBe(secondBus.emittery);
		expect(firstBus.getEventKey(OrderCreated)).not.toBe(
			secondBus.getEventKey(OrderCreated),
		);
		await first.init();
		await second.init();
		try {
			await first.close();
			await second.scope
				.resolve<EventEmitter<{ OrderCreated: typeof OrderCreated }>>(
					"eventEmitter",
				)
				.emit(new OrderCreated({ id: 1 }));
			expect(received).toHaveBeenCalledOnce();
		} finally {
			await second.close();
		}
	});

	it("shares a bus across feature scopes and wires decorated listeners", async () => {
		const EventEmitterModule = createEventEmitterModuleFactory<
			typeof AppEvent,
			InvalidEventPayloadError
		>(validationOptions);
		const publisher = EventEmitterModule({
			emittable: { OrderCreated },
			listeners: [],
		});
		const subscriber = EventEmitterModule({
			emittable: {},
			listeners: [OrderCreated],
		});
		const received = vi.fn();
		class Listener {
			@onEvent(OrderCreated)
			onOrder(payload: { id: number }) {
				received(payload);
			}
		}
		type SubscriberDef = ModuleDef<{ imports: [typeof subscriber] }>;
		const context = DIContext.create({
			name: "App",
			imports: [
				publisher,
				createModule<SubscriberDef>({
					name: "Subscriber",
					imports: [subscriber],
					controllers: [Listener],
				}),
			],
		});
		await context.init();
		try {
			await context.scope
				.resolve<EventEmitter<{ OrderCreated: typeof OrderCreated }>>(
					"eventEmitter",
				)
				.emit(new OrderCreated({ id: 42 }));
			expect(received).toHaveBeenCalledWith({ id: 42 });
		} finally {
			await context.close();
		}
	});

	it("isolates buses created by different factories", async () => {
		const FirstModule = createEventEmitterModuleFactory();
		const SecondModule = createEventEmitterModuleFactory();
		const config = { emittable: { OrderCreated }, listeners: [] };
		const first = FirstModule(config);
		const second = SecondModule(config);

		const firstContext = DIContext.create({ name: "First", imports: [first] });
		const secondContext = DIContext.create({
			name: "Second",
			imports: [second],
		});
		const firstBus = firstContext.importedScopes
			.get(first.name)
			?.scope.resolve<EventBus>("eventBus");
		const secondBus = secondContext.importedScopes
			.get(second.name)
			?.scope.resolve<EventBus>("eventBus");

		expect(first.name).not.toBe(second.name);
		expect(firstBus).toBeDefined();
		expect(secondBus).toBeDefined();
		if (!firstBus || !secondBus) throw new Error("Missing event bus");
		expect(firstBus).not.toBe(secondBus);
		expect(firstBus.getEventKey(OrderCreated)).not.toBe(
			secondBus.getEventKey(OrderCreated),
		);
		const listener = vi.fn();
		secondBus.emittery.on(secondBus.getEventKey(OrderCreated), listener);
		await firstBus.emittery.emit(firstBus.getEventKey(OrderCreated), { id: 1 });
		expect(listener).not.toHaveBeenCalled();
	});

	it("rejects listeners outside the configured scope", async () => {
		const EventEmitterModule = createEventEmitterModuleFactory<
			typeof AppEvent,
			InvalidEventPayloadError
		>(validationOptions);
		class Listener {
			@onEvent(OrderCreated)
			onOrder() {}
		}
		const context = DIContext.create({
			name: "App",
			imports: [EventEmitterModule({ emittable: {}, listeners: [] })],
			controllers: [Listener],
		});
		await expect(context.init()).rejects.toThrow("not listenable");
	});
});

it("exposes connection metadata and a working consumer ID resolver", async () => {
	const { emitter } = await createTestEventEmitter(orderScope);
	const connection = getConnectionMetadata(emitter);

	expect(connection).toEqual({
		transport: "emittery",
		connectionId: expect.stringMatching(/\S/),
		getConsumerId: expect.any(Function),
	});
	expect(connection?.getConsumerId(OrderCreated)).toEqual(
		expect.stringMatching(/\S/),
	);
});
