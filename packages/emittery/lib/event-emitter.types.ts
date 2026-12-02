/**
 * Classes provide runtime routing identity through their constructors, not names.
 * Payload and error types carry through to scoped emit() and emitWithResult().
 */
export abstract class Event<
	TPayload = unknown,
	TError extends Error = Error,
	TResult = void,
> {
	declare payload: TPayload;
	declare result: TResult;
	declare error: TError;

	constructor(payload: TPayload) {
		this.payload = payload;
	}
}

// Describes event classes used as routing keys, rather than event instances.
export type AnyEventConstructor = new (
	payload: never,
) => Event<unknown, Error, unknown>;

export type AbstractEventConstructor = abstract new (
	payload: never,
) => Event<unknown, Error, unknown>;

// Generic base constructors must accept concrete subclasses without retaining
// the base's generic construct signature.
export type EventStaticMetadata<TEvent extends AbstractEventConstructor> = Pick<
	TEvent,
	keyof TEvent
> &
	AbstractEventConstructor;

export type EventEmitterOptions<
	TEvent extends AbstractEventConstructor = AbstractEventConstructor,
	TValidationError extends Error = never,
> = {
	/** Defaults to true. Wait for pending emissions before shutdown cleanup. */
	drainOnShutdown?: boolean;
	validate?: (
		EventType: EventStaticMetadata<TEvent>,
		payload: unknown,
	) => TValidationError | undefined;
};

export type EventEmitterConfig<
	TEvent extends AbstractEventConstructor = AbstractEventConstructor,
> = {
	emittable: Record<string, AnyEventConstructor & EventStaticMetadata<TEvent>>;
	listeners: readonly (AnyEventConstructor & EventStaticMetadata<TEvent>)[];
};
