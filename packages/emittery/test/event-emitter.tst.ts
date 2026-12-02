import type { TSchema } from "@sinclair/typebox";
import type { ModuleDef, Result } from "awilixify";
import { describe, expect, test } from "tstyche";
import {
	createEventEmitterModuleFactory,
	Event,
	type EventListenerErrors,
} from "../index.js";
import {
	type AppEvent,
	InvalidEventPayloadError,
	OrderCreated,
	OrderError,
	OrderFailed,
	PaymentReceived,
} from "./fixture.js";

const EventEmitterModule = createEventEmitterModuleFactory<
	typeof AppEvent,
	InvalidEventPayloadError
>({
	validate(EventType, payload) {
		expect(EventType.validationSchema).type.toBe<TSchema | undefined>();
		expect(payload).type.toBe<unknown>();
		return undefined;
	},
});

const orders = EventEmitterModule({
	emittable: { OrderCreated, OrderFailed },
	listeners: [PaymentReceived],
});

type Def = ModuleDef<{ imports: [typeof orders] }>;
declare const emitter: Def["deps"]["eventEmitter"];

describe("event scope inference", () => {
	test("infers validation errors from returned values when factory generics are omitted", () => {
		class CustomValidationError extends Error {
			readonly reason = "invalid";
		}
		const EventsModule = createEventEmitterModuleFactory({
			validate(_EventType, payload) {
				return payload === undefined ? new CustomValidationError() : undefined;
			},
		});

		const events = EventsModule({ emittable: { OrderFailed }, listeners: [] });
		type Feature = ModuleDef<{ imports: [typeof events] }>;

		expect<
			ReturnType<Feature["deps"]["eventEmitter"]["emitWithResult"]>
		>().type.toBe<
			Promise<
				Result<void, EventListenerErrors<OrderError> | CustomValidationError>
			>
		>();
	});

	test("does not add validation errors when validation is omitted", () => {
		const EventsModule = createEventEmitterModuleFactory();
		const events = EventsModule({ emittable: { OrderFailed }, listeners: [] });

		type Feature = ModuleDef<{ imports: [typeof events] }>;

		expect<
			ReturnType<Feature["deps"]["eventEmitter"]["emitWithResult"]>
		>().type.toBe<Promise<Result<void, EventListenerErrors<OrderError>>>>();
	});

	test("requires validators to return the declared error type or undefined", () => {
		const create = createEventEmitterModuleFactory<
			typeof AppEvent,
			InvalidEventPayloadError
		>;
		expect(create).type.toBeCallableWith({ validate: () => undefined });
		expect(create).type.toBeCallableWith({
			validate: () => new InvalidEventPayloadError(),
		});
		expect(create).type.not.toBeCallableWith({ validate: () => true });
		expect(create).type.not.toBeCallableWith({
			validate: async () => new InvalidEventPayloadError(),
		});
		expect(create).type.not.toBeCallableWith({
			validate: () => new OrderError(),
		});
	});

	test("enforces the application's constructor metadata for emitters and listeners", () => {
		abstract class SchemaEvent<TPayload> extends Event<TPayload> {
			static validationSchema: TSchema;
		}
		class Unschemed extends Event<string> {}
		const SchemaModule = createEventEmitterModuleFactory<typeof SchemaEvent>();
		expect(SchemaModule).type.not.toBeCallableWith({
			emittable: { Unschemed },
			listeners: [],
		});
		expect(SchemaModule).type.not.toBeCallableWith({
			emittable: {},
			listeners: [Unschemed],
		});
		SchemaModule({ emittable: { OrderCreated }, listeners: [OrderCreated] });
	});

	test("accepts configured events and preserves their payload types", () => {
		expect(emitter.emit(new OrderCreated({ id: 1 }))).type.toBe<
			Promise<void>
		>();
		expect(OrderCreated).type.not.toBeConstructableWith({ id: "invalid" });
		expect(emitter.emit).type.not.toBeCallableWith(
			new PaymentReceived({ paymentId: "p1" }),
		);
	});

	test("preserves construction and result types through the events map", () => {
		expect(emitter.events).type.not.toHaveProperty("PaymentReceived");
		expect(
			emitter.emitWithResult(new emitter.events.OrderFailed({ id: 1 })),
		).type.toBe<
			Promise<
				Result<void, EventListenerErrors<OrderError> | InvalidEventPayloadError>
			>
		>();
		expect(emitter.events.OrderFailed).type.not.toBeConstructableWith({
			id: "invalid",
		});
		expect(emitter.events.OrderFailed).type.not.toBeConstructableWith({});
	});

	test("exposes typed listener errors after narrowing the aggregate", async () => {
		const result = await emitter.emitWithResult(
			new emitter.events.OrderFailed({ id: 1 }),
		);
		if (result.error && !(result.error instanceof InvalidEventPayloadError)) {
			expect(result.error.errors).type.toBe<OrderError[]>();
		}
	});
});
