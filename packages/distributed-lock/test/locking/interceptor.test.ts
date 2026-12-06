import type { InterceptContext } from "awilixify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DistributedLock, OnOneInstance } from "../../index.js";
import { DistributedLockInterceptor } from "../../lib/locking/distributed-lock.interceptor.js";
import type { DISTRIBUTED_LOCK_METADATA_TOKEN } from "../../lib/locking/distributed-lock.metadata.js";
import { createLockFixture } from "../helpers/create-lock-fixture.js";

const { setup: setupFixture, closeApps } = createLockFixture();

const ownership = { key: "owner", leaseMs: 1_000 };
const options = {
	leaseMs: 1_000,
	storeTimeoutMs: 50,
	renewalIntervalMs: 100,
	maxHoldMs: 2_000,
	maxPollAttempts: 3,
	pollIntervalMs: 200,
};

async function setup() {
	const key = vi.fn((id: string, _signal?: AbortSignal) => `job:${id}`);
	const signal = vi.fn((_id: string, caller?: AbortSignal) => caller);
	const work = vi.fn<(...args: unknown[]) => string | undefined>(() => "done");
	const lock = { key: () => "job", leaseMs: 1_000 };

	class Job {
		readonly value = "job";

		@DistributedLock({ ...options, key, signal })
		execution(id: string, caller?: AbortSignal) {
			return work(this.value, id, caller);
		}

		@OnOneInstance(ownership)
		owned() {
			return work();
		}

		@OnOneInstance(ownership)
		@DistributedLock(lock)
		ownedFirst() {
			return work();
		}

		@DistributedLock(lock)
		@OnOneInstance(ownership)
		lockFirst() {
			return work();
		}
	}
	const fixture = await setupFixture({ appProviders: { job: Job } });
	const client = {
		withLock: vi
			.spyOn(fixture.client, "withLock")
			.mockImplementation(async (_options, work) => ({
				executed: true,
				value: await work(fixture.context),
			})),
		runOnOneInstance: vi
			.spyOn(fixture.client, "runOnOneInstance")
			.mockImplementation(async (_options, work) => ({
				executed: true,
				value: await work(fixture.ownershipContext),
			})),
	};
	const job = fixture.app.scope.resolve<Job>("job");

	return { ...fixture, client, job, key, signal, work };
}

afterEach(async () => {
	try {
		await closeApps();
	} finally {
		vi.restoreAllMocks();
	}
});

describe("DistributedLockInterceptor", () => {
	it("resolves invocation arguments and forwards execution options to the client", async () => {
		const { client, job, key, signal, work } = await setup();
		const caller = new AbortController().signal;

		await expect(job.execution("42", caller)).resolves.toBe("done");

		expect(key).toHaveBeenCalledExactlyOnceWith("42", caller);
		expect(signal).toHaveBeenCalledExactlyOnceWith("42", caller);
		expect(client.withLock).toHaveBeenCalledExactlyOnceWith(
			{
				...options,
				key: "job:42",
				signal: caller,
				instanceOwnership: undefined,
			},
			expect.any(Function),
			{ moduleName: "DistributedLockTest", methodName: "execution" },
		);
		expect(work).toHaveBeenCalledExactlyOnceWith("job", "42", caller);
		expect(client.runOnOneInstance).not.toHaveBeenCalled();
	});

	it("delegates ownership-only methods and unwraps their result", async () => {
		const { client, job, work } = await setup();

		await expect(job.owned()).resolves.toBe("done");

		expect(client.runOnOneInstance).toHaveBeenCalledExactlyOnceWith(
			ownership,
			expect.any(Function),
			{ moduleName: "DistributedLockTest", methodName: "owned" },
		);
		expect(work).toHaveBeenCalledExactlyOnceWith();
		expect(client.withLock).not.toHaveBeenCalled();
	});

	it.each(["ownedFirst", "lockFirst"] as const)(
		"delagates both decorators to withLock with instanceOwnership, order=%s",
		async (method) => {
			const { client, job, work } = await setup();

			await expect(job[method]()).resolves.toBe("done");

			expect(client.withLock).toHaveBeenCalledExactlyOnceWith(
				{
					key: "job",
					leaseMs: 1_000,
					signal: undefined,
					instanceOwnership: ownership,
				},
				expect.any(Function),
				{ moduleName: "DistributedLockTest", methodName: method },
			);
			expect(work).toHaveBeenCalledExactlyOnceWith();
			expect(client.runOnOneInstance).not.toHaveBeenCalled();
		},
	);

	it.each(["execution", "owned"] as const)(
		"returns undefined without proceeding when the client skips %s",
		async (method) => {
			const { client, job, work } = await setup();

			if (method === "execution")
				client.withLock.mockResolvedValueOnce({
					executed: false,
					reason: "run-lock-unavailable",
				});
			else
				client.runOnOneInstance.mockResolvedValueOnce({
					executed: false,
					reason: "ownership-unavailable",
				});

			await expect(
				method === "execution" ? job.execution("42") : job.owned(),
			).resolves.toBeUndefined();

			expect(work).not.toHaveBeenCalled();
		},
	);

	it("proceeds without invoking the client when no lock metadata exists", async () => {
		const { client, moduleScope } = await setup();

		const context: InterceptContext<typeof DISTRIBUTED_LOCK_METADATA_TOKEN> = {
			target: {},
			metadata: {},
			args: [],
			moduleName: "Jobs",
			methodName: "run",
			decoratorState: {
				root: null,
				methods: new Map(),
				decoratorNames: new Map(),
			},
			proceed: vi.fn(async () => "done"),
		};
		const interceptor = moduleScope.build(DistributedLockInterceptor, {
			injectionMode: "CLASSIC",
		});

		await expect(interceptor.intercept(context)).resolves.toBe("done");

		expect(context.proceed).toHaveBeenCalledExactlyOnceWith();
		expect(client.withLock).not.toHaveBeenCalled();
		expect(client.runOnOneInstance).not.toHaveBeenCalled();
	});
});
