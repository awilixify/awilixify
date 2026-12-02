import { createDecoratorStateUpdater } from "awilixify";
import type { MessageConstructor } from "./message.js";
import type { RabbitSubscribeOptions } from "./rabbitmq/message.js";
import type { RabbitNativeSubscription } from "./rabbitmq/subscription.types.js";

export type SubscriptionMetadata =
	| {
			input: readonly [MessageConstructor, ...MessageConstructor[]];
			options: Readonly<Record<string, unknown>>;
	  }
	| {
			input: RabbitNativeSubscription;
			options: Partial<RabbitSubscribeOptions> & { pattern: string };
	  };

type SubscriptionState = ReturnType<
	typeof createDecoratorStateUpdater<{
		method: () => SubscriptionMetadata | undefined;
	}>
>;

const states = new Map<string, SubscriptionState>();

export function subscriptionState(transport: string): SubscriptionState {
	let state = states.get(transport);

	if (!state) {
		state = createDecoratorStateUpdater(
			`Messaging subscriptions: ${transport}`,
			{
				method: (): SubscriptionMetadata | undefined => undefined,
			},
		);

		states.set(transport, state);
	}

	return state;
}
