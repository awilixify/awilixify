export type {
	AdapterDefinition,
	AdapterOptions,
	MessagingAdapter,
	SubscriptionConnection,
	SubscriptionTarget,
} from "./lib/adapter.js";
export type { MessageSubscriptionDescription } from "./lib/message.initializer.js";
export type {
	ContextOf,
	MessageBinding,
	MessageConstructor,
	PayloadOf,
	PublishOptionsOf,
	PublishResultOf,
	SubscribeOptionsOf,
} from "./lib/message.js";
export { MessagingClient } from "./lib/messaging-client.js";
export {
	createMicroservicesModuleFactory,
	type MessagingModule,
	type MessagingModuleConfig,
	type MicroservicesModuleFactory,
	type MicroservicesOptions,
} from "./lib/microservices.module.js";
export { onMessage, type PatternEvent } from "./lib/on-message.decorator.js";
