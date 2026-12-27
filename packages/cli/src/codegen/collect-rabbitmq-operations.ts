import type {
	AsyncAPIDocumentInterface,
	OperationInterface,
} from "@asyncapi/parser";
import type { JsonObject } from "./asyncapi-document.js";

export type AmqpExchange = {
	autoDelete?: boolean;
	durable?: boolean;
	name: string;
	type: "direct" | "topic" | "fanout";
};

export type RabbitMqPublisherOperation = {
	routingKey: string;
	exchange: AmqpExchange;
	operationId: string;
	messageType: string | null;
	payload?: JsonObject;
};

const connectionExtension = "x-awilixify-connection";

export function collectRabbitMqOperations(
	document: AsyncAPIDocumentInterface,
	connection: string | undefined,
	selectedTags: ReadonlySet<string>,
): RabbitMqPublisherOperation[] {
	const selected = document.operations().filter((operation) => {
		const matchesTags = () =>
			!selectedTags.size ||
			operation.tags().some((tag) => selectedTags.has(tag.name()));

		const hasRoutableAmqpExchange = () => {
			const channel = operation.channels()[0];
			const binding = channel?.bindings().get("amqp");

			if (!channel || !binding) return false;

			const exchange: { type?: string } | undefined = binding.json("exchange");

			if (!exchange) {
				throw new Error(
					`RabbitMQ channel "${channel.id()}" must declare an AMQP exchange for codegen`,
				);
			}

			// A header exchange can't be targeted from a routing key alone.
			return exchange.type !== "headers";
		};

		const matchesConnection = () => {
			const name = operation
				.extensions()
				.get(connectionExtension)
				?.value<unknown>();

			if (typeof name !== "string" || !name) {
				throw new Error(
					`AsyncAPI operation "${operation.id()}" ${connectionExtension} must be a non-empty string`,
				);
			}

			return connection === undefined || connection === name;
		};

		return (
			operation.isReceive() &&
			matchesTags() &&
			hasRoutableAmqpExchange() &&
			matchesConnection()
		);
	});

	if (!selected.length) {
		throw new Error(
			`No AsyncAPI receive operations selected for generation${connection === undefined ? "" : ` for connection "${connection}"`}`,
		);
	}

	assertRequestedTagsMatched(selected, selectedTags);
	assertSingleConnection(selected);

	return selected.map(readPublisherOperation);
}

function assertRequestedTagsMatched(
	operations: readonly OperationInterface[],
	selectedTags: ReadonlySet<string>,
): void {
	if (!selectedTags.size) return;

	const matchedTags = new Set(
		operations.flatMap((operation) =>
			operation.tags().map((tag) => tag.name()),
		),
	);

	const missingTags = [...selectedTags].filter((tag) => !matchedTags.has(tag));

	if (missingTags.length) {
		throw new Error(
			`AsyncAPI receive operation tags not found: ${missingTags.join(", ")}`,
		);
	}
}

function assertSingleConnection(
	operations: readonly OperationInterface[],
): void {
	const connections = new Set(
		operations.map((operation) =>
			operation.extensions().get(connectionExtension)?.value<string>(),
		),
	);

	if (connections.size > 1) {
		throw new Error(
			`Selected AsyncAPI operations span multiple RabbitMQ connections (${[...connections].join(", ")}). Select one connection per generated module.`,
		);
	}
}

function readPublisherOperation(
	operation: OperationInterface,
): RabbitMqPublisherOperation {
	const operationId = operation.id();

	if (!operationId || !/^[$A-Z_a-z][$\w]*$/.test(operationId)) {
		throw new Error(
			`AsyncAPI operation ID "${operationId}" is not a valid TypeScript identifier`,
		);
	}

	const channel = operation.channels()[0];
	const exchange:
		| {
				name?: string;
				type?: string;
				autoDelete?: boolean;
				durable?: boolean;
		  }
		| undefined = channel?.bindings().get("amqp")?.json("exchange");

	if (!exchange?.name) {
		throw new Error(`${operationId} exchange name must be a non-empty string`);
	}

	if (
		exchange.type !== "direct" &&
		exchange.type !== "topic" &&
		exchange.type !== "fanout"
	) {
		throw new Error(
			`${operationId} exchange type must be "direct", "topic", or "fanout"`,
		);
	}

	const routingKey = channel?.address();

	if (typeof routingKey !== "string") {
		throw new Error(`${operationId} channel address must be a string`);
	}

	const message = operation.messages()[0];

	if (!message) {
		throw new Error(`${operationId} must reference a message`);
	}

	const messageType = message
		.extensions()
		.get("x-awilixify-rabbitmq-message-type")
		?.value<unknown>();

	if (typeof messageType !== "string" && messageType !== null) {
		throw new Error(
			`AsyncAPI operation "${operationId}" x-awilixify-rabbitmq-message-type must be a string or null`,
		);
	}

	const payload = message.json<JsonObject>().payload;

	if (
		payload !== undefined &&
		(!payload || typeof payload !== "object" || Array.isArray(payload))
	) {
		throw new Error(`${operationId} message payload must be an object`);
	}

	return {
		routingKey,
		exchange: { ...exchange, name: exchange.name, type: exchange.type },
		messageType,
		operationId,
		payload: payload as JsonObject | undefined,
	};
}
