import { createModule, type Module, type ModuleDef } from "awilixify";
import Emittery from "emittery";
import { EventBus } from "./event-bus.js";
import { EventEmitter } from "./event-emitter.service.js";
import type {
	AbstractEventConstructor,
	AnyEventConstructor,
	EventEmitterConfig,
	EventEmitterOptions,
} from "./event-emitter.types.js";
import { EventListenerInitializer } from "./event-listener.initializer.js";

type EventEmitterProviders<
	TEmittable extends Record<string, AnyEventConstructor>,
	TValidationError extends Error,
> = {
	emittableEvents: TEmittable;
	listenableEvents: readonly AnyEventConstructor[];
	eventEmitter: EventEmitter<TEmittable, TValidationError>;
	eventEmitterOptions: EventEmitterOptions<
		TEmittable[keyof TEmittable],
		TValidationError
	>;
	// Workaround for Awilixify's conditional provider-map types in generic scopes.
	// Declared property types remain precise, but the index signature weakens checks
	// for unknown provider keys. Fixing generic resolution in Awilixify core would
	// allow this intersection to be removed.
} & Record<string, object | string | boolean | number>;

type EventEmitterRootModuleDef = ModuleDef<{
	providers: {
		eventBus: EventBus;
		emittery: Emittery;
		drainOnShutdown: boolean;
	};
	exportKeys: ["eventBus"];
}>;

type EventEmitterModuleDef<
	TEmittable extends Record<string, AnyEventConstructor>,
	TValidationError extends Error = never,
> = ModuleDef<{
	providers: EventEmitterProviders<TEmittable, TValidationError>;
	imports: [Module<EventEmitterRootModuleDef>];
	initializers: {
		onEvent: typeof EventListenerInitializer;
	};
	exportKeys: ["eventEmitter"];
	exportInitializerKeys: ["onEvent"];
}>;

export type Deps = EventEmitterModuleDef<
	Record<string, AnyEventConstructor>
>["deps"];

let nextId = 0;

export function createEventEmitterModuleFactory<
	TEvent extends AbstractEventConstructor = AbstractEventConstructor,
	TValidationError extends Error = never,
>(eventEmitterOptions: EventEmitterOptions<TEvent, TValidationError> = {}) {
	const root = createModule<EventEmitterRootModuleDef>({
		name: `EventEmitterRootModule_${++nextId}`,
		providers: {
			drainOnShutdown: eventEmitterOptions.drainOnShutdown ?? true,
			emittery: {
				useFactory: () => new Emittery(),
				lifetime: "SINGLETON",
			},
			eventBus: {
				useClass: EventBus,
				lifetime: "SINGLETON",
				eager: true,
			},
		},
		exports: ["eventBus"],
	});

	return function EventEmitterModule<
		const TConfig extends EventEmitterConfig<TEvent>,
	>(config: TConfig) {
		return createModule<
			EventEmitterModuleDef<TConfig["emittable"], TValidationError>
		>({
			name: `EventEmitterModule_${++nextId}`,
			imports: [root],
			providers: {
				eventEmitterOptions,
				emittableEvents: config.emittable,
				listenableEvents: config.listeners,
				eventEmitter: EventEmitter,
			},
			exports: ["eventEmitter"],
			initializers: {
				onEvent: EventListenerInitializer,
			},
			initializerExports: ["onEvent"],
		});
	};
}
