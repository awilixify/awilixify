import { Result } from "awilixify";
import {
	CONNECTION_METADATA,
	type DevtoolsConnectionMetadata,
	type TransportClient,
} from "awilixify/devtools";
import type { Deps } from "./event-emitter.module.js";
import type {
	AnyEventConstructor,
	Event,
	EventEmitterOptions,
} from "./event-emitter.types.js";

/** Contains all listener failures from one emission, using the event's declared error type. */
export class EventListenerErrors<
	TError extends Error = Error,
> extends AggregateError {
	declare errors: TError[];

	constructor(errors: Iterable<TError>, options?: ErrorOptions) {
		super(errors, "One or more event listeners failed", options);
		this.name = "EventListenerErrors";
	}
}

type EventErrorFromInstance<TEvent extends Event<unknown, Error, unknown>> =
	TEvent["error"] extends Error ? TEvent["error"] : Error;

export class EventEmitter<
	TEmittable extends Record<string, AnyEventConstructor>,
	TValidationError extends Error = never,
> implements TransportClient
{
	public readonly events: TEmittable;
	private readonly emittableEventConstructors: readonly AnyEventConstructor[];

	constructor(
		private readonly eventBus: Deps["eventBus"],
		private readonly emittableEvents: TEmittable,
		private readonly eventEmitterOptions: EventEmitterOptions<
			TEmittable[keyof TEmittable],
			TValidationError
		> = {},
	) {
		this.events = this.emittableEvents;
		this.emittableEventConstructors = Object.values(emittableEvents);
	}

	public get [CONNECTION_METADATA](): DevtoolsConnectionMetadata {
		return this.eventBus.devtoolsMetadata;
	}

	public async emit<
		TEventInstance extends InstanceType<TEmittable[keyof TEmittable]>,
	>(event: TEventInstance): Promise<void> {
		const eventConstructor = event.constructor as TEmittable[keyof TEmittable];

		if (!this.emittableEventConstructors.includes(eventConstructor)) {
			throw new Error(
				`Event "${eventConstructor.name}" is not emittable in this module scope`,
			);
		}

		const validationError = this.eventEmitterOptions.validate?.(
			eventConstructor,
			event.payload,
		);

		if (validationError !== undefined) throw validationError;

		return this.eventBus
			.emit(eventConstructor, event.payload)
			.catch((error: unknown) => {
				const errors: unknown[] =
					error instanceof AggregateError ? error.errors : [error];
				// Emittery waits for all listeners to settle. Preserve every failure
				// in a typed aggregate rather than exposing only the first error.
				throw new EventListenerErrors(
					errors as EventErrorFromInstance<TEventInstance>[],
					{ cause: error },
				);
			});
	}

	public async emitWithResult<
		TEventInstance extends InstanceType<TEmittable[keyof TEmittable]>,
	>(
		event: TEventInstance,
	): Promise<
		Result<
			void,
			| EventListenerErrors<EventErrorFromInstance<TEventInstance>>
			| TValidationError
		>
	> {
		try {
			await this.emit(event);

			return Result.ok(undefined);
		} catch (error) {
			return Result.error(
				error as
					| EventListenerErrors<EventErrorFromInstance<TEventInstance>>
					| TValidationError,
			);
		}
	}
}
