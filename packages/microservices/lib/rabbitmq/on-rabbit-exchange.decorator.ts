import { subscriptionState } from "../subscription.state.js";
import { RABBITMQ_TRANSPORT } from "./adapter.js";
import * as ERRORS from "./errors.js";
import type {
	RabbitContext,
	RabbitSubscribeOptions,
	RabbitTopicExchange,
} from "./message.js";

/** Subscribe directly to a topic exchange without declaring message contracts. Payloads are unvalidated. */
export function onRabbitExchange(
	exchange: RabbitTopicExchange,
	options: Omit<Partial<RabbitSubscribeOptions>, "pattern"> & {
		pattern: string;
		queueName: string;
	},
) {
	const state = subscriptionState(RABBITMQ_TRANSPORT);

	return <TThis, TReturn>(
		_target: (this: TThis, payload: unknown, context: RabbitContext) => TReturn,
		context: ClassMethodDecoratorContext<
			TThis,
			(this: TThis, payload: unknown, context: RabbitContext) => TReturn
		>,
	) => {
		state.update(context, {
			method: (previous) => {
				if (previous)
					throw new ERRORS.MultipleOnRabbitExchangeDecoratorsError();

				return { input: { kind: "exchange", exchange }, options };
			},
		});
	};
}
