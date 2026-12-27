import {
	Initializer,
	type InitializerContext,
	type MetadataInitializerContext,
} from "awilixify";
import {
	CONNECTION_METADATA,
	type ConsumerMetadata,
	type DevtoolsConnectionMetadata,
} from "awilixify/devtools";
import type { MessageHandler, SubscriptionConnection } from "./adapter.js";
import type { MessageBinding, MessageConstructor } from "./message.js";
import type { MessagingRegistry } from "./messaging-registry.js";
import {
	type SubscriptionMetadata,
	subscriptionState,
} from "./subscription.state.js";

/** A registered message contract, independent of any docs or code generator. */
export type MessageSubscriptionDescription = {
	methodName: string;
	operationId?: string;
	operationTags?: readonly string[];
	connection: SubscriptionConnection & { readonly name: string };
	/** The message contract's binding for its adapter. */
	binding: MessageBinding;
	schema?: MessageConstructor["schema"];
	/** Options declared on the handler, without module defaults. */
	options: Readonly<Record<string, unknown>>;
};

interface Subscriber {
	readonly [CONNECTION_METADATA]?: DevtoolsConnectionMetadata | undefined;
	subscribe(
		input: SubscriptionMetadata["input"],
		options: SubscriptionMetadata["options"],
		handler: MessageHandler,
	): Promise<void>;
}

type SubscriptionToken = ReturnType<typeof subscriptionState>["token"];
type SubscriptionRegistry = Pick<MessagingRegistry, "subscriptionConnection">;

// Bind the shared initializer to a transport's metadata token so different transports can coexist in one module.
export function createMessageInitializer(
	transport: string,
	onConsumerDiscovered?: (consumer: MessageSubscriptionDescription) => void,
	connectionName?: string,
): new (
	messagingClient: Subscriber,
	messagingRegistry: SubscriptionRegistry,
) => Initializer<SubscriptionToken> {
	const { token } = subscriptionState(transport);

	return class MessageInitializer extends Initializer<SubscriptionToken> {
		readonly token = token;
		constructor(
			private readonly messagingClient: Subscriber,
			private readonly messagingRegistry: SubscriptionRegistry,
		) {
			super();
		}

		describeConsumers(
			context: MetadataInitializerContext<SubscriptionToken>,
		): readonly ConsumerMetadata[] {
			const input = context.metadata?.input;

			// TODO: Describe native exchange consumers once devtools supports topic-pattern matching.
			if (!input || "kind" in input) return [];

			const connection = this.messagingClient[CONNECTION_METADATA];

			if (!connection) return [];

			return input.map((contract) => ({
				id: connection.getConsumerId(contract),
				transport: connection.transport,
				contracts: [contract],
			}));
		}

		async initialize(
			context: InitializerContext<SubscriptionToken>,
		): Promise<void> {
			const metadata = context.metadata;

			if (!metadata) return;

			await this.messagingClient.subscribe(
				metadata.input,
				metadata.options,
				async (payload, messageContext) => {
					await context.invoke(payload, messageContext);
				},
			);

			if (!onConsumerDiscovered || "kind" in metadata.input) return;

			const connection = {
				...this.messagingRegistry.subscriptionConnection,
				name: connectionName ?? "default",
			};

			for (const message of metadata.input) {
				onConsumerDiscovered({
					connection,
					methodName: String(context.methodName),
					operationId: metadata.operationIds?.get(message),
					operationTags: metadata.operationTags,
					binding: message.binding,
					schema: message.schema,
					options: metadata.options,
				});
			}
		}
	};
}
