import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LockNotAcquiredError, LockShutdownError } from "../index.js";
import { createLockFixture } from "./helpers/create-lock-fixture.js";

const { setup, closeApps } = createLockFixture();

const ownership = { key: "owner", leaseMs: 1_000 };
const options = { key: "run", leaseMs: 1_000 };
const metadata = { moduleName: "Reports", methodName: "send" };

beforeEach(() => {
	vi.spyOn(console, "debug").mockImplementation(() => {});
});

afterEach(async () => {
	try {
		await closeApps();
	} finally {
		vi.restoreAllMocks();
	}
});

describe("client delegation", () => {
	it("passes execution options and context through and wraps the work result", async () => {
		const { client, context, lockService, ownershipService } = await setup();
		const signal = new AbortController().signal;
		const work = vi.fn(() => "done");

		await expect(
			client.withLock({ ...options, storeTimeoutMs: 500, signal }, work),
		).resolves.toEqual({ executed: true, value: "done" });

		expect(lockService.withLock).toHaveBeenCalledExactlyOnceWith(
			"run",
			{ leaseMs: 1_000, storeTimeoutMs: 500, signal },
			expect.any(Function),
		);
		expect(work).toHaveBeenCalledExactlyOnceWith(context);
		expect(ownershipService.runOnOneInstance).not.toHaveBeenCalled();
	});

	it("delegates instance ownership without acquiring an execution lock", async () => {
		const { client, ownershipContext, ownershipService, lockService } =
			await setup();
		const work = vi.fn(async () => "done");

		await expect(client.runOnOneInstance(ownership, work)).resolves.toEqual({
			executed: true,
			value: "done",
		});

		expect(ownershipService.runOnOneInstance).toHaveBeenCalledExactlyOnceWith(
			ownership,
			expect.any(Function),
		);
		expect(work).toHaveBeenCalledExactlyOnceWith(ownershipContext);
		expect(lockService.withLock).not.toHaveBeenCalled();
	});

	it.each([
		["withLock", options],
		["runOnOneInstance", ownership],
	] as const)(
		"wraps successful void work in %s with %j",
		async (method, params) => {
			const { client } = await setup();
			const work = () => {};

			await expect(
				client[method](params, work, metadata),
			).resolves.toStrictEqual({
				executed: true,
				value: undefined,
			});
		},
	);

	it("delegates election registration and returns the original handle", async () => {
		const { client, electionService, registration } = await setup();
		const acquired = vi.fn();

		expect(client.registerElection(ownership, acquired)).toBe(registration);
		expect(electionService.register).toHaveBeenCalledExactlyOnceWith(
			ownership,
			acquired,
		);
	});

	it("exposes a bound event subscription without exposing publication", async () => {
		const { client, events, unsubscribe } = await setup();

		const { subscribe } = client.events;
		const listener = vi.fn();

		expect(subscribe("lock-lost", listener)).toBe(unsubscribe);
		expect(events.subscribe).toHaveBeenCalledExactlyOnceWith(
			"lock-lost",
			listener,
		);
		expect(events.subscribe.mock.contexts).toEqual([events]);
	});
});

describe("ownership and execution composition", () => {
	it("acquires ownership before execution and passes its signal directly without a caller signal", async () => {
		const { client, context, ownershipContext, lockService, ownershipService } =
			await setup();
		const work = vi.fn(() => "done");

		await expect(
			client.withLock({ ...options, instanceOwnership: ownership }, work),
		).resolves.toEqual({ executed: true, value: "done" });

		expect(ownershipService.runOnOneInstance).toHaveBeenCalledExactlyOnceWith(
			ownership,
			expect.any(Function),
		);
		expect(lockService.withLock).toHaveBeenCalledExactlyOnceWith(
			"run",
			{ leaseMs: 1_000, signal: ownershipContext.signal },
			expect.any(Function),
		);
		expect(ownershipService.runOnOneInstance).toHaveBeenCalledBefore(
			lockService.withLock,
		);
		expect(work).toHaveBeenCalledExactlyOnceWith(context);
	});

	it("combines caller and ownership signals and passes the result to the execution service", async () => {
		const { client, ownershipContext, lockService } = await setup();

		const caller = new AbortController().signal;
		const combined = new AbortController().signal;
		const combine = vi.spyOn(AbortSignal, "any").mockReturnValue(combined);

		await client.withLock(
			{ ...options, instanceOwnership: ownership, signal: caller },
			() => {},
		);

		expect(combine).toHaveBeenCalledExactlyOnceWith([
			caller,
			ownershipContext.signal,
		]);
		expect(lockService.withLock).toHaveBeenCalledExactlyOnceWith(
			"run",
			{ leaseMs: 1_000, signal: combined },
			expect.any(Function),
		);
	});
});

describe("invocation outcomes", () => {
	it("reports run-lock-unavailable in withLock", async () => {
		const { client, lockService, events } = await setup();

		lockService.withLock.mockRejectedValueOnce(
			new LockNotAcquiredError("run", 1),
		);
		const work = vi.fn();

		await expect(client.withLock(options, work, metadata)).resolves.toEqual({
			executed: false,
			reason: "run-lock-unavailable",
		});

		expect(events.publish).toHaveBeenCalledExactlyOnceWith({
			type: "invocation-skipped",
			key: "run",
			reason: "run-lock-unavailable",
			...metadata,
		});
		expect(work).not.toHaveBeenCalled();
	});

	it("reports ownership-unavailable in runOnOneInstance", async () => {
		const { client, ownershipService, lockService, events } = await setup();

		ownershipService.runOnOneInstance.mockRejectedValueOnce(
			new LockNotAcquiredError("owner", 1),
		);
		const work = vi.fn();

		await expect(
			client.runOnOneInstance(ownership, work, metadata),
		).resolves.toEqual({ executed: false, reason: "ownership-unavailable" });

		expect(events.publish).toHaveBeenCalledExactlyOnceWith({
			type: "invocation-skipped",
			key: "owner",
			reason: "ownership-unavailable",
			...metadata,
		});
		expect(work).not.toHaveBeenCalled();
		expect(lockService.withLock).not.toHaveBeenCalled();
	});

	it("reports ownership-unavailable in combined ownership and execution", async () => {
		const { client, ownershipService, lockService, events } = await setup();

		ownershipService.runOnOneInstance.mockRejectedValueOnce(
			new LockNotAcquiredError("owner", 1),
		);
		const work = vi.fn();

		await expect(
			client.withLock(
				{ ...options, instanceOwnership: ownership },
				work,
				metadata,
			),
		).resolves.toEqual({ executed: false, reason: "ownership-unavailable" });

		expect(events.publish).toHaveBeenCalledExactlyOnceWith({
			type: "invocation-skipped",
			key: "owner",
			reason: "ownership-unavailable",
			...metadata,
		});
		expect(work).not.toHaveBeenCalled();
		expect(lockService.withLock).not.toHaveBeenCalled();
	});

	it("reports run-lock-unavailable in combined ownership and execution after ownership acquisition", async () => {
		const { client, lockService, events } = await setup();

		lockService.withLock.mockRejectedValueOnce(
			new LockNotAcquiredError("run", 1),
		);
		const work = vi.fn();

		await expect(
			client.withLock(
				{ ...options, instanceOwnership: ownership },
				work,
				metadata,
			),
		).resolves.toEqual({ executed: false, reason: "run-lock-unavailable" });

		expect(events.publish).toHaveBeenCalledExactlyOnceWith({
			type: "invocation-skipped",
			key: "run",
			reason: "run-lock-unavailable",
			...metadata,
		});
		expect(work).not.toHaveBeenCalled();
	});

	it.each([
		["withLock", options],
		["runOnOneInstance", ownership],
	] as const)(
		"reports shutdown before work starts in %s",
		async (method, params) => {
			const { client, lockService, ownershipService, events } = await setup();

			const service =
				method === "withLock"
					? lockService.withLock
					: ownershipService.runOnOneInstance;
			service.mockRejectedValueOnce(new LockShutdownError());
			const work = vi.fn();

			await expect(client[method](params, work, metadata)).resolves.toEqual({
				executed: false,
				reason: "shutdown",
			});

			expect(events.publish).toHaveBeenCalledExactlyOnceWith({
				type: "invocation-skipped",
				key: params.key,
				reason: "shutdown",
				...metadata,
			});
			expect(work).not.toHaveBeenCalled();
		},
	);

	it.each([
		["withLock", options],
		["runOnOneInstance", ownership],
	] as const)(
		"propagates callback errors rather than skips in %s",
		async (method, params) => {
			const { client, events } = await setup();

			for (const error of [
				new Error("work failed"),
				new LockNotAcquiredError("nested", 1),
				new LockShutdownError(),
			]) {
				const work = () => {
					throw error;
				};
				await expect(client[method](params, work, metadata)).rejects.toBe(
					error,
				);
			}
			expect(events.publish).not.toHaveBeenCalled();
		},
	);

	it.each([
		["withLock", options],
		["runOnOneInstance", ownership],
	] as const)(
		"propagates unexpected service failures in %s",
		async (method, params) => {
			const { client, lockService, ownershipService, events } = await setup();

			const service =
				method === "withLock"
					? lockService.withLock
					: ownershipService.runOnOneInstance;
			const error = new Error("service failed");
			service.mockRejectedValueOnce(error);
			const work = vi.fn();

			await expect(client[method](params, work, metadata)).rejects.toBe(error);

			expect(work).not.toHaveBeenCalled();
			expect(events.publish).not.toHaveBeenCalled();
		},
	);

	it("does not turn execution cleanup failures into skips", async () => {
		const { client, context, lockService, events } = await setup();

		const error = new LockShutdownError();
		lockService.withLock.mockImplementationOnce(
			async (_key, _options, work) => {
				await work(context);
				throw error;
			},
		);
		const work = vi.fn();

		await expect(client.withLock(options, work)).rejects.toBe(error);

		expect(work).toHaveBeenCalledOnce();
		expect(events.publish).not.toHaveBeenCalled();
	});

	it.each([new LockNotAcquiredError("caller", 1), new LockShutdownError()])(
		"propagates caller cancellation during acquisition without emitting skips: %s",
		async (reason) => {
			const { client, lockService, events } = await setup();

			const caller = new AbortController();
			lockService.withLock.mockImplementationOnce(async () => {
				caller.abort(reason);
				throw reason;
			});
			const work = vi.fn();

			await expect(
				client.withLock({ ...options, signal: caller.signal }, work),
			).rejects.toBe(reason);

			expect(lockService.withLock).toHaveBeenCalledOnce();
			expect(work).not.toHaveBeenCalled();
			expect(events.publish).not.toHaveBeenCalled();
		},
	);

	it.each([new LockNotAcquiredError("caller", 1), new LockShutdownError()])(
		"propagates pre-aborted caller reasons without emitting skips: %s",
		async (reason) => {
			const { client, lockService, ownershipService, events } = await setup();

			const caller = new AbortController();
			caller.abort(reason);
			const work = vi.fn();

			await expect(
				client.withLock(
					{ ...options, instanceOwnership: ownership, signal: caller.signal },
					work,
				),
			).rejects.toBe(reason);

			expect(lockService.withLock).not.toHaveBeenCalled();
			expect(ownershipService.runOnOneInstance).not.toHaveBeenCalled();
			expect(work).not.toHaveBeenCalled();
			expect(events.publish).not.toHaveBeenCalled();
		},
	);
});
