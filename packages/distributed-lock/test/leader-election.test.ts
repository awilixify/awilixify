import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DistributedLock,
	LeaderElection,
	type LockExecutionContext,
	LockNotAcquiredError,
	LockShutdownError,
	OnOneInstance,
} from "../index.js";
import { LeaderElectionService } from "../lib/leader-election/leader-election.service.js";
import { createLockFixture } from "./helpers/create-lock-fixture.js";
import { deferred } from "./helpers/deferred.js";

const { setup: setupFixture, closeApps } = createLockFixture();

const options = { key: "feed", leaseMs: 1_000 };

async function setup(controllers: (new () => object)[] = []) {
	const leases: AbortController[] = [];
	const contexts: LockExecutionContext[] = [];

	const fixture = await setupFixture({
		controllers,
		providers: ({ lockService }) => {
			vi.mocked(lockService.withLock).mockImplementation(
				async (key, options, work) => {
					const lease = new AbortController();
					const context: LockExecutionContext = {
						key,
						owner: "worker",
						fencingToken: 42,
						signal: AbortSignal.any([
							lease.signal,
							...(options.signal ? [options.signal] : []),
						]),
					};
					leases.push(lease);
					contexts.push(context);

					return work(context);
				},
			);

			return {
				leaderElectionService: {
					useClass: LeaderElectionService,
					eager: true,
				},
			};
		},
	});

	const service = fixture.moduleScope.resolve<LeaderElectionService>(
		"leaderElectionService",
	);

	return { ...fixture, service, leases, contexts };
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

describe("election registration", () => {
	it("starts only on request and delegates resolved options to the leader-election namespace", async () => {
		const { service, lockService, contexts } = await setup();

		const hook = vi.fn();
		const registration = service.register(options, hook);
		service.afterInit();
		expect(lockService.withLock).not.toHaveBeenCalled();

		registration.start();
		registration.start();
		await vi.advanceTimersByTimeAsync(0);

		expect(lockService.withLock).toHaveBeenCalledExactlyOnceWith(
			"feed",
			expect.objectContaining({
				key: "feed",
				leaseMs: 1_000,
				storeTimeoutMs: 100,
				signal: expect.any(AbortSignal),
			}),
			expect.any(Function),
			"leader-election",
		);
		expect(hook).toHaveBeenCalledExactlyOnceWith(contexts[0]);
	});

	it("starts queued startup registrations after initialization without awaiting leadership", async () => {
		const { service, lockService } = await setup();

		service.registerOnStartup(options, vi.fn());
		expect(lockService.withLock).not.toHaveBeenCalled();

		expect(service.afterInit()).toBeUndefined();
		service.afterInit();
		await vi.advanceTimersByTimeAsync(0);
		expect(lockService.withLock).toHaveBeenCalledOnce();
	});

	it("rejects duplicate keys until the registration is stopped", async () => {
		const { service, lockService } = await setup();

		const first = service.register(options, vi.fn());
		expect(() => service.register(options, vi.fn())).toThrow(
			'Leader election "feed" is already registered',
		);

		await first.stop();

		service.register(options, vi.fn()).start();
		await vi.advanceTimersByTimeAsync(0);
		expect(lockService.withLock).toHaveBeenCalledOnce();
	});

	it("does not restart a stopped registration", async () => {
		const { service, lockService } = await setup();

		const registration = service.register(options, vi.fn());

		await registration.stop();
		registration.start();
		await vi.advanceTimersByTimeAsync(0);

		expect(lockService.withLock).not.toHaveBeenCalled();
	});
});

describe("campaigns and leadership", () => {
	it.each([
		{ error: new LockNotAcquiredError("feed", 1), logs: false },
		{ error: new LockShutdownError(), logs: false },
		{ error: new Error("acquisition failed"), logs: true },
	])(
		"retries acquisition after $error without invoking the hook early",
		async ({ error, logs }) => {
			const { service, lockService, events } = await setup();

			lockService.withLock.mockRejectedValueOnce(error);
			const hook = vi.fn();
			service.register({ ...options, renewalIntervalMs: 50 }, hook).start();
			await vi.advanceTimersByTimeAsync(49);

			expect(lockService.withLock).toHaveBeenCalledOnce();
			expect(hook).not.toHaveBeenCalled();
			expect(events.publish).not.toHaveBeenCalled();

			if (logs)
				expect(console.error).toHaveBeenCalledWith(
					"[DistributedLock] leader election failed: feed",
					error,
				);
			else expect(console.error).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(1);
			expect(lockService.withLock).toHaveBeenCalledTimes(2);
			expect(hook).toHaveBeenCalledOnce();
		},
	);

	it.each([false, true])(
		"holds leadership after the hook succeeds, async=%s",
		async (asyncHook) => {
			const { service, lockService, contexts, events } = await setup();

			const hook = vi.fn(() =>
				asyncHook ? Promise.resolve("ready") : "ready",
			);
			service.register(options, hook).start();
			await vi.advanceTimersByTimeAsync(1_000);

			expect(hook).toHaveBeenCalledOnce();
			expect(lockService.withLock).toHaveBeenCalledOnce();
			expect(events.publish).toHaveBeenCalledExactlyOnceWith({
				type: "ownership-acquired",
				source: "leader-election",
				key: "feed",
				owner: "worker",
				fencingToken: 42,
			});
			expect(contexts[0]?.signal.aborted).toBe(false);
		},
	);

	it.each([false, true])(
		"steps down and retries after a failed hook, async=%s",
		async (asyncHook) => {
			const { service, lockService, contexts, events } = await setup();

			const error = new Error("startup failed");
			const hook = vi.fn<() => unknown>(() => {
				if (asyncHook) return Promise.reject(error);
				throw error;
			});
			service.register({ ...options, renewalIntervalMs: 50 }, hook).start();
			await vi.advanceTimersByTimeAsync(0);

			expect(contexts[0]?.signal.reason).toBe(error);
			expect(events.publish.mock.calls.map(([event]) => event)).toEqual([
				{
					type: "ownership-acquired",
					source: "leader-election",
					key: "feed",
					owner: "worker",
					fencingToken: 42,
				},
				{
					type: "ownership-lost",
					source: "leader-election",
					key: "feed",
					owner: "worker",
					fencingToken: 42,
					reason: "startup-failed",
				},
			]);
			expect(console.error).toHaveBeenCalledWith(
				"[DistributedLock] leadership hook failed: feed",
				error,
			);
			hook.mockImplementation(() => undefined);

			await vi.advanceTimersByTimeAsync(50);
			expect(lockService.withLock).toHaveBeenCalledTimes(2);
			expect(hook).toHaveBeenCalledTimes(2);
		},
	);

	it("reports lease loss and resumes campaigning", async () => {
		const { service, lockService, leases, events } = await setup();

		const hook = vi.fn();
		service.register({ ...options, renewalIntervalMs: 50 }, hook).start();
		await vi.advanceTimersByTimeAsync(0);

		leases[0]?.abort(new Error("lease lost"));
		await vi.advanceTimersByTimeAsync(0);
		expect(events.publish).toHaveBeenLastCalledWith({
			type: "ownership-lost",
			source: "leader-election",
			key: "feed",
			owner: "worker",
			fencingToken: 42,
			reason: "lease-lost",
		});
		await vi.advanceTimersByTimeAsync(50);
		expect(lockService.withLock).toHaveBeenCalledTimes(2);
		expect(hook).toHaveBeenCalledTimes(2);
	});
});

describe("stopping elections", () => {
	it("cancels the scheduled acquisition retry when a registration is stopped", async () => {
		const { service, lockService } = await setup();

		lockService.withLock.mockRejectedValue(new LockNotAcquiredError("feed", 1));
		const hook = vi.fn();
		const registration = service.register(options, hook);
		registration.start();
		await vi.advanceTimersByTimeAsync(0);

		await registration.stop();
		registration.start();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(lockService.withLock).toHaveBeenCalledOnce();
		expect(hook).not.toHaveBeenCalled();
	});

	it("aborts leadership but waits for the hook before freeing its key", async () => {
		const { service, contexts, events } = await setup();

		const pending = deferred();
		const registration = service.register(options, () => pending.promise);
		registration.start();
		await vi.advanceTimersByTimeAsync(0);

		const stopping = registration.stop();
		const settled = vi.fn();
		void stopping.then(settled);

		try {
			expect(registration.stop()).toBe(stopping);

			await vi.advanceTimersByTimeAsync(0);

			expect(contexts[0]?.signal.aborted).toBe(true);
			expect(events.publish).toHaveBeenLastCalledWith(
				expect.objectContaining({ type: "ownership-lost", reason: "stopped" }),
			);
			expect(settled).not.toHaveBeenCalled();
			expect(() => service.register(options, vi.fn())).toThrow(
				"already registered",
			);
		} finally {
			pending.resolve();
			await stopping;
		}
		expect(() => service.register(options, vi.fn())).not.toThrow();
	});

	it.each(["stopped", "shutdown"] as const)(
		"keeps the %s reason when a pending hook rejects after cancellation",
		async (reason) => {
			const { service, events } = await setup();

			const pending = deferred();
			const hook = vi.fn(() => pending.promise);
			const registration = service.register(options, hook);

			registration.start();
			await vi.advanceTimersByTimeAsync(0);

			const stopping =
				reason === "stopped" ? registration.stop() : service.beforeShutdown();
			pending.reject(new Error("hook rejected after cancellation"));
			await stopping;

			expect(hook).toHaveBeenCalledOnce();
			expect(events.publish.mock.calls.map(([event]) => event)).toEqual([
				expect.objectContaining({ type: "ownership-acquired" }),
				expect.objectContaining({ type: "ownership-lost", reason }),
			]);
			expect(console.error).not.toHaveBeenCalled();
		},
	);

	it("cancels an in-flight campaign and waits for it to settle without retrying", async () => {
		const { service, lockService, events } = await setup();

		const acquisition = deferred();
		lockService.withLock.mockReturnValueOnce(acquisition.promise);
		const hook = vi.fn();
		const registration = service.register(options, hook);

		registration.start();

		const stopping = registration.stop();
		expect(lockService.withLock.mock.calls[0]?.[1].signal?.aborted).toBe(true);
		acquisition.resolve();
		await stopping;
		await vi.advanceTimersByTimeAsync(1_000);

		expect(lockService.withLock).toHaveBeenCalledOnce();
		expect(hook).not.toHaveBeenCalled();
		expect(events.publish).not.toHaveBeenCalled();
	});

	it("returns the same stop promise to reentrant ownership-lost listeners", async () => {
		const { service, events } = await setup();

		const registration = service.register(options, vi.fn());
		let nestedStop: Promise<void> | undefined;
		events.publish.mockImplementation((event) => {
			if (event.type === "ownership-lost") nestedStop = registration.stop();
		});
		registration.start();
		await vi.advanceTimersByTimeAsync(0);

		const stopping = registration.stop();
		expect(nestedStop).toBe(stopping);
		await stopping;
	});

	it("stops active and idle registrations on shutdown and rejects further work", async () => {
		const { service, events, lockService } = await setup();

		const active = service.register(options, vi.fn());
		const idle = service.register({ ...options, key: "idle" }, vi.fn());
		service.registerOnStartup({ ...options, key: "queued" }, vi.fn());

		active.start();
		await vi.advanceTimersByTimeAsync(0);

		await service.beforeShutdown();
		service.afterInit();
		expect(events.publish).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "ownership-lost", reason: "shutdown" }),
		);
		expect(lockService.withLock).toHaveBeenCalledOnce();
		expect(() => service.register(options, vi.fn())).toThrow(LockShutdownError);
		expect(() => active.start()).toThrow(LockShutdownError);
		expect(() => idle.start()).toThrow(LockShutdownError);
	});
});

describe("LeaderElection decorator", () => {
	it("registers the decorated method for startup with its options and context", async () => {
		const register = vi
			.spyOn(LeaderElectionService.prototype, "registerOnStartup")
			.mockImplementation(() => {});
		const hook = vi.fn();
		class Feed {
			@LeaderElection(options)
			start(context: LockExecutionContext) {
				hook(context);
			}
		}
		const { lockService } = await setup([Feed]);

		expect(register).toHaveBeenCalledExactlyOnceWith(
			options,
			expect.any(Function),
		);
		expect(lockService.withLock).not.toHaveBeenCalled();

		const context: LockExecutionContext = {
			key: "feed",
			owner: "worker",
			fencingToken: 42,
			signal: new AbortController().signal,
		};
		await register.mock.calls[0]?.[1](context);
		expect(hook).toHaveBeenCalledExactlyOnceWith(context);
	});

	it.each([
		class ExecutionLock {
			@LeaderElection(options)
			@DistributedLock({ key: () => "feed", leaseMs: 1_000 })
			start() {}
		},
		class InstanceOwnership {
			@LeaderElection(options)
			@OnOneInstance(options)
			start() {}
		},
	])("rejects conflicting lock decorators on %s", async (controller) => {
		const register = vi.spyOn(
			LeaderElectionService.prototype,
			"registerOnStartup",
		);
		await expect(setup([controller])).rejects.toThrow(
			"cannot use @DistributedLock() or @OnOneInstance()",
		);
		expect(register).not.toHaveBeenCalled();
	});
});
