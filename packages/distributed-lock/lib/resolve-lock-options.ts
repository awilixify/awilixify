import type { LockOptions } from "./locking/distributed-lock.decorator.js";
import type { OnOneInstanceOptions } from "./locking/on-one-instance.decorator.js";

export type ResolvedLockOptions = LockOptions & { key: string } & Required<
		Pick<
			LockOptions,
			| "pollIntervalMs"
			| "maxPollAttempts"
			| "storeTimeoutMs"
			| "renewalIntervalMs"
		>
	>;

export function resolveOwnershipOptions(
	options: OnOneInstanceOptions,
	moduleStoreTimeoutMs = 10_000,
): ResolvedLockOptions & { minOwnershipMsAfterInvocation: number } {
	const { minOwnershipMsAfterInvocation = 1_000 } = options;

	if (
		!Number.isSafeInteger(minOwnershipMsAfterInvocation) ||
		minOwnershipMsAfterInvocation < 0 ||
		minOwnershipMsAfterInvocation > 2_147_483_647
	) {
		throw new Error(
			"minOwnershipMsAfterInvocation must be a non-negative safe integer within the timer limit",
		);
	}

	return {
		...resolveLockOptions(options.key, options, moduleStoreTimeoutMs),
		minOwnershipMsAfterInvocation,
	};
}

export function resolveLockOptions(
	key: string,
	options: LockOptions,
	moduleStoreTimeoutMs = 10_000,
): ResolvedLockOptions {
	if (typeof key !== "string" || !key) {
		throw new Error("Distributed lock key must be a non-empty string");
	}

	if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs <= 1) {
		throw new Error("leaseMs must be a safe integer greater than 1");
	}

	const {
		pollIntervalMs = 1_000,
		maxPollAttempts = 1,
		renewalIntervalMs = Math.min(
			Math.max(1, Math.floor(options.leaseMs / 3)),
			2_147_483_647,
		),
		maxHoldMs,
		storeTimeoutMs = moduleStoreTimeoutMs,
	} = options;
	const resolvedOptions = {
		...options,
		key,
		pollIntervalMs,
		maxPollAttempts,
		storeTimeoutMs,
		renewalIntervalMs,
	};

	if (
		!Number.isSafeInteger(storeTimeoutMs) ||
		storeTimeoutMs <= 0 ||
		storeTimeoutMs > 2_147_483_647
	) {
		throw new Error(
			"storeTimeoutMs must be a positive safe integer within the timer limit",
		);
	}

	if (typeof pollIntervalMs !== "function") {
		resolvePollIntervalMs(pollIntervalMs, 0);
	}

	if (
		maxPollAttempts !== Infinity &&
		(!Number.isSafeInteger(maxPollAttempts) || maxPollAttempts <= 0)
	) {
		throw new Error(
			"maxPollAttempts must be a positive safe integer or Infinity",
		);
	}

	if (
		maxHoldMs !== undefined &&
		(!Number.isSafeInteger(maxHoldMs) || maxHoldMs < options.leaseMs)
	) {
		throw new Error(
			"maxHoldMs must be a safe integer greater than or equal to leaseMs",
		);
	}

	if (
		!Number.isSafeInteger(renewalIntervalMs) ||
		renewalIntervalMs <= 0 ||
		renewalIntervalMs >= options.leaseMs ||
		renewalIntervalMs > 2_147_483_647
	) {
		throw new Error(
			"renewalIntervalMs must be a positive safe integer below leaseMs and within the timer limit",
		);
	}

	return resolvedOptions;
}

export function resolvePollIntervalMs(
	pollIntervalMs: NonNullable<LockOptions["pollIntervalMs"]>,
	retryIndex: number,
): number {
	const intervalMs =
		typeof pollIntervalMs === "function"
			? pollIntervalMs(retryIndex)
			: pollIntervalMs;

	if (
		!Number.isSafeInteger(intervalMs) ||
		intervalMs <= 0 ||
		intervalMs > 2_147_483_647
	) {
		throw new Error(
			"pollIntervalMs must be a positive safe integer within the timer limit",
		);
	}

	return intervalMs;
}
