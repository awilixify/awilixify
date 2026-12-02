import { createModule, DIContext, type ModuleDef } from "awilixify";
import { describe, expect, it, vi } from "vitest";
import { createEventEmitterModuleFactory, onEvent } from "../index.js";
import type { EventBus } from "../lib/event-bus.js";
import type { EventEmitter } from "../lib/event-emitter.service.js";
import { createDeferred, OrderCreated, PaymentReceived } from "./fixture.js";

describe("event emitter shutdown", () => {
	it("drains remaining work even when another emission fails", async () => {
		const EventsModule = createEventEmitterModuleFactory();
		const events = EventsModule({
			emittable: { OrderCreated, PaymentReceived },
			listeners: [OrderCreated, PaymentReceived],
		});
		type Def = ModuleDef<{ imports: [typeof events] }>;
		const failOrder = createDeferred();
		const finishPayment = createDeferred();
		const error = new Error("listener failed");
		class Listener {
			@onEvent(OrderCreated)
			async onOrder() {
				await failOrder.promise;
				throw error;
			}

			@onEvent(PaymentReceived)
			async onPayment() {
				await finishPayment.promise;
			}
		}
		const context = DIContext.create({
			name: "App",
			imports: [events],
			controllers: [Listener],
		});
		await context.init();
		const emitter =
			context.scope.resolve<Def["deps"]["eventEmitter"]>("eventEmitter");

		const order = emitter.emitWithResult(new OrderCreated({ id: 1 }));
		const payment = emitter.emit(new PaymentReceived({ paymentId: "p1" }));
		const closed = vi.fn();
		const closing = context.close().then(closed);

		failOrder.resolve();
		expect((await order).ok).toBe(false);
		expect(closed).not.toHaveBeenCalled();

		finishPayment.resolve();
		await payment;
		await closing;
		expect(closed).toHaveBeenCalledOnce();
	});

	it("can skip draining while still clearing listeners on shutdown", async () => {
		const EventsModule = createEventEmitterModuleFactory({
			drainOnShutdown: false,
		});
		const events = EventsModule({
			emittable: { OrderCreated },
			listeners: [OrderCreated],
		});
		const started = createDeferred();
		const finish = createDeferred();
		const completed = vi.fn();
		class Listener {
			@onEvent(OrderCreated)
			async onOrder() {
				started.resolve();
				await finish.promise;
				completed();
			}
		}

		const context = DIContext.create({
			name: "App",
			imports: [events],
			controllers: [Listener],
		});

		// biome-ignore lint/style/noNonNullAssertion lint/suspicious/noNonNullAssertedOptionalChain: This test explicitly imports the module that owns the bus.
		const bus = context.importedScopes
			.get(events.name)
			?.scope.resolve<EventBus>("eventBus")!;

		const clearListeners = vi.spyOn(bus.emittery, "clearListeners");

		await context.init();

		const emitter = context.scope.resolve<EventEmitter<any>>("eventEmitter");
		const emission = emitter.emit(new OrderCreated({ id: 1 }));

		await started.promise;
		await context.close();

		expect(completed).not.toHaveBeenCalled();
		expect(clearListeners).toHaveBeenCalledOnce();
		finish.resolve();
		await emission;
		expect(completed).toHaveBeenCalledOnce();
	});

	it("waits for listener-created events during shutdown", async () => {
		const EventsModule = createEventEmitterModuleFactory();
		const events = EventsModule({
			emittable: { OrderCreated },
			listeners: [OrderCreated],
		});
		type AppDef = ModuleDef<{ imports: [typeof events] }>;
		const parentStarted = createDeferred();
		const parentFinish = createDeferred();
		const childStarted = createDeferred();
		const childFinish = createDeferred();
		const childError = vi.fn();
		class Listener {
			constructor(
				private readonly eventEmitter: AppDef["deps"]["eventEmitter"],
			) {}

			@onEvent(OrderCreated)
			async onOrder(payload: { id: number }) {
				if (payload.id === 1) {
					parentStarted.resolve();
					await parentFinish.promise;
					void this.eventEmitter
						.emit(new OrderCreated({ id: 2 }))
						.catch(childError);
				} else {
					childStarted.resolve();
					await childFinish.promise;
				}
			}
		}

		const context = DIContext.create({
			name: "App",
			imports: [events],
			controllers: [Listener],
		});

		await context.init();
		const emitter =
			context.scope.resolve<AppDef["deps"]["eventEmitter"]>("eventEmitter");

		const emission = emitter.emit(new OrderCreated({ id: 1 }));
		await parentStarted.promise;
		const closed = vi.fn();
		const closing = context.close().then(closed);
		parentFinish.resolve();
		await childStarted.promise;
		await emission;
		expect(closed).not.toHaveBeenCalled();
		childFinish.resolve();
		await closing;
		expect(closed).toHaveBeenCalledOnce();
		expect(childError).not.toHaveBeenCalled();
	});

	it("clears the shared bus once on shutdown without explicit root registration", async () => {
		const EventsModule = createEventEmitterModuleFactory();
		const publisher = EventsModule({
			emittable: { OrderCreated },
			listeners: [],
		});
		const subscriber = EventsModule({
			emittable: {},
			listeners: [OrderCreated],
		});
		type SubscriberDef = ModuleDef<{ imports: [typeof subscriber] }>;
		const received = vi.fn();
		class Listener {
			@onEvent(OrderCreated)
			onOrder() {
				received();
			}
		}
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
		// biome-ignore lint/style/noNonNullAssertion lint/suspicious/noNonNullAssertedOptionalChain: This test explicitly imports the module that owns the bus.
		const bus = context.importedScopes
			.get(publisher.name)
			?.scope.resolve<EventBus>("eventBus")!;
		const clearListeners = vi.spyOn(bus.emittery, "clearListeners");
		await context.init();
		const emitter =
			context.scope.resolve<
				EventEmitter<{ OrderCreated: typeof OrderCreated }>
			>("eventEmitter");
		await emitter.emit(new OrderCreated({ id: 1 }));
		expect(received).toHaveBeenCalledOnce();
		expect(clearListeners).not.toHaveBeenCalled();
		await context.close();
		expect(clearListeners).toHaveBeenCalledOnce();
		received.mockClear();
		await emitter.emit(new OrderCreated({ id: 2 }));
		expect(received).not.toHaveBeenCalled();
	});
});
