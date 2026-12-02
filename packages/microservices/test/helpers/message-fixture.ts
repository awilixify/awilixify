import { defineRabbitExchange } from "../../lib/rabbitmq/index.js";

export const OrdersExchange = defineRabbitExchange({
	name: "orders",
	type: "topic",
});
export const DirectExchange = defineRabbitExchange({
	name: "direct",
	type: "direct",
});

export class OrderCreated extends OrdersExchange.defineMessage({
	routingKey: "orders.created",
})<{ id: string }> {}
export class OrderCancelled extends OrdersExchange.defineMessage({
	routingKey: "orders.cancelled",
})<{ reason: string }> {}
export class OrderUpdated extends OrdersExchange.defineMessage({
	routingKey: "orders.updated",
})<{ id: string }> {}
export class OrderArchived extends OrdersExchange.defineMessage({
	routingKey: "orders.archived",
})<{ id: string }> {}
export class QueuedOrder extends OrdersExchange.defineMessage({
	routingKey: "orders.queued",
	queue: "billing.orders",
})<{ id: string }> {}
export class QueuedCancellation extends OrdersExchange.defineMessage({
	routingKey: "orders.queued-cancellation",
	queue: "billing.orders",
})<{
	reason: string;
}> {}
export class EmptyTopic extends OrdersExchange.defineMessage({
	routingKey: "",
}) {}

export class DirectOrder extends DirectExchange.defineMessage({
	routingKey: "orders.direct",
})<{ id: string }> {}

export const ordersMessagingConfig = {
	publishable: { OrderCreated },
	consumable: [
		OrderCancelled,
		OrderUpdated,
		QueuedOrder,
		QueuedCancellation,
		EmptyTopic,
		DirectOrder,
	] as const,
};
