import type { AsyncApiSubscriptionDescription } from "./catalog.module.js";

export type RabbitBinding = AsyncApiSubscriptionDescription["binding"] & {
	transport: "rabbitmq";
	exchange: {
		name: string;
		type: "direct" | "topic" | "fanout" | "headers";
		options?: { autoDelete?: boolean; durable?: boolean };
	};
	routingKey: string;
	type?: string;
	queue?: string | { name: string };
};
