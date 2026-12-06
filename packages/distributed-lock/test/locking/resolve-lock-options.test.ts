import { describe, expect, it, vi } from "vitest";
import {
	resolveLockOptions,
	resolveOwnershipOptions,
	resolvePollIntervalMs,
} from "../../lib/resolve-lock-options.js";

describe("resolveLockOptions", () => {
	it("fills defaults without changing the supplied options", () => {
		const options = { leaseMs: 1_000 };

		expect(resolveLockOptions("job", options)).toEqual({
			key: "job",
			leaseMs: 1_000,
			renewalIntervalMs: 333,
			pollIntervalMs: 1_000,
			maxPollAttempts: 1,
			storeTimeoutMs: 10_000,
		});
		expect(options).toEqual({ leaseMs: 1_000 });
	});

	it.each([
		[30_000, 10_000],
		[1_000, 333],
		[2, 1],
		[9_000_000_000, 2_147_483_647],
	])("defaults renewal for a %s ms lease to %s ms", (leaseMs, interval) => {
		expect(resolveLockOptions("job", { leaseMs }).renewalIntervalMs).toBe(
			interval,
		);
	});

	it("accepts options already resolved for instance ownership", () => {
		const resolved = resolveOwnershipOptions({ key: "job", leaseMs: 1_000 });

		expect(resolveLockOptions("job", resolved)).toEqual(resolved);
	});

	it("validates only the effective store timeout", () => {
		expect(
			resolveLockOptions("job", { leaseMs: 1_000 }, 200).storeTimeoutMs,
		).toBe(200);
		expect(
			resolveLockOptions("job", { leaseMs: 1_000, storeTimeoutMs: 50 }, 0)
				.storeTimeoutMs,
		).toBe(50);
		expect(() => resolveLockOptions("job", { leaseMs: 1_000 }, 0)).toThrow(
			"storeTimeoutMs",
		);
	});

	it.each(["", 42, null, undefined, () => "dynamic"])(
		"rejects invalid key %s",
		(key) => {
			expect(() =>
				resolveLockOptions(key as string, { leaseMs: 1_000 }),
			).toThrow("non-empty string");
		},
	);

	it.each([
		...[0, 1, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
			(value) => ({ field: "leaseMs", value }),
		),
		...[0, -1, 1.5, NaN, Infinity, 2_147_483_648].flatMap((value) => [
			{ field: "renewalIntervalMs", value },
			{ field: "storeTimeoutMs", value },
			{ field: "pollIntervalMs", value },
		]),
		{ field: "renewalIntervalMs", value: 1_000 },
		...[0, -1, 1.5, NaN, -Infinity, Number.MAX_SAFE_INTEGER + 1].map(
			(value) => ({ field: "maxPollAttempts", value }),
		),
		...[0, -1, 999, 1_000.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(
			(value) => ({ field: "maxHoldMs", value }),
		),
	])("rejects $field=$value", ({ field, value }) => {
		expect(() =>
			resolveLockOptions("job", { leaseMs: 1_000, [field]: value }),
		).toThrow(field);
	});
});

describe("resolvePollIntervalMs", () => {
	it("returns fixed delays or evaluates a strategy with the retry index", () => {
		const strategy = vi.fn((index: number) => 100 * 2 ** index);

		expect(resolvePollIntervalMs(100, 3)).toBe(100);
		expect(resolvePollIntervalMs(strategy, 3)).toBe(800);
		expect(strategy).toHaveBeenCalledExactlyOnceWith(3);
	});

	it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648, "100", null, undefined])(
		"rejects invalid strategy result %s",
		(value) => {
			expect(() => resolvePollIntervalMs(() => value as number, 0)).toThrow(
				"pollIntervalMs",
			);
		},
	);
});

describe("resolveOwnershipOptions", () => {
	it.each([-1, 0.5, NaN, Infinity, 2_147_483_648])(
		"rejects retention %s",
		(minOwnershipMsAfterInvocation) => {
			expect(() =>
				resolveOwnershipOptions({
					key: "job",
					leaseMs: 1_000,
					minOwnershipMsAfterInvocation,
				}),
			).toThrow("minOwnershipMsAfterInvocation");
		},
	);
});
