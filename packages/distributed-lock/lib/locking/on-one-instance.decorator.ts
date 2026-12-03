import type { SkippableReturn } from "./distributed-lock.decorator.js";
import { distributedLockStateUpdater } from "./distributed-lock.metadata.js";

export type OnOneInstanceOptions = {
	/** Stable job identity shared by every replica. */
	key: string;
	leaseMs: number;
	/** Defaults to one third of leaseMs, rounded down and bounded by Node's timer limit. */
	renewalIntervalMs?: number;
	/** Maximum duration of each store call. Defaults to the module's storeTimeoutMs. */
	storeTimeoutMs?: number;
	/** Retain ownership during shutdown until this duration after an invocation starts. Defaults to 1,000 ms. */
	minOwnershipMsAfterInvocation?: number;
};

export function OnOneInstance(options: OnOneInstanceOptions) {
	return function decorate<TThis, TArgs extends unknown[], TReturn>(
		_target: ((this: TThis, ...args: TArgs) => TReturn) &
			SkippableReturn<TReturn>,
		context: ClassMethodDecoratorContext<
			TThis,
			(this: TThis, ...args: TArgs) => TReturn
		>,
	): void {
		distributedLockStateUpdater.update(context, {
			method: (previous) => ({ ...previous, instanceOwnership: options }),
		});
	};
}
