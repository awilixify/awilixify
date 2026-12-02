import { type Static, type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { Event, type EventEmitterOptions } from "../index.js";

export function createDeferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});

	return { promise, resolve };
}

export class InvalidEventPayloadError extends Error {
	readonly code = "validation.invalid_event_payload";

	constructor(message = "Invalid event payload error") {
		super(message);
		this.name = "InvalidEventPayloadError";
	}
}

export abstract class AppEvent<
	TPayload,
	TError extends Error = Error,
> extends Event<TPayload, TError> {
	static validationSchema?: TSchema;
}

export const validationOptions: EventEmitterOptions<
	typeof AppEvent,
	InvalidEventPayloadError
> = {
	validate(EventType, payload) {
		const schema = EventType.validationSchema;

		if (schema && !Value.Check(schema, payload)) {
			return new InvalidEventPayloadError();
		}

		return undefined;
	},
};

function eventWithSchema<TSchemaType extends TSchema>(schema: TSchemaType) {
	abstract class SchemaEvent<TError extends Error = Error> extends AppEvent<
		Static<TSchemaType>,
		TError
	> {
		static readonly validationSchema = schema;
	}

	return SchemaEvent;
}

export class OrderCreated extends eventWithSchema(
	Type.Object({ id: Type.Number() }),
) {}

export class PaymentReceived extends AppEvent<{ paymentId: string }> {}

export class OrderError extends Error {
	readonly code = "order.failed";
}

export class OrderFailed extends eventWithSchema(
	Type.Object({ id: Type.Number() }),
)<OrderError> {}
