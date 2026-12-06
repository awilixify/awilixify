import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type LockExecutionContext,
	LockNotAcquiredError,
	LockShutdownError,
} from "../../index.js";
import { InstanceOwnershipService } from "../../lib/locking/instance-ownership.service.js";
import { createLockFixture } from "../helpers/create-lock-fixture.js";
import { deferred } from "../helpers/deferred.js";

const { setup: setupFixture, closeApps } = createLockFixture();
const options = { key: "job", leaseMs: 1_000 };
const leases: AbortController[] = [];

async function setup() {
	const contexts: LockExecutionContext[] = [];
	const released = vi.fn();

	const fixture = await setupFixture({
		providers: ({ lockService }) => {
			vi.mocked(lockService.withLock).mockImplementation(
				async (key, _options, work) => {
					const lease = new AbortController();
					const context: LockExecutionContext = {
						key,
						owner: `worker-${contexts.length}`,
						fencingToken: contexts.length + 1,
						signal: lease.signal,
					};
					leases.push(lease);
					contexts.push(context);

					try {
						return await work(context);
					} finally {
						released(context);
					}
				},
			);

			return {
				instanceOwnershipService: { useClass: InstanceOwnershipService },
			};
		},
	});

	const service = fixture.moduleScope.resolve<InstanceOwnershipService>(
		"instanceOwnershipService",
	);
	const runContext = vi.spyOn(fixture.lockContext, "run");

	return { ...fixture, service, contexts, released, runContext };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	try {
		for (const lease of leases.splice(0)) lease.abort(new LockShutdownError());
		const closing = closeApps();
		await vi.runAllTimersAsync();
		await closing;
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

describe("ownership acquisition", () => {
	it("delegates resolved options to the ownership namespace and enters the shared context", async () => {
		const { service, lockService, contexts, runContext, events, released } =
			await setup();

		const work = vi.fn(() => "done");

		await expect(service.runOnOneInstance(options, work)).resolves.toBe("done");

		expect(lockService.withLock).toHaveBeenCalledExactlyOnceWith(
			"job",
			expect.objectContaining(options),
			expect.any(Function),
			"instance-ownership",
		);
		expect(work).toHaveBeenCalledExactlyOnceWith(contexts[0]);
		expect(runContext).toHaveBeenCalledExactlyOnceWith(
			contexts[0],
			expect.any(Function),
		);
		expect(events.publish).toHaveBeenCalledExactlyOnceWith({
			type: "ownership-acquired",
			source: "on-one-instance",
			key: "job",
			owner: "worker-0",
			fencingToken: 1,
		});
		expect(released).not.toHaveBeenCalled();
	});

	it("reuses idle ownership without another acquisition or event", async () => {
		const { service, lockService, contexts, events, released } = await setup();

		await service.runOnOneInstance(options, () => "first");

		await vi.advanceTimersByTimeAsync(10_000);

		const work = vi.fn(async () => "next");
		await expect(service.runOnOneInstance(options, work)).resolves.toBe("next");

		expect(work).toHaveBeenCalledExactlyOnceWith(contexts[0]);
		expect(lockService.withLock).toHaveBeenCalledOnce();
		expect(events.publish).toHaveBeenCalledOnce();
		expect(released).not.toHaveBeenCalled();
	});

	it("shares pending acquisition without serializing local callbacks", async () => {
		const { service, lockService, released } = await setup();

		const acquisition = deferred();
		const finish = deferred();

		const lifetime = lockService.withLock.getMockImplementation();
		lockService.withLock.mockImplementationOnce(async (...args) => {
			await acquisition.promise;

			return lifetime?.(...args);
		});

		const work = vi.fn(() => finish.promise);
		const first = service.runOnOneInstance(options, work);
		const second = service.runOnOneInstance(options, work);

		try {
			expect(lockService.withLock).toHaveBeenCalledOnce();
			expect(work).not.toHaveBeenCalled();

			acquisition.resolve();
			await vi.advanceTimersByTimeAsync(0);

			expect(work).toHaveBeenCalledTimes(2);
			expect(released).not.toHaveBeenCalled();
		} finally {
			finish.resolve();
			await Promise.all([first, second]);
		}
	});

	it("keeps ownerships independent by key", async () => {
		const { service, lockService, contexts } = await setup();

		const jobWork = vi.fn();
		const otherWork = vi.fn();

		await service.runOnOneInstance(options, jobWork);
		await service.runOnOneInstance({ ...options, key: "other" }, otherWork);

		expect(lockService.withLock).toHaveBeenCalledTimes(2);
		expect(contexts.map(({ key }) => key)).toEqual(["job", "other"]);
		expect(jobWork).toHaveBeenCalledExactlyOnceWith(contexts[0]);
		expect(otherWork).toHaveBeenCalledExactlyOnceWith(contexts[1]);
	});

	it.each([
		new LockNotAcquiredError("job", 1),
		new Error("acquisition failed"),
	])("shares acquisition failure and retries next time: %s", async (error) => {
		const { service, lockService, events } = await setup();

		const acquisition = deferred();
		lockService.withLock.mockImplementationOnce(
			async () => acquisition.promise,
		);
		const work = vi.fn();
		const first = expect(service.runOnOneInstance(options, work)).rejects.toBe(
			error,
		);
		const second = expect(service.runOnOneInstance(options, work)).rejects.toBe(
			error,
		);

		acquisition.reject(error);

		await Promise.all([first, second]);
		expect(lockService.withLock).toHaveBeenCalledOnce();
		expect(work).not.toHaveBeenCalled();
		expect(events.publish).not.toHaveBeenCalled();
		await expect(
			service.runOnOneInstance(options, () => "recovered"),
		).resolves.toBe("recovered");
		expect(lockService.withLock).toHaveBeenCalledTimes(2);
	});

	it.each([false, true])(
		"retains ownership after callback failure, async=%s",
		async (asyncWork) => {
			const { service, lockService, released, events } = await setup();

			const error = new LockNotAcquiredError("nested", 1);

			await expect(
				service.runOnOneInstance(options, () => {
					if (asyncWork) return Promise.reject(error);
					throw error;
				}),
			).rejects.toBe(error);

			await expect(
				service.runOnOneInstance(options, () => "next"),
			).resolves.toBe("next");
			expect(lockService.withLock).toHaveBeenCalledOnce();
			expect(events.publish).toHaveBeenCalledExactlyOnceWith({
				type: "ownership-acquired",
				source: "on-one-instance",
				key: "job",
				owner: "worker-0",
				fencingToken: 1,
			});
			expect(released).not.toHaveBeenCalled();
		},
	);
});

describe("ownership loss", () => {
	it("reports loss immediately, rejects new local work, and drains callbacks before reacquisition", async () => {
		const { service, lockService, contexts, events, released } = await setup();

		const finish = deferred();

		const running = service.runOnOneInstance(options, () => finish.promise);
		await vi.advanceTimersByTimeAsync(0);
		leases[0]?.abort(new Error("lease lost"));

		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(events.publish.mock.calls.map(([event]) => event)).toEqual([
				{
					type: "ownership-acquired",
					source: "on-one-instance",
					key: "job",
					owner: "worker-0",
					fencingToken: 1,
				},
				{
					type: "ownership-lost",
					source: "on-one-instance",
					key: "job",
					owner: "worker-0",
					fencingToken: 1,
					reason: "lease-lost",
				},
			]);

			const work = vi.fn();
			// prev ownership lost, but prev callback still runs.
			// this one rejected without retrying
			await expect(service.runOnOneInstance(options, work)).rejects.toEqual(
				new LockNotAcquiredError("job", 1),
			);
			expect(work).not.toHaveBeenCalled();
			expect(released).not.toHaveBeenCalled();
		} finally {
			finish.resolve();
			await running;
		}

		await vi.advanceTimersByTimeAsync(0);
		expect(released).toHaveBeenCalledExactlyOnceWith(contexts[0]);
		await service.runOnOneInstance(options, () => {});
		expect(lockService.withLock).toHaveBeenCalledTimes(2);
		expect(events.publish).toHaveBeenLastCalledWith({
			type: "ownership-acquired",
			source: "on-one-instance",
			key: "job",
			owner: "worker-1",
			fencingToken: 2,
		});
	});

	it("does not apply shutdown retention to lease loss", async () => {
		const { service, released } = await setup();

		await service.runOnOneInstance(options, () => {});
		leases[0]?.abort(new Error("lease lost"));
		await vi.advanceTimersByTimeAsync(0);
		expect(released).toHaveBeenCalledOnce();
		expect(performance.now()).toBe(0);
	});

	it("logs ownership release failures and lets the next invocation reacquire", async () => {
		const { service, lockService, events } = await setup();

		const error = new Error("release failed");
		const lifetime = lockService.withLock.getMockImplementation();
		lockService.withLock.mockImplementationOnce(async (...args) => {
			await lifetime?.(...args);
			throw error;
		});

		await service.runOnOneInstance(options, () => {});

		leases[0]?.abort(new Error("lease lost"));
		await vi.advanceTimersByTimeAsync(0);
		expect(console.error).toHaveBeenCalledExactlyOnceWith(
			"[DistributedLock] instance ownership cleanup failed: job",
			error,
		);
		await service.runOnOneInstance(options, () => {});
		expect(events.publish).toHaveBeenCalledTimes(3);
	});
});

describe("shutdown", () => {
	it("rejects new work without aborting ownership itself", async () => {
		const { service, contexts, released, lockService } = await setup();

		await service.runOnOneInstance(options, () => {});
		lockService.withLock.mockClear();

		expect(service.beforeShutdown()).toBeUndefined();
		service.beforeShutdown();

		const work = vi.fn();
		await expect(
			service.runOnOneInstance(options, work),
		).rejects.toBeInstanceOf(LockShutdownError);
		expect(contexts[0]?.signal.aborted).toBe(false);
		expect(released).not.toHaveBeenCalled();
		expect(lockService.withLock).not.toHaveBeenCalled();
		expect(work).not.toHaveBeenCalled();
	});

	it("does not dispatch work when shutdown begins during acquisition", async () => {
		const { service, lockService, events } = await setup();

		const acquisition = deferred();
		const lifetime = lockService.withLock.getMockImplementation();
		lockService.withLock.mockImplementationOnce(async (...args) => {
			await acquisition.promise;
			return lifetime?.(...args);
		});

		const work = vi.fn();
		const assertion = expect(
			service.runOnOneInstance(options, work),
		).rejects.toBeInstanceOf(LockShutdownError);

		service.beforeShutdown();

		acquisition.resolve();
		await assertion;
		expect(work).not.toHaveBeenCalled();
		expect(events.publish).toHaveBeenCalledOnce();
	});

	it("extends shutdown retention for later calls without letting shorter requests reduce it", async () => {
		const { service, released, events } = await setup();

		await service.runOnOneInstance(
			{ ...options, minOwnershipMsAfterInvocation: 2_000 },
			() => {},
		);
		await vi.advanceTimersByTimeAsync(1_500);
		await service.runOnOneInstance(options, () => {});
		// A shorter later request must not reduce the existing deadline.
		await service.runOnOneInstance(
			{ ...options, minOwnershipMsAfterInvocation: 0 },
			() => {},
		);

		service.beforeShutdown();

		leases[0]?.abort(new LockShutdownError());
		await vi.advanceTimersByTimeAsync(999);
		expect(events.publish).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: "ownership-lost", reason: "shutdown" }),
		);
		expect(released).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(released).toHaveBeenCalledOnce();
	});

	it.each([400, 1_500])(
		"drains all callbacks finishing at %s ms before ending the lock lifetime",
		async (finishedAt) => {
			const { service, released } = await setup();

			const first = deferred();
			const second = deferred();
			const running = service.runOnOneInstance(options, () => first.promise);
			const failing = service.runOnOneInstance(options, () => second.promise);
			const error = new Error("work failed");
			const assertion = expect(failing).rejects.toBe(error);

			await vi.advanceTimersByTimeAsync(0);
			service.beforeShutdown();

			leases[0]?.abort(new LockShutdownError());

			try {
				first.resolve();
				await running;
				await vi.advanceTimersByTimeAsync(finishedAt);
				expect(released).not.toHaveBeenCalled();
			} finally {
				second.reject(error);
				await assertion;
			}

			await vi.advanceTimersByTimeAsync(0);

			if (finishedAt < 1_000) {
				expect(released).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1_000 - finishedAt);
			}

			expect(released).toHaveBeenCalledOnce();
			expect(performance.now()).toBe(Math.max(finishedAt, 1_000));
		},
	);

	it("releases immediately at shutdown when retention is opted out", async () => {
		const { service, released } = await setup();

		await service.runOnOneInstance(
			{ ...options, minOwnershipMsAfterInvocation: 0 },
			() => {},
		);

		service.beforeShutdown();
		leases[0]?.abort(new LockShutdownError());
		await vi.advanceTimersByTimeAsync(0);

		expect(released).toHaveBeenCalledOnce();
		expect(performance.now()).toBe(0);
	});
});
