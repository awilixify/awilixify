export class InvalidMicroservicesOptionsError extends Error {
	constructor(
		readonly option: string,
		readonly reason: string,
	) {
		super(`Invalid microservices option "${option}": ${reason}`);
		this.name = "InvalidMicroservicesOptionsError";
	}
}

export class MessageValidationError extends Error {
	constructor(cause: unknown) {
		super("Message validation failed", { cause });
		this.name = "MessageValidationError";
	}
}

export class MessageNotPublishableError extends Error {
	constructor() {
		super("Message is not publishable in this module");
		this.name = "MessageNotPublishableError";
	}
}

export class MessageTransportMismatchError extends Error {
	constructor(transport: string, adapterTransport: string) {
		super(
			`Message transport "${transport}" does not match adapter "${adapterTransport}"`,
		);
		this.name = "MessageTransportMismatchError";
	}
}

export class MessagingNotRunningError extends Error {
	constructor() {
		super("Messaging client is not running");
		this.name = "MessagingNotRunningError";
	}
}

export class MessageNotConsumableError extends Error {
	constructor(moduleName?: string) {
		super(
			moduleName
				? `Message is not consumable in module "${moduleName}"`
				: "Message is not consumable in this module",
		);
		this.name = "MessageNotConsumableError";
	}
}

export class MultipleOnMessageDecoratorsError extends Error {
	constructor() {
		super("Only one @onMessage is allowed per method");
		this.name = "MultipleOnMessageDecoratorsError";
	}
}

export class MessagingStartupTimeoutError extends Error {
	constructor() {
		super("Messaging startup timed out waiting for readiness");
		this.name = "MessagingStartupTimeoutError";
	}
}

export class AdapterReadinessUnsupportedError extends Error {
	constructor() {
		super("Messaging adapter does not support waitForReady");
		this.name = "AdapterReadinessUnsupportedError";
	}
}

export class MessagingGracefulShutdownTimeoutError extends Error {
	constructor() {
		super("Messaging graceful shutdown timed out; closing adapter");
		this.name = "MessagingGracefulShutdownTimeoutError";
	}
}

export class EmptyMessageListError extends Error {
	constructor() {
		super("A subscription must declare at least one message");
		this.name = "EmptyMessageListError";
	}
}
export class DuplicateMessageError extends Error {
	constructor() {
		super("A subscription cannot declare the same message twice");
		this.name = "DuplicateMessageError";
	}
}
export class UnknownSubscriptionBindingError extends Error {
	constructor() {
		super("Delivery does not identify a unique configured message binding");
		this.name = "UnknownSubscriptionBindingError";
	}
}

export class InvalidMessageConstructorError extends Error {
	constructor() {
		super(
			"Expected a message constructor, not an exchange or message instance",
		);
		this.name = "InvalidMessageConstructorError";
	}
}
