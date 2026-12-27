import {
	type AnyModule,
	createModule,
	type Module,
	type ModuleDef,
} from "awilixify";
import type { AdapterDefinition } from "./adapter.js";
import {
	createMessageInitializer,
	type MessageSubscriptionDescription,
} from "./message.initializer.js";
import type {
	MessageConstructor,
	PublishOptionsOf,
	SubscribeOptionsOf,
} from "./message.js";
import { MessagingClient } from "./messaging-client.js";
import { MessagingRegistry } from "./messaging-registry.js";
import { MicroservicesValidator } from "./microservices-validator.js";

export type MicroservicesOptions<
	TConnection = unknown,
	TTransport extends string = string,
	TDefaultKey extends string = string,
	TKey extends string = TDefaultKey,
	TPublishOptions = unknown,
	TSubscribeOptions = unknown,
> = {
	adapter: AdapterDefinition<
		TConnection,
		TTransport,
		TDefaultKey,
		TPublishOptions,
		TSubscribeOptions
	>;
	/** Subscription defaults shared by all feature modules, excluding subscription targets. */
	subscribeOptions?: Omit<
		Partial<NoInfer<TSubscribeOptions>>,
		"pattern" | "queueName"
	> & { pattern?: never; queueName?: never };
	/** Publication defaults shared by all feature modules. */
	publishOptions?: Partial<NoInfer<TPublishOptions>>;
	/** Exported dependency name. Defaults to the adapter's defaultClientKey. */
	clientKey?: TKey;
	/** Stable logical connection name for exported message contracts. */
	connectionName?: string;
	/** Report each concrete @onMessage binding once its local subscription is registered. */
	onConsumerDiscovered?: (consumer: MessageSubscriptionDescription) => void;
	/** Wait for connection and registered consumer setup during initialization. Defaults to false. */
	waitForReady?: boolean;
	/** Readiness timeout in milliseconds. Defaults to 10 seconds. */
	startupTimeout?: number;
	/** Drain handlers and publications before closing. Defaults to true. */
	gracefulShutdown?: boolean;
	/** Drain timeout in milliseconds. Defaults to 10 seconds. */
	gracefulTimeout?: number;
	/** Maximum encoded payload size in bytes. No additional limit by default. */
	maxMessageSizeBytes?: number;
	/** Throw to reject an incoming payload before its handler runs. */
	validate?: (
		message: MessageConstructor,
		payload: unknown,
	) => void | Promise<void>;
} & ([TKey] extends [TDefaultKey] ? unknown : { clientKey: TKey });

type RootDef<TConnection> = ModuleDef<{
	providers: {
		microservicesOptions: MicroservicesOptions<TConnection>;
		messagingRegistry: MessagingRegistry<TConnection>;
	};
	exportKeys: ["messagingRegistry"];
}>;

type FeatureDef<
	TMessages extends Record<string, MessageConstructor>,
	TConnection,
	TKey extends string,
	TTransport extends string,
	TConsumable extends readonly MessageConstructor[],
	TExportInitializer extends boolean,
> = {
	providers: {
		publishableMessages: TMessages;
		consumableMessages: readonly MessageConstructor[];
		subscribeOptions: Readonly<Record<string, unknown>>;
		publishOptions: Readonly<Record<string, unknown>>;
	} & Record<
		TKey,
		MessagingClient<TMessages, TConnection, TConsumable, TTransport>
	>;
	imports: [Module<RootDef<TConnection>>];
	initializers: Record<
		`messaging:${TTransport}`,
		ReturnType<typeof createMessageInitializer>
	>;
	exports: Record<
		TKey,
		MessagingClient<TMessages, TConnection, TConsumable, TTransport>
	>;
	exportKeys: [TKey];
	initializerExportKeys: TExportInitializer extends false
		? []
		: [`messaging:${TTransport}`];
};

export type MessagingModule<
	TMessages extends Record<string, MessageConstructor>,
	TConnection,
	TKey extends string,
	TTransport extends string,
	TConsumable extends readonly MessageConstructor[],
	TExportInitializer extends boolean = true,
> = Module<
	FeatureDef<
		TMessages,
		TConnection,
		TKey,
		TTransport,
		TConsumable,
		TExportInitializer
	>
>;

export type MessagingModuleConfig<
	TTransport extends string = string,
	TPublishable extends Record<string, MessageConstructor<TTransport>> = Record<
		string,
		MessageConstructor<TTransport>
	>,
	TConsumable extends
		readonly MessageConstructor<TTransport>[] = readonly MessageConstructor<TTransport>[],
> = {
	/** Override the factory's exported dependency name for this module. */
	clientKey?: string;
	/** Set to false for publish-only imports that shouldn't wire consumer handlers. */
	exportInitializer?: boolean;
	publishable: TPublishable;
	consumable: TConsumable;
	publishOptions?: Partial<
		PublishOptionsOf<NoInfer<TPublishable[keyof TPublishable]>>
	>;
	subscribeOptions?: Omit<
		Partial<SubscribeOptionsOf<NoInfer<TConsumable[number]>>>,
		"pattern" | "queueName"
	> & { pattern?: never; queueName?: never };
};

export type MicroservicesModuleFactory<
	TConnection,
	TTransport extends string,
	TKey extends string,
> = <
	const TPublishable extends Record<string, MessageConstructor<TTransport>>,
	const TConsumable extends readonly MessageConstructor<TTransport>[],
	const TClientKey extends string | undefined = undefined,
	const TExportInitializer extends boolean = true,
>(
	config: MessagingModuleConfig<TTransport, TPublishable, TConsumable> & {
		clientKey?: TClientKey;
		exportInitializer?: TExportInitializer;
	} & (undefined extends TClientKey ? unknown : { clientKey: TClientKey }) &
		(true extends TExportInitializer
			? unknown
			: { exportInitializer: TExportInitializer }),
) => MessagingModule<
	TPublishable,
	TConnection,
	NoInfer<TClientKey extends string ? TClientKey : TKey>,
	TTransport,
	TConsumable,
	NoInfer<TExportInitializer>
>;

let nextId = 0;

export function createMicroservicesModuleFactory<
	TConnection,
	const TTransport extends string,
	const TDefaultKey extends string,
	const TKey extends string = TDefaultKey,
	TPublishOptions = unknown,
	TSubscribeOptions = unknown,
>(
	options: MicroservicesOptions<
		TConnection,
		TTransport,
		TDefaultKey,
		TKey,
		TPublishOptions,
		TSubscribeOptions
	>,
): MicroservicesModuleFactory<TConnection, TTransport, TKey> {
	MicroservicesValidator.validateOptions(options);

	const defaultClientKey =
		options.clientKey ?? options.adapter.defaultClientKey;

	const root = createModule<RootDef<TConnection>>({
		name: `MicroservicesRootModule_${++nextId}`,
		providers: {
			microservicesOptions: {
				...options,
				waitForReady: options.waitForReady ?? false,
				startupTimeout: options.startupTimeout ?? 10_000,
				gracefulShutdown: options.gracefulShutdown ?? true,
				gracefulTimeout: options.gracefulTimeout ?? 10_000,
			},
			messagingRegistry: {
				useClass: MessagingRegistry<TConnection>,
				lifetime: "SINGLETON",
				eager: true,
			},
		},
		exports: ["messagingRegistry"],
	});

	const MessageInitializer = createMessageInitializer(
		options.adapter.transport,
		options.onConsumerDiscovered,
		options.connectionName,
	);
	const initializerKey = `messaging:${options.adapter.transport}`;

	function buildFeature(config: MessagingModuleConfig): AnyModule {
		MicroservicesValidator.validateFeature(config, options.adapter.transport);
		const clientKey = config.clientKey ?? defaultClientKey;

		return {
			name: `MicroservicesModule_${++nextId}`,
			imports: [root],
			providerOptions: {
				injector: (container) => ({
					// Resolve lazily so constructing the client itself does not recurse.
					get messagingClient() {
						return container.resolve(clientKey);
					},
				}),
			},
			providers: {
				publishableMessages: config.publishable,
				consumableMessages: [...config.consumable],
				subscribeOptions: {
					...options.subscribeOptions,
					...config.subscribeOptions,
				},
				publishOptions: {
					...options.publishOptions,
					...config.publishOptions,
				},
				[clientKey]: {
					useClass: MessagingClient,
					lifetime: "SINGLETON",
				},
			},
			exports: [clientKey],
			initializers: { [initializerKey]: MessageInitializer },
			initializerExports:
				config.exportInitializer === false ? [] : [initializerKey],
		};
	}

	// Computed provider keys widen to string in the runtime module.
	return buildFeature as MicroservicesModuleFactory<
		TConnection,
		TTransport,
		TKey
	>;
}
