import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type { BeforeShutdown } from "awilixify";
import type { Deps } from "../distributed-lock.module.js";
import {
	LockNotAcquiredError,
	LockShutdownError,
	LockStoreTimeoutError,
} from "../errors.js";
import {
	type ResolvedLockOptions,
	resolveLockOptions,
	resolvePollIntervalMs,
} from "../resolve-lock-options.js";
import type { LockOptions } from "./distributed-lock.decorator.js";
import type { LockExecutionContext } from "./lock-context.js";
import { LockLease } from "./lock-lease.js";

export class DistributedLockService implements BeforeShutdown {
	private stopping = false;
	private readonly pendingTasks = new Set<Promise<unknown>>();
	private readonly leases = new Set<LockLease>();
	private readonly acquireRetryCancellations = new Set<() => void>();
	private shutdownPromise: Promise<void> | undefined;

	constructor(
		private readonly lockStore: Deps["lockStore"],
		private readonly lockContext: Deps["lockContext"],
		private readonly lockConfig: Deps["lockConfig"],
		private readonly lockEvents: Deps["lockEvents"],
	) {}

	async withLock<T>(
		key: string,
		options: LockOptions,
		work: (lock: LockExecutionContext) => T | Promise<T>,
		namespace = "distributed-lock",
	): Promise<T> {
		this.throwIfShuttingDown();

		const pending = this.runWithLock({
			options: resolveLockOptions(key, options, this.lockConfig.storeTimeoutMs),
			work,
			namespace,
		});

		this.pendingTasks.add(pending);
		void pending.then(
			() => this.pendingTasks.delete(pending),
			() => this.pendingTasks.delete(pending),
		);

		return pending;
	}

	beforeShutdown(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;

		this.shutdownPromise = Promise.resolve().then(async () => {
			while (this.pendingTasks.size > 0) {
				await Promise.allSettled([...this.pendingTasks]);
			}
		});
		this.stopping = true;

		for (const cancel of this.acquireRetryCancellations) cancel();

		// Request cancellation, but keep ownership until each callback finishes.
		for (const lease of this.leases) {
			lease.controller.abort(new LockShutdownError());
		}

		return this.shutdownPromise;
	}

	private async runWithLock<T>({
		options: lockOptions,
		work,
		namespace = "distributed-lock",
	}: {
		options: ResolvedLockOptions;
		work: (lock: LockExecutionContext) => T | Promise<T>;
		namespace?: string;
	}): Promise<T> {
		lockOptions.signal?.throwIfAborted();

		const lockKey = JSON.stringify([namespace, lockOptions.key]);
		const owner = randomUUID();
		// Try up to maxPollAttempts, then reject without running the callback if still locked.
		const acquisition = await this.tryAcquireLock(
			lockKey,
			owner,
			lockOptions,
		).catch((cause) => {
			lockOptions.signal?.throwIfAborted();
			this.throwIfShuttingDown();

			throw cause;
		});

		if (!acquisition) {
			lockOptions.signal?.throwIfAborted();
			this.throwIfShuttingDown();

			throw new LockNotAcquiredError(
				lockOptions.key,
				lockOptions.maxPollAttempts,
			);
		}

		let lease: LockLease | undefined;
		let outcome: { value: T } | { error: unknown };

		try {
			lockOptions.signal?.throwIfAborted();
			this.throwIfShuttingDown();

			lease = new LockLease({
				onLost: (error) =>
					this.lockEvents.publish({
						type: "lock-lost",
						key: lockOptions.key,
						namespace,
						owner,
						fencingToken: acquisition.fencingToken,
						error,
					}),
				renew: (leaseMs) =>
					this.withTimeout({
						key: lockKey,
						method: "renew",
						timeoutMs: lockOptions.storeTimeoutMs,
						call: () => this.lockStore.renew(lockKey, owner, leaseMs),
					}),
				options: lockOptions,
				startedAt: acquisition.startedAt,
			});
			this.leases.add(lease);

			const execution: LockExecutionContext = Object.freeze({
				key: lockOptions.key,
				owner,
				fencingToken: acquisition.fencingToken,
				signal: lockOptions.signal
					? AbortSignal.any([lease.signal, lockOptions.signal])
					: lease.signal,
			});

			// If a 1s lease's acquisition  response arrives after 2s,
			// The lease is already marked expired. Do not start work.
			execution.signal.throwIfAborted();
			lease.scheduleRenewal();

			outcome = {
				value: await this.lockContext.run(execution, () => work(execution)),
			};
		} catch (error) {
			outcome = { error };
		}

		if (lease) this.leases.delete(lease);

		try {
			await lease?.stop();
			await this.releaseLock(lockKey, owner, lockOptions.storeTimeoutMs);
		} catch (cleanupError) {
			if ("error" in outcome) {
				throw new AggregateError(
					[outcome.error, cleanupError],
					`Lock execution and cleanup failed: ${lockOptions.key}`,
				);
			}

			throw cleanupError;
		}

		if ("error" in outcome) throw outcome.error;

		return outcome.value;
	}

	private throwIfShuttingDown(): void {
		if (this.stopping) throw new LockShutdownError();
	}

	private async tryAcquireLock(
		lockKey: string,
		owner: string,
		options: ResolvedLockOptions,
	) {
		const { pollIntervalMs, maxPollAttempts } = options;

		for (let attempt = 0; attempt < maxPollAttempts; attempt++) {
			options.signal?.throwIfAborted();
			this.throwIfShuttingDown();
			// Count from before the request, so network latency cannot extend our local lease.
			const startedAt = performance.now();

			const result = await this.withTimeout({
				key: lockKey,
				method: "acquire",
				timeoutMs: options.storeTimeoutMs,
				signal: options.signal,
				call: () => {
					this.throwIfShuttingDown();

					return this.lockStore.acquire(lockKey, owner, options.leaseMs);
				},
				onLateResult: async (result) => {
					// A timed-out caller must never keep a lease granted after it stopped waiting.
					if (result.acquired)
						await this.releaseLock(lockKey, owner, options.storeTimeoutMs);
				},
			});

			if (!result || typeof result.acquired !== "boolean") {
				throw new Error("LockStore must return a LockAcquireResult");
			}

			if (!result.acquired) {
				// Pause the loop before retrying; skip the wait after the final attempt.
				if (attempt + 1 < maxPollAttempts) {
					options.signal?.throwIfAborted();
					this.throwIfShuttingDown();

					await this.waitBeforeAcquireRetry(
						resolvePollIntervalMs(pollIntervalMs, attempt),
						options.signal,
					);
				}

				continue;
			}

			if (
				!Number.isSafeInteger(result.fencingToken) ||
				result.fencingToken <= 0
			) {
				await this.releaseLock(lockKey, owner, options.storeTimeoutMs);

				throw new Error(
					"LockStore must return a positive safe integer fencingToken",
				);
			}

			return { fencingToken: result.fencingToken, startedAt };
		}
	}

	private waitBeforeAcquireRetry(
		intervalMs: number,
		signal?: AbortSignal,
	): Promise<void> {
		return new Promise((resolve, reject) => {
			signal?.throwIfAborted();
			this.throwIfShuttingDown();
			let abortListener: ReturnType<typeof addAbortListener> | undefined;

			const cancel = () => {
				clearTimeout(timer);
				abortListener?.[Symbol.dispose]();
				this.acquireRetryCancellations.delete(cancel);
				reject(signal?.aborted ? signal.reason : new LockShutdownError());
			};
			const timer = setTimeout(() => {
				abortListener?.[Symbol.dispose]();
				this.acquireRetryCancellations.delete(cancel);
				resolve();
			}, intervalMs);

			if (signal) abortListener = addAbortListener(signal, cancel);

			this.acquireRetryCancellations.add(cancel);
		});
	}

	private releaseLock(
		lockKey: string,
		owner: string,
		timeoutMs: number,
	): Promise<boolean> {
		return this.withTimeout({
			key: lockKey,
			method: "release",
			timeoutMs,
			call: () => this.lockStore.release(lockKey, owner),
		});
	}

	private async withTimeout<T>({
		key,
		method,
		timeoutMs,
		signal,
		call,
		onLateResult,
	}: {
		key: string;
		method: "acquire" | "renew" | "release";
		timeoutMs: number;
		signal?: AbortSignal;
		call: () => Promise<T>;
		onLateResult?: (result: T) => Promise<void>;
	}): Promise<T> {
		signal?.throwIfAborted();

		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let abortListener: ReturnType<typeof addAbortListener> | undefined;
		let stoppedWaiting = false;
		let keepTimeoutUntilSettled = false;

		const pending = Promise.resolve().then(() => {
			signal?.throwIfAborted();

			return call();
		});

		const timeout = new Promise<never>((_, reject) => {
			timeoutTimer = setTimeout(() => {
				stoppedWaiting = true;
				reject(new LockStoreTimeoutError(key, method, timeoutMs));
			}, timeoutMs);
		});
		const cancelled = new Promise<never>((_, reject) => {
			if (signal)
				abortListener = addAbortListener(signal, () => {
					stoppedWaiting = true;
					reject(signal.reason);
				});
		});

		try {
			return await Promise.race([pending, timeout, cancelled]);
		} catch (cause) {
			if (!stoppedWaiting || !onLateResult) throw cause;

			keepTimeoutUntilSettled = true;
			// Observe after losing the race, even if acquisition has already settled.
			void pending.then(
				(result) => {
					const cleanup = onLateResult(result).catch((error) => {
						console.error(
							`[DistributedLock] late acquisition cleanup failed: ${key}`,
							error,
						);
					});
					this.pendingTasks.add(cleanup);

					void cleanup.then(
						() => this.pendingTasks.delete(cleanup),
						() => this.pendingTasks.delete(cleanup),
					);
				},
				() => {},
			);

			// Shutdown observes cancelled I/O up to its original deadline, not forever.
			const acquisitionSettled = Promise.race([pending, timeout])
				.then(
					() => {},
					() => {},
				)
				.finally(() => clearTimeout(timeoutTimer));

			this.pendingTasks.add(acquisitionSettled);

			void acquisitionSettled.then(
				() => this.pendingTasks.delete(acquisitionSettled),
				() => this.pendingTasks.delete(acquisitionSettled),
			);

			throw cause;
		} finally {
			if (!keepTimeoutUntilSettled) clearTimeout(timeoutTimer);

			abortListener?.[Symbol.dispose]();
		}
	}
}
