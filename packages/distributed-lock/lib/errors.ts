export class LockShutdownError extends Error {
	constructor() {
		super("Distributed lock service is shutting down");
		this.name = "LockShutdownError";
	}
}

export class LockNotAcquiredError extends Error {
	constructor(
		public readonly key: string,
		public readonly maxPollAttempts: number,
	) {
		super(
			`Could not acquire distributed lock "${key}" after ${maxPollAttempts} attempts`,
		);
		this.name = "LockNotAcquiredError";
	}
}

export class LockStoreTimeoutError extends Error {
	constructor(
		public readonly key: string,
		public readonly method: "acquire" | "renew" | "release",
		public readonly timeoutMs: number,
	) {
		super(
			`Distributed lock store ${method} timed out after ${timeoutMs}ms: ${key}`,
		);
		this.name = "LockStoreTimeoutError";
	}
}

export class LockLostError extends Error {
	constructor(
		public readonly key: string,
		public readonly detectedBy: "renewal" | "deadline",
		options?: ErrorOptions,
	) {
		super(`Distributed lock lease lost: ${key}`, options);
		this.name = "LockLostError";
	}
}
