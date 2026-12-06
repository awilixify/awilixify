import { getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type LockAcquireResult,
	type LockExecutionContext,
	LockLostError,
	LockNotAcquiredError,
	LockShutdownError,
	LockStoreTimeoutError,
} from "../../index.js";
import { DistributedLockService } from "../../lib/locking/distributed-lock.service.js";
import { createLockFixture } from "../helpers/create-lock-fixture.js";
import { createStore } from "../helpers/create-store.js";
import { deferred } from "../helpers/deferred.js";

const { setup: setupFixture, closeApps } = createLockFixture();

const options = { leaseMs: 1_000, renewalIntervalMs: 100 };
const storeKey = JSON.stringify(["distributed-lock", "job"]);

async function setup() {
	const store = createStore();
	const fixture = await setupFixture({
		providers: () => ({
			lockStore: store,
			distributedLockService: { useClass: DistributedLockService },
		}),
	});
	const service = fixture.moduleScope.resolve<DistributedLockService>(
		"distributedLockService",
	);
	const runContext = vi.spyOn(fixture.lockContext, "run");

	return { ...fixture, store, service, runContext };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	try {
		const closing = closeApps();
		await vi.runAllTimersAsync();
		await closing;
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

describe("lock execution", () => {
	it.each([undefined, "custom"])(
		"uses namespace %s and the same owner for acquisition, renewal, and release",
		async (namespace) => {
			const { service, store, runContext } = await setup();

			const work = vi.fn(async (execution: LockExecutionContext) => {
				expect(Object.isFrozen(execution)).toBe(true);
				expect(execution).toEqual({
					key: "job",
					owner: expect.any(String),
					fencingToken: 42,
					signal: expect.any(AbortSignal),
				});
				expect(execution.signal.aborted).toBe(false);
				await vi.advanceTimersByTimeAsync(100);

				return "done";
			});

			await expect(
				service.withLock("job", options, work, namespace),
			).resolves.toBe("done");

			const execution = work.mock.calls[0]?.[0];
			const key = JSON.stringify([namespace ?? "distributed-lock", "job"]);

			expect(runContext).toHaveBeenCalledExactlyOnceWith(
				execution,
				expect.any(Function),
			);
			expect(store.acquire).toHaveBeenCalledExactlyOnceWith(
				key,
				execution?.owner,
				1_000,
			);
			expect(store.renew).toHaveBeenCalledExactlyOnceWith(
				key,
				execution?.owner,
				1_000,
			);
			expect(store.release).toHaveBeenCalledExactlyOnceWith(
				key,
				execution?.owner,
			);
			expect(execution?.signal.reason).toMatchObject({
				name: "AbortError",
				message: "Lock scope ended",
			});
		},
	);

	it.each([false, true])(
		"releases after work fails, async=%s",
		async (asyncWork) => {
			const { service, store } = await setup();

			const error = new LockNotAcquiredError("nested", 1);
			await expect(
				service.withLock("job", options, () => {
					if (asyncWork) return Promise.reject(error);
					throw error;
				}),
			).rejects.toBe(error);
			expect(store.release).toHaveBeenCalledExactlyOnceWith(
				storeKey,
				store.acquire.mock.calls[0]?.[1],
			);
		},
	);

	it("gives separate invocations distinct owners", async () => {
		const { service, store } = await setup();

		await service.withLock("job", options, () => {});
		await service.withLock("job", options, () => {});

		expect(store.acquire.mock.calls[0]?.[1]).not.toBe(
			store.acquire.mock.calls[1]?.[1],
		);
	});

	it("propagates release errors after successful work", async () => {
		const { service, store } = await setup();

		const error = new Error("release failed");
		store.release.mockRejectedValueOnce(error);

		await expect(service.withLock("job", options, () => "done")).rejects.toBe(
			error,
		);
	});

	it.each([false, true])(
		"preserves work and release errors in an AggregateError, async=%s",
		async (asyncWork) => {
			const { service, store } = await setup();

			const workError = new Error("work failed");
			const releaseError = new Error("release failed");
			store.release.mockRejectedValueOnce(releaseError);

			const result = service.withLock("job", options, () => {
				if (asyncWork) return Promise.reject(workError);
				throw workError;
			});

			await expect(result).rejects.toBeInstanceOf(AggregateError);
			await expect(result).rejects.toMatchObject({
				errors: [workError, releaseError],
			});
			expect(store.release).toHaveBeenCalledOnce();
		},
	);
});

describe("acquisition", () => {
	it.each([1, 3])(
		"rejects after %s attempts without waiting after the final refusal",
		async (maxPollAttempts) => {
			const { service, store } = await setup();

			store.acquire.mockResolvedValue({ acquired: false });
			const work = vi.fn();
			const pollIntervalMs = vi.fn(() => 100);
			const result = service.withLock(
				"job",
				{ ...options, maxPollAttempts, pollIntervalMs },
				work,
			);

			const assertion = expect(result).rejects.toEqual(
				new LockNotAcquiredError("job", maxPollAttempts),
			);

			await vi.advanceTimersByTimeAsync((maxPollAttempts - 1) * 100);
			await assertion;

			expect(store.acquire).toHaveBeenCalledTimes(maxPollAttempts);
			expect(pollIntervalMs.mock.calls).toEqual(
				Array.from({ length: maxPollAttempts - 1 }, (_, index) => [index]),
			);
			expect(work).not.toHaveBeenCalled();
			expect(store.release).not.toHaveBeenCalled();
		},
	);

	it.each([100, (index: number) => 100 * 2 ** index])(
		"retries at the configured intervals: %s",
		async (pollIntervalMs) => {
			const { service, store } = await setup();

			store.acquire
				.mockResolvedValueOnce({ acquired: false })
				.mockResolvedValueOnce({ acquired: false });

			const result = service.withLock(
				"job",
				{ ...options, maxPollAttempts: Infinity, pollIntervalMs },
				() => "done",
			);

			await vi.advanceTimersByTimeAsync(99);

			expect(store.acquire).toHaveBeenCalledOnce();

			await vi.advanceTimersByTimeAsync(1);

			expect(store.acquire).toHaveBeenCalledTimes(2);

			await vi.advanceTimersByTimeAsync(
				typeof pollIntervalMs === "number" ? 99 : 199,
			);
			expect(store.acquire).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			await expect(result).resolves.toBe("done");
			expect(store.acquire).toHaveBeenCalledTimes(3);
		},
	);

	it("resets the retry index for each invocation", async () => {
		const { service, store } = await setup();

		const pollIntervalMs = vi.fn(() => 10);

		for (let invocation = 0; invocation < 2; invocation++) {
			store.acquire.mockResolvedValueOnce({ acquired: false });

			const result = service.withLock(
				"job",
				{ ...options, maxPollAttempts: 2, pollIntervalMs },
				() => {},
			);

			await vi.advanceTimersByTimeAsync(10);
			await result;
		}

		expect(pollIntervalMs.mock.calls).toEqual([[0], [0]]);
	});

	it.each([false, true])(
		"stops on a store error, synchronous=%s",
		async (synchronous) => {
			const { service, store } = await setup();

			const error = new Error("store offline");
			store.acquire.mockImplementationOnce(() => {
				if (synchronous) throw error;
				return Promise.reject(error);
			});

			const pollIntervalMs = vi.fn(() => 10);
			const work = vi.fn();

			await expect(
				service.withLock(
					"job",
					{ ...options, maxPollAttempts: Infinity, pollIntervalMs },
					work,
				),
			).rejects.toBe(error);

			expect(store.acquire).toHaveBeenCalledOnce();
			expect(pollIntervalMs).not.toHaveBeenCalled();
			expect(work).not.toHaveBeenCalled();
			expect(store.release).not.toHaveBeenCalled();
		},
	);

	it("propagates errors from the retry strategy without retrying", async () => {
		const { service, store } = await setup();

		store.acquire.mockResolvedValue({ acquired: false });

		const error = new Error("retry failed");
		await expect(
			service.withLock(
				"job",
				{
					...options,
					maxPollAttempts: 2,
					pollIntervalMs: () => {
						throw error;
					},
				},
				vi.fn(),
			),
		).rejects.toBe(error);

		expect(store.acquire).toHaveBeenCalledOnce();
	});

	it.each([null, undefined, {}, { acquired: "yes" }])(
		"rejects malformed store result %j",
		async (result) => {
			const { service, store } = await setup();

			store.acquire.mockResolvedValueOnce(
				result as unknown as LockAcquireResult,
			);
			const work = vi.fn();
			await expect(service.withLock("job", options, work)).rejects.toThrow(
				"LockAcquireResult",
			);

			expect(work).not.toHaveBeenCalled();
			expect(store.release).not.toHaveBeenCalled();
		},
	);

	it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", undefined])(
		"releases an invalid fencing token %s before rejecting",
		async (fencingToken) => {
			const { service, store } = await setup();

			store.acquire.mockResolvedValueOnce({
				acquired: true,
				fencingToken,
			} as LockAcquireResult);

			const work = vi.fn();
			await expect(service.withLock("job", options, work)).rejects.toThrow(
				"positive safe integer fencingToken",
			);
			expect(work).not.toHaveBeenCalled();
			expect(store.release).toHaveBeenCalledExactlyOnceWith(
				storeKey,
				store.acquire.mock.calls[0]?.[1],
			);
		},
	);

	it("releases the lock without running work when acquisition completes after the lease expires", async () => {
		const { service, store, events } = await setup();

		const acquisition = deferred<LockAcquireResult>();
		store.acquire.mockReturnValueOnce(acquisition.promise);
		const work = vi.fn();

		const assertion = expect(
			service.withLock("job", { ...options, storeTimeoutMs: 2_000 }, work),
		).rejects.toBeInstanceOf(LockLostError);

		await vi.advanceTimersByTimeAsync(1_000);
		acquisition.resolve({ acquired: true, fencingToken: 42 });
		await assertion;
		expect(work).not.toHaveBeenCalled();
		expect(store.release).toHaveBeenCalledOnce();
		expect(events.publish).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "lock-lost",
				error: expect.objectContaining({ detectedBy: "deadline" }),
			}),
		);
	});
});

describe("lease integration", () => {
	it("publishes lease loss but waits for work to finish before releasing", async () => {
		const { service, store, events } = await setup();

		const pending = deferred<string>();
		store.renew.mockResolvedValueOnce(false);

		let execution!: LockExecutionContext;

		const result = service.withLock(
			"job",
			options,
			(lock) => {
				execution = lock;
				return pending.promise;
			},
			"custom",
		);
		const settled = vi.fn();
		void result.then(settled);

		try {
			await vi.advanceTimersByTimeAsync(100);

			expect(events.publish).toHaveBeenCalledExactlyOnceWith({
				type: "lock-lost",
				key: "job",
				namespace: "custom",
				owner: execution.owner,
				fencingToken: 42,
				error: execution.signal.reason,
			});
			expect(settled).not.toHaveBeenCalled();
			expect(store.release).not.toHaveBeenCalled();
		} finally {
			pending.resolve("done");
			await expect(result).resolves.toBe("done");
		}
		expect(store.release).toHaveBeenCalledOnce();
	});

	it("waits for a pending renewal to finish before releasing the lock", async () => {
		const { service, store } = await setup();

		const renewal = deferred<boolean>();
		const work = deferred();

		store.renew.mockReturnValueOnce(renewal.promise);

		const result = service.withLock("job", options, () => work.promise);

		await vi.advanceTimersByTimeAsync(100);
		work.resolve();

		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(store.release).not.toHaveBeenCalled();
		} finally {
			renewal.resolve(true);
			await result;
		}
		expect(store.renew).toHaveBeenCalledOnce();
		expect(store.release).toHaveBeenCalledOnce();
	});
});

describe("store timeouts", () => {
	it("rejects when acquisition exceeds the store timeout without retrying", async () => {
		const { service, store } = await setup();

		store.acquire.mockReturnValue(new Promise<never>(() => {}));
		const work = vi.fn();
		const result = service.withLock(
			"job",
			{ ...options, maxPollAttempts: Infinity },
			work,
		);
		const rejected = vi.fn();
		void result.catch(rejected);

		const assertion = expect(result).rejects.toMatchObject({
			name: "LockStoreTimeoutError",
			key: storeKey,
			method: "acquire",
			timeoutMs: 100,
		});

		await vi.advanceTimersByTimeAsync(99);
		expect(rejected).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await assertion;

		expect(store.acquire).toHaveBeenCalledOnce();
		expect(work).not.toHaveBeenCalled();
	});

	it("aborts the execution signal when renewal exceeds the store timeout", async () => {
		const { service, store } = await setup();

		store.renew.mockReturnValueOnce(new Promise<never>(() => {}));
		const work = deferred();
		let execution!: LockExecutionContext;

		const result = service.withLock("job", options, (lock) => {
			execution = lock;
			return work.promise;
		});

		try {
			await vi.advanceTimersByTimeAsync(100);
			expect(store.renew).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(99);
			expect(execution.signal.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);

			expect(execution.signal.aborted).toBe(true);
			expect(execution.signal.reason.cause).toMatchObject({
				name: "LockStoreTimeoutError",
				key: storeKey,
				method: "renew",
				timeoutMs: 100,
			});
		} finally {
			work.resolve();
			await result;
		}
	});

	it("rejects when release exceeds the store timeout", async () => {
		const { service, store } = await setup();

		store.release.mockReturnValueOnce(new Promise<never>(() => {}));

		const result = service.withLock("job", options, () => "done");
		const rejected = vi.fn();
		void result.catch(rejected);

		const assertion = expect(result).rejects.toMatchObject({
			name: "LockStoreTimeoutError",
			key: storeKey,
			method: "release",
			timeoutMs: 100,
		});

		await vi.advanceTimersByTimeAsync(99);
		expect(rejected).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await assertion;

		expect(store.release).toHaveBeenCalledOnce();
	});
});

describe("caller cancellation", () => {
	it("rejects an already-cancelled caller without calling the store", async () => {
		const { service, store } = await setup();

		const caller = new AbortController();
		const reason = new Error("cancelled");
		caller.abort(reason);
		const work = vi.fn();

		await expect(
			service.withLock("job", { ...options, signal: caller.signal }, work),
		).rejects.toBe(reason);

		expect(store.acquire).not.toHaveBeenCalled();
		expect(work).not.toHaveBeenCalled();
	});

	it("does not dispatch acquisition if the caller cancels before the store call", async () => {
		const { service, store } = await setup();

		const caller = new AbortController();
		const reason = new Error("cancelled");
		const work = vi.fn();
		const result = service.withLock(
			"job",
			{ ...options, signal: caller.signal },
			work,
		);

		caller.abort(reason);
		await expect(result).rejects.toBe(reason);

		expect(store.acquire).not.toHaveBeenCalled();
		expect(work).not.toHaveBeenCalled();
		expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
	});

	it("cancels a pending acquisition even if another listener stops propagation", async () => {
		const { service, store } = await setup();

		const acquisition = deferred<LockAcquireResult>();
		store.acquire.mockReturnValueOnce(acquisition.promise);

		const caller = new AbortController();
		caller.signal.addEventListener(
			"abort",
			(event) => event.stopImmediatePropagation(),
			{ once: true },
		);
		const work = vi.fn();
		const result = service.withLock(
			"job",
			{ ...options, signal: caller.signal },
			work,
		);
		const assertion = expect(result).rejects.toBe("cancelled");

		await vi.advanceTimersByTimeAsync(0);
		caller.abort("cancelled");
		await assertion;
		acquisition.resolve({ acquired: false });
		await vi.advanceTimersByTimeAsync(0);

		expect(work).not.toHaveBeenCalled();
		expect(store.release).not.toHaveBeenCalled();
		expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
	});

	it("cancels polling even if another listener stops propagation", async () => {
		const { service, store } = await setup();

		store.acquire.mockResolvedValue({ acquired: false });
		const caller = new AbortController();
		caller.signal.addEventListener(
			"abort",
			(event) => event.stopImmediatePropagation(),
			{ once: true },
		);
		const work = vi.fn();
		const result = service.withLock(
			"job",
			{ ...options, signal: caller.signal, maxPollAttempts: Infinity },
			work,
		);
		const assertion = expect(result).rejects.toBe("cancelled");

		await vi.advanceTimersByTimeAsync(0);
		caller.abort("cancelled");
		await assertion;
		await vi.advanceTimersByTimeAsync(1_000);

		expect(store.acquire).toHaveBeenCalledOnce();
		expect(work).not.toHaveBeenCalled();
		expect(store.release).not.toHaveBeenCalled();
		expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
	});

	it("releases a grant when cancellation races with the store response", async () => {
		const { service, store } = await setup();

		const caller = new AbortController();
		store.acquire.mockImplementationOnce(async () => {
			caller.abort("cancelled");

			return { acquired: true, fencingToken: 42 };
		});

		const work = vi.fn();
		await expect(
			service.withLock("job", { ...options, signal: caller.signal }, work),
		).rejects.toBe("cancelled");

		await vi.advanceTimersByTimeAsync(0);
		expect(work).not.toHaveBeenCalled();
		expect(store.release).toHaveBeenCalledExactlyOnceWith(
			storeKey,
			store.acquire.mock.calls[0]?.[1],
		);
	});

	it("keeps renewing until running work finishes after caller cancellation", async () => {
		const { service, store } = await setup();

		const caller = new AbortController();
		const work = deferred<string>();
		let execution!: LockExecutionContext;

		const result = service.withLock(
			"job",
			{ ...options, signal: caller.signal },
			(lock) => {
				execution = lock;
				return work.promise;
			},
		);

		await vi.advanceTimersByTimeAsync(0);
		caller.abort("cancelled");

		try {
			expect(execution.signal).not.toBe(caller.signal);
			expect(execution.signal.reason).toBe("cancelled");
			await vi.advanceTimersByTimeAsync(100);
			expect(store.renew).toHaveBeenCalledOnce();
			expect(store.release).not.toHaveBeenCalled();
		} finally {
			work.resolve("done");
			await expect(result).resolves.toBe("done");
		}

		expect(store.release).toHaveBeenCalledOnce();
	});

	it("does not abort the caller signal on normal completion", async () => {
		const { service } = await setup();

		const caller = new AbortController();
		const signal = await service.withLock(
			"job",
			{ ...options, signal: caller.signal },
			(lock) => lock.signal,
		);

		expect(signal.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
		expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
	});
});

describe("late acquisition cleanup", () => {
	it.each(["contention", "error"])(
		"ignores late %s without releasing",
		async (outcome) => {
			const { service, store } = await setup();

			const acquisition = deferred<LockAcquireResult>();
			store.acquire.mockReturnValueOnce(acquisition.promise);

			const assertion = expect(
				service.withLock("job", options, vi.fn()),
			).rejects.toBeInstanceOf(LockStoreTimeoutError);

			await vi.advanceTimersByTimeAsync(100);
			await assertion;

			if (outcome === "contention") acquisition.resolve({ acquired: false });
			else acquisition.reject(new Error("late failure"));

			await vi.advanceTimersByTimeAsync(0);
			expect(store.release).not.toHaveBeenCalled();
		},
	);

	it("logs a release failure after a timed-out acquisition grants a lock", async () => {
		const { service, store } = await setup();

		const acquisition = deferred<LockAcquireResult>();
		const error = new Error("release failed");
		store.acquire.mockReturnValueOnce(acquisition.promise);
		store.release.mockRejectedValueOnce(error);

		const assertion = expect(
			service.withLock("job", options, vi.fn()),
		).rejects.toBeInstanceOf(LockStoreTimeoutError);

		await vi.advanceTimersByTimeAsync(100);
		await assertion;
		acquisition.resolve({ acquired: true, fencingToken: 42 });
		await vi.advanceTimersByTimeAsync(0);

		expect(console.error).toHaveBeenCalledExactlyOnceWith(
			`[DistributedLock] late acquisition cleanup failed: ${storeKey}`,
			error,
		);
	});

	it("uses the invocation timeout for releasing a late grant and logs the timeout", async () => {
		const { service, store } = await setup();

		const acquisition = deferred<LockAcquireResult>();
		store.acquire.mockReturnValueOnce(acquisition.promise);
		store.release.mockReturnValueOnce(new Promise<never>(() => {}));

		const assertion = expect(
			service.withLock("job", { ...options, storeTimeoutMs: 20 }, vi.fn()),
		).rejects.toBeInstanceOf(LockStoreTimeoutError);

		await vi.advanceTimersByTimeAsync(20);
		await assertion;
		acquisition.resolve({ acquired: true, fencingToken: 42 });
		await vi.advanceTimersByTimeAsync(20);

		expect(console.error).toHaveBeenCalledExactlyOnceWith(
			`[DistributedLock] late acquisition cleanup failed: ${storeKey}`,
			expect.objectContaining({
				name: "LockStoreTimeoutError",
				method: "release",
				timeoutMs: 20,
			}),
		);
	});
});

describe("shutdown", () => {
	it("waits for late-acquisition cleanup added while active work is draining", async () => {
		const { service, store } = await setup();

		const acquisition = deferred<LockAcquireResult>();
		const lateRelease = deferred<boolean>();

		store.acquire.mockReturnValueOnce(acquisition.promise);
		store.release.mockReturnValueOnce(lateRelease.promise);
		const timedOut = expect(
			service.withLock("job", options, vi.fn()),
		).rejects.toBeInstanceOf(LockStoreTimeoutError);

		await vi.advanceTimersByTimeAsync(100);
		await timedOut;

		// Active work keeps shutdown open until the late grant arrives.
		const work = deferred();
		const active = service.withLock("active", options, () => work.promise);

		await vi.advanceTimersByTimeAsync(0);
		const closing = service.beforeShutdown();
		const closed = vi.fn();
		void closing.then(closed);

		try {
			acquisition.resolve({ acquired: true, fencingToken: 42 });
			await vi.advanceTimersByTimeAsync(0);
			work.resolve();
			await active;
			await vi.advanceTimersByTimeAsync(0);

			expect(closed).not.toHaveBeenCalled();
		} finally {
			work.resolve();
			lateRelease.resolve(true);
			await active;
			await closing;
		}
		expect(closed).toHaveBeenCalledOnce();
	});

	it("rejects new work and queued store dispatches once shutdown begins", async () => {
		const { service, store } = await setup();

		const work = vi.fn();
		const assertion = expect(
			service.withLock("job", options, work),
		).rejects.toBeInstanceOf(LockShutdownError);

		await service.beforeShutdown();
		await assertion;

		await expect(service.withLock("job", options, work)).rejects.toBeInstanceOf(
			LockShutdownError,
		);
		expect(store.acquire).not.toHaveBeenCalled();
		expect(work).not.toHaveBeenCalled();
	});

	it("cancels all polling waits without another attempt", async () => {
		const { service, store } = await setup();

		store.acquire.mockResolvedValue({ acquired: false });
		const assertions = Array.from({ length: 3 }, (_, index) =>
			expect(
				service.withLock(
					`job:${index}`,
					{ ...options, maxPollAttempts: Infinity },
					vi.fn(),
				),
			).rejects.toBeInstanceOf(LockShutdownError),
		);

		await vi.advanceTimersByTimeAsync(0);
		await service.beforeShutdown();

		await Promise.all(assertions);

		await vi.advanceTimersByTimeAsync(1_000);

		expect(store.acquire).toHaveBeenCalledTimes(3);
		expect(store.release).not.toHaveBeenCalled();
	});

	it("signals active work but keeps renewing and waits for its release", async () => {
		const { service, store } = await setup();

		const work = deferred();
		const release = deferred<boolean>();
		store.release.mockReturnValueOnce(release.promise);

		let execution!: LockExecutionContext;
		const result = service.withLock("job", options, (lock) => {
			execution = lock;
			return work.promise;
		});

		await vi.advanceTimersByTimeAsync(0);
		const closing = service.beforeShutdown();
		const closed = vi.fn();
		void closing.then(closed);

		try {
			expect(execution.signal.reason).toBeInstanceOf(LockShutdownError);

			await vi.advanceTimersByTimeAsync(100);

			expect(store.renew).toHaveBeenCalled();
			expect(store.release).not.toHaveBeenCalled();

			work.resolve();
			await vi.advanceTimersByTimeAsync(0);

			expect(store.release).toHaveBeenCalledOnce();
			expect(closed).not.toHaveBeenCalled();
		} finally {
			work.resolve();
			release.resolve(true);
			await result;
			await closing;
		}
		expect(closed).toHaveBeenCalledOnce();
	});

	it("drains cooperative work rejection without rejecting shutdown", async () => {
		const { service, store } = await setup();

		const assertion = expect(
			service.withLock(
				"job",
				options,
				(lock) =>
					new Promise<void>((_resolve, reject) => {
						lock.signal.addEventListener(
							"abort",
							() => reject(lock.signal.reason),
							{ once: true },
						);
					}),
			),
		).rejects.toBeInstanceOf(LockShutdownError);

		await vi.advanceTimersByTimeAsync(0);
		await expect(service.beforeShutdown()).resolves.toBeUndefined();
		await assertion;
		expect(store.release).toHaveBeenCalledOnce();
	});

	it.each([true, false])(
		"rejects acquisition completed during shutdown, acquired=%s",
		async (acquired) => {
			const { service, store } = await setup();

			const acquisition = deferred<LockAcquireResult>();
			store.acquire.mockReturnValueOnce(acquisition.promise);
			const work = vi.fn();

			const assertion = expect(
				service.withLock("job", options, work),
			).rejects.toBeInstanceOf(LockShutdownError);

			await vi.advanceTimersByTimeAsync(0);
			const closing = service.beforeShutdown();

			acquisition.resolve(
				acquired ? { acquired: true, fencingToken: 42 } : { acquired: false },
			);
			await assertion;
			await closing;
			expect(work).not.toHaveBeenCalled();
			expect(store.release).toHaveBeenCalledTimes(acquired ? 1 : 0);
		},
	);

	it.each([false, true])(
		"finishes shutdown at the store timeout when acquisition never responds, callerCancelled=%s",
		async (cancelled) => {
			const { service, store } = await setup();

			store.acquire.mockReturnValueOnce(new Promise<never>(() => {}));

			const caller = new AbortController();
			const result = service.withLock(
				"job",
				{ ...options, signal: caller.signal },
				vi.fn(),
			);

			const assertion = cancelled
				? expect(result).rejects.toBe("cancelled")
				: expect(result).rejects.toBeInstanceOf(LockShutdownError);

			await vi.advanceTimersByTimeAsync(0);

			if (cancelled) caller.abort("cancelled");

			const closing = service.beforeShutdown();
			const closed = vi.fn();
			void closing.then(closed);

			await vi.advanceTimersByTimeAsync(99);
			expect(closed).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await assertion;
			await closing;
			expect(store.release).not.toHaveBeenCalled();
		},
	);
});
