import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type LockExecutionContext,
	LockLostError,
	type LockOptions,
} from "../index.js";
import { LockContext } from "../lib/locking/lock-context.js";
import { LockLease } from "../lib/locking/lock-lease.js";
import { resolveLockOptions } from "../lib/resolve-lock-options.js";
import { deferred } from "./helpers/deferred.js";

const leases: LockLease[] = [];

function setup(
	options: Partial<LockOptions> = {},
	startedAt = performance.now(),
) {
	const renew = vi
		.fn<(leaseMs: number) => Promise<boolean>>()
		.mockResolvedValue(true);
	const onLost = vi.fn<(error: LockLostError) => void>();

	const lease = new LockLease({
		options: resolveLockOptions("job", {
			leaseMs: 1_000,
			renewalIntervalMs: 100,
			...options,
		}),
		startedAt,
		renew,
		onLost,
	});
	leases.push(lease);

	return { lease, renew, onLost };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	try {
		await Promise.all(leases.splice(0).map((lease) => lease.stop()));
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

describe("lease renewal", () => {
	it("renews at the configured interval and schedules the next renewal after confirmation", async () => {
		const { lease, renew } = setup();
		lease.scheduleRenewal();

		await vi.advanceTimersByTimeAsync(99);
		expect(renew).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(renew).toHaveBeenCalledExactlyOnceWith(1_000);
		await vi.advanceTimersByTimeAsync(100);
		expect(renew).toHaveBeenCalledTimes(2);
	});

	it.each(["refused", "error"] as const)(
		"reports one loss when renewal is %s",
		async (failure) => {
			const { lease, renew, onLost } = setup();

			const error = new Error("renewal failed");

			if (failure === "refused") renew.mockResolvedValue(false);
			else renew.mockRejectedValue(error);

			lease.scheduleRenewal();

			await vi.advanceTimersByTimeAsync(1_000);

			expect(renew).toHaveBeenCalledOnce();
			expect(onLost).toHaveBeenCalledExactlyOnceWith(lease.signal.reason);
			expect(lease.signal.reason).toBeInstanceOf(LockLostError);
			expect(lease.signal.reason).toMatchObject({
				key: "job",
				detectedBy: "renewal",
				cause: failure === "error" ? error : undefined,
			});
		},
	);

	it("shortens renewals to the remaining hold duration and stops at maxHoldMs", async () => {
		const { lease, renew, onLost } = setup({ maxHoldMs: 1_500 });

		lease.scheduleRenewal();

		await vi.advanceTimersByTimeAsync(600);
		expect(renew).toHaveBeenLastCalledWith(900);
		await vi.advanceTimersByTimeAsync(899);
		expect(lease.signal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(onLost).toHaveBeenCalledExactlyOnceWith(lease.signal.reason);
		expect(lease.signal.reason.detectedBy).toBe("deadline");
	});

	it("expires 1,000 ms after the renewal request, not its delayed confirmation", async () => {
		const { lease, renew, onLost } = setup({
			leaseMs: 1_000,
			renewalIntervalMs: 100,
		});

		const first = deferred<boolean>();
		const next = deferred<boolean>();
		renew.mockReturnValueOnce(first.promise).mockReturnValue(next.promise);
		lease.scheduleRenewal();

		try {
			await vi.advanceTimersByTimeAsync(100);
			expect(renew).toHaveBeenCalledExactlyOnceWith(1_000);

			await vi.advanceTimersByTimeAsync(400);
			first.resolve(true);

			await vi.advanceTimersByTimeAsync(100);
			expect(renew).toHaveBeenCalledTimes(2);

			// The pending second renewal cannot extend the first request's 100 + 1,000 ms deadline.
			await vi.advanceTimersByTimeAsync(499);
			expect(lease.signal.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(onLost).toHaveBeenCalledExactlyOnceWith(lease.signal.reason);
			expect(lease.signal.reason.detectedBy).toBe("deadline");
		} finally {
			first.resolve(true);
			next.resolve(true);
		}
	});
});

describe("lease expiry", () => {
	it("detects expiry independently of a pending renewal and ignores a late confirmation", async () => {
		const { lease, renew, onLost } = setup();

		const pending = deferred<boolean>();
		renew.mockReturnValueOnce(pending.promise);
		lease.scheduleRenewal();

		try {
			await vi.advanceTimersByTimeAsync(1_000);
			expect(lease.signal.reason.detectedBy).toBe("deadline");
			pending.resolve(true);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(renew).toHaveBeenCalledOnce();
			expect(onLost).toHaveBeenCalledExactlyOnceWith(lease.signal.reason);
		} finally {
			pending.resolve(true);
		}
	});

	it("immediately marks an already-expired lease as lost", () => {
		const { lease, renew, onLost } = setup({}, performance.now() - 1_000);

		lease.scheduleRenewal();

		expect(onLost).toHaveBeenCalledExactlyOnceWith(lease.signal.reason);
		expect(lease.signal.reason.detectedBy).toBe("deadline");
		expect(renew).not.toHaveBeenCalled();
	});

	it("checks long leases in steps within Node's timer limit", async () => {
		const { lease, onLost } = setup({ leaseMs: 2_147_483_652 });

		await vi.advanceTimersByTimeAsync(2_147_483_647);
		expect(onLost).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(5);
		expect(onLost).toHaveBeenCalledExactlyOnceWith(lease.signal.reason);
		expect(lease.signal.reason.detectedBy).toBe("deadline");
	});
});

describe("stopping a lease", () => {
	it("cancels renewal and expiry timers without reporting a loss", async () => {
		const { lease, renew, onLost } = setup();

		lease.scheduleRenewal();

		await lease.stop();
		lease.scheduleRenewal();
		await vi.advanceTimersByTimeAsync(1_000);

		expect(lease.signal.reason).toMatchObject({
			name: "AbortError",
			message: "Lock scope ended",
		});
		expect(renew).not.toHaveBeenCalled();
		expect(onLost).not.toHaveBeenCalled();
	});

	it("waits for an in-flight renewal without scheduling another", async () => {
		const { lease, renew, onLost } = setup();

		const pending = deferred<boolean>();
		renew.mockReturnValueOnce(pending.promise);

		lease.scheduleRenewal();
		await vi.advanceTimersByTimeAsync(100);

		const stopping = lease.stop();

		const settled = vi.fn();
		void stopping.then(settled);

		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(lease.signal.aborted).toBe(true);
			expect(settled).not.toHaveBeenCalled();
		} finally {
			pending.resolve(true);
			await stopping;
		}
		await vi.advanceTimersByTimeAsync(1_000);
		expect(renew).toHaveBeenCalledOnce();
		expect(onLost).not.toHaveBeenCalled();
	});

	it("continues renewal after cooperative cancellation until explicitly stopped", async () => {
		const { lease, renew, onLost } = setup();

		lease.scheduleRenewal();
		lease.controller.abort(new Error("caller cancelled"));

		await vi.advanceTimersByTimeAsync(200);

		expect(renew).toHaveBeenCalledTimes(2);
		expect(onLost).not.toHaveBeenCalled();
	});
});

describe("LockContext", () => {
	it("exposes the active execution across async calls and returns the work result", async () => {
		const context = new LockContext();
		const lock: LockExecutionContext = {
			key: "job",
			owner: "worker",
			fencingToken: 42,
			signal: new AbortController().signal,
		};
		expect(context.current).toBeUndefined();
		expect(context.signal).toBeUndefined();
		expect(context.fencingToken).toBeUndefined();

		await expect(
			context.run(lock, async () => {
				await Promise.resolve();
				expect(context.current).toBe(lock);
				expect(context.signal).toBe(lock.signal);
				expect(context.fencingToken).toBe(42);
				return "done";
			}),
		).resolves.toBe("done");

		expect(context.current).toBeUndefined();
	});
});
