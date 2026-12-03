import type { OnShutdown } from "awilixify";
import type { LockLostError } from "../errors.js";

export type LockLostEvent = Readonly<{
	type: "lock-lost";
	key: string;
	namespace: string;
	owner: string;
	fencingToken: number;
	error: LockLostError;
}>;

export type InvocationSkippedEvent = Readonly<{
	type: "invocation-skipped";
	key: string;
	moduleName?: string;
	methodName?: string;
	reason: "ownership-unavailable" | "run-lock-unavailable" | "shutdown";
}>;

export type OwnershipSource = "on-one-instance" | "leader-election";

export type OwnershipAcquiredEvent = Readonly<{
	type: "ownership-acquired";
	source: OwnershipSource;
	key: string;
	owner: string;
	fencingToken: number;
}>;

export type OwnershipLostEvent = Readonly<{
	type: "ownership-lost";
	source: OwnershipSource;
	key: string;
	owner: string;
	fencingToken: number;
	reason: "shutdown" | "lease-lost" | "startup-failed" | "stopped";
}>;

export type LockEvent =
	| LockLostEvent
	| InvocationSkippedEvent
	| OwnershipAcquiredEvent
	| OwnershipLostEvent;

export type LockEventListener<TEvent extends LockEvent = LockEvent> = (
	event: TEvent,
) => void | Promise<void>;

export class LockEvents implements OnShutdown {
	private readonly listeners = new Set<LockEventListener>();

	subscribe(listener: LockEventListener): () => void;
	subscribe<TType extends LockEvent["type"]>(
		type: TType,
		listener: LockEventListener<Extract<LockEvent, { type: TType }>>,
	): () => void;

	subscribe<TType extends LockEvent["type"]>(
		typeOrListener: TType | LockEventListener,
		listener?: LockEventListener<Extract<LockEvent, { type: TType }>>,
	): () => void {
		let subscriber: LockEventListener;

		if (typeof typeOrListener === "function") {
			subscriber = typeOrListener;
		} else {
			if (!listener) throw new TypeError("Event listener is required");

			subscriber = (event) => {
				if (event.type === typeOrListener) {
					return listener(event as Extract<LockEvent, { type: TType }>);
				}
			};
		}

		this.listeners.add(subscriber);

		return () => {
			this.listeners.delete(subscriber);
		};
	}

	publish(event: LockEvent): void {
		Object.freeze(event);

		for (const listener of [...this.listeners]) {
			try {
				void Promise.resolve(listener(event)).catch((error) => {
					console.error("[DistributedLock] event listener failed", error);
				});
			} catch (error) {
				console.error("[DistributedLock] event listener failed", error);
			}
		}
	}

	onShutdown(): void {
		this.listeners.clear();
	}
}
