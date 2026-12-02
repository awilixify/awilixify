export class RabbitUnroutableMessageError extends Error {
	constructor(
		readonly exchange: string,
		readonly routingKey: string,
	) {
		super(
			`RabbitMQ could not route message from exchange "${exchange}" with routing key "${routingKey}" to any queue`,
		);
		this.name = "RabbitUnroutableMessageError";
	}
}

export class RabbitConsumerCancelledError extends Error {
	constructor(readonly queueName: string) {
		super(
			`RabbitMQ cancelled the consumer for queue "${queueName}"; restoring subscription`,
		);
		this.name = "RabbitConsumerCancelledError";
	}
}

export class RabbitCleanupError extends AggregateError {
	constructor(errors: Iterable<unknown>) {
		super(errors, "RabbitMQ cleanup failed");
		this.name = "RabbitCleanupError";
	}
}

export class RabbitPublishTimeoutError extends Error {
	constructor() {
		super("RabbitMQ publish timed out");
		this.name = "RabbitPublishTimeoutError";
	}
}

export class MultipleOnRabbitExchangeDecoratorsError extends Error {
	constructor() {
		super("Only one @onRabbitExchange is allowed per method");
		this.name = "MultipleOnRabbitExchangeDecoratorsError";
	}
}

export class RabbitUrlsRequiredError extends Error {
	constructor() {
		super("RabbitMQ requires at least one URL");
		this.name = "RabbitUrlsRequiredError";
	}
}

export class InvalidRabbitBindingError extends Error {
	constructor() {
		super("Invalid RabbitMQ message binding");
		this.name = "InvalidRabbitBindingError";
	}
}

export class InvalidRabbitRoutingKeyError extends Error {
	constructor() {
		super(
			"RabbitMQ routingKey must be a string and is required for direct/topic exchanges; topic message keys must be concrete",
		);
		this.name = "InvalidRabbitRoutingKeyError";
	}
}

export class InvalidRabbitQueueError extends Error {
	constructor() {
		super(
			"RabbitMQ message queue must have a non-empty name and object options and bindingArguments",
		);
		this.name = "InvalidRabbitQueueError";
	}
}

export class InvalidRabbitNativeSubscriptionError extends Error {
	constructor() {
		super(
			'RabbitMQ native subscription must have kind "exchange" and provide a topic exchange',
		);
		this.name = "InvalidRabbitNativeSubscriptionError";
	}
}

export class InvalidRabbitPatternError extends Error {
	constructor() {
		super(
			"RabbitMQ pattern requires a single topic exchange; exchange-only subscriptions require a pattern",
		);
		this.name = "InvalidRabbitPatternError";
	}
}

export class InvalidRabbitAckModeError extends Error {
	constructor() {
		super('RabbitMQ ackMode must be "onSuccess" or "manual"');
		this.name = "InvalidRabbitAckModeError";
	}
}

export class RabbitMessageQueueOwnershipError extends Error {
	constructor() {
		super("Grouped messages must either all declare a queue or all omit it");
		this.name = "RabbitMessageQueueOwnershipError";
	}
}

export class RabbitMessageQueueOverrideError extends Error {
	constructor(option: "queueName" | "queueOptions" | "bindingArguments") {
		super(`${option} cannot be supplied when a message declares its queue`);
		this.name = "RabbitMessageQueueOverrideError";
	}
}

export class RabbitMessageQueueConflictError extends Error {
	constructor() {
		super(
			"Grouped messages must declare the same queue and compatible queue options and binding arguments",
		);
		this.name = "RabbitMessageQueueConflictError";
	}
}

export class RabbitQueueNameRequiredError extends Error {
	constructor() {
		super("RabbitMQ consumer requires queueName");
		this.name = "RabbitQueueNameRequiredError";
	}
}

export class InvalidRabbitPrefetchError extends Error {
	constructor() {
		super("RabbitMQ prefetch must be an integer between 0 and 65535");
		this.name = "InvalidRabbitPrefetchError";
	}
}

export class AmbiguousRabbitBindingsError extends Error {
	constructor() {
		super(
			"RabbitMQ subscription bindings must distinguish messages by exchange and routing key; type metadata does not disambiguate routes",
		);
		this.name = "AmbiguousRabbitBindingsError";
	}
}

export class InvalidRabbitPublishTimeoutError extends Error {
	constructor(option: "publishTimeoutMs" | "timeout" = "timeout") {
		super(`RabbitMQ ${option} must be positive and finite`);
		this.name = "InvalidRabbitPublishTimeoutError";
	}
}

export class RabbitPayloadSerializationError extends Error {
	constructor(options?: ErrorOptions) {
		super("RabbitMQ payload must be JSON serializable", options);
		this.name = "RabbitPayloadSerializationError";
	}
}

export class DuplicateRabbitConsumerQueueError extends Error {
	constructor(queueName: string) {
		super(`Duplicate RabbitMQ consumer queue "${queueName}"`);
		this.name = "DuplicateRabbitConsumerQueueError";
	}
}

export class RabbitPatternRoutingKeyMismatchError extends Error {
	constructor(pattern: string, routingKey: string) {
		super(
			`RabbitMQ pattern "${pattern}" does not match message routing key "${routingKey}"`,
		);
		this.name = "RabbitPatternRoutingKeyMismatchError";
	}
}

export class MessageTooLargeError extends Error {
	constructor(
		readonly sizeBytes: number,
		readonly maxMessageSizeBytes: number,
	) {
		super(
			`Message size ${sizeBytes} bytes exceeds the ${maxMessageSizeBytes}-byte limit`,
		);
		this.name = "MessageTooLargeError";
	}
}
