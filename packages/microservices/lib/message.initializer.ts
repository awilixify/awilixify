import { Initializer, type InitializerContext } from "awilixify";
import type { MessageHandler } from "./adapter.js";
import {
	type SubscriptionMetadata,
	subscriptionState,
} from "./subscription.state.js";

interface Subscriber {
	subscribe(
		input: SubscriptionMetadata["input"],
		options: SubscriptionMetadata["options"],
		handler: MessageHandler,
	): Promise<void>;
}

type SubscriptionToken = ReturnType<typeof subscriptionState>["token"];

// Bind the shared initializer to a transport's metadata token so different transports can coexist in one module.
export function createMessageInitializer(
	transport: string,
): new (
	messagingClient: Subscriber,
) => Initializer<SubscriptionToken> {
	const { token } = subscriptionState(transport);

	return class MessageInitializer extends Initializer<SubscriptionToken> {
		readonly token = token;
		constructor(private readonly messagingClient: Subscriber) {
			super();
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
		}
	};
}
