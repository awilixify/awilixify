import { distributedLockStateUpdater } from "./distributed-lock.metadata.js";

type LockTimingOptions = {
	leaseMs: number;
	/** Maximum duration of each store call. Defaults to the module's storeTimeoutMs. */
	storeTimeoutMs?: number;
	/** Retry delay in ms, or a function receiving the zero-based retry index. Defaults to 1,000 ms. */
	pollIntervalMs?: number | ((retryIndex: number) => number);
	/** Total acquisition attempts, including the first. Defaults to 1; Infinity keeps polling. */
	maxPollAttempts?: number;
	/** Defaults to one third of leaseMs, rounded down and bounded by Node's timer limit. */
	renewalIntervalMs?: number;
	/** Caps total lock ownership, not job execution. Must be >= leaseMs. */
	maxHoldMs?: number;
};

export type LockOptions = LockTimingOptions & {
	/** Optional caller cancellation, combined with the lease's execution signal. */
	signal?: AbortSignal;
};

export type DistributedLockConfig<TArgs extends unknown[] = unknown[]> =
	LockTimingOptions & {
		key: (...args: TArgs) => string;
		/** Resolves optional caller cancellation from this invocation's arguments. */
		signal?: (...args: TArgs) => AbortSignal | undefined;
	};

export type SkippableReturn<TReturn> =
	undefined extends Awaited<TReturn> ? unknown : never;

export function DistributedLock<TArgs extends unknown[]>(
	options: DistributedLockConfig<TArgs>,
) {
	return function decorate<TThis, TReturn>(
		_target: ((this: TThis, ...args: TArgs) => TReturn) &
			SkippableReturn<TReturn>,
		context: ClassMethodDecoratorContext<
			TThis,
			(this: TThis, ...args: TArgs) => TReturn
		>,
	): void {
		distributedLockStateUpdater.update(context, {
			method: (previous) => ({ ...previous, lock: options }),
		});
	};
}
