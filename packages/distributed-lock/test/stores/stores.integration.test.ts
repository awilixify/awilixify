import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RedisLockStore } from "../../index.js";

const redisUrl = process.env.LOCK_TEST_REDIS_URL;

describe.skipIf(!redisUrl)("Redis store contract", () => {
	let redis: Redis;
	let store: RedisLockStore;
	let key: string;

	beforeEach(async () => {
		redis = new Redis(redisUrl as string, {
			enableOfflineQueue: false,
			maxRetriesPerRequest: 0,
			commandTimeout: 1_000,
			lazyConnect: true,
		});
		key = `lock-test:${randomUUID()}`;
		await redis.connect();

		store = new RedisLockStore(redis);
	});

	afterEach(async () => {
		try {
			if (redis.status === "ready") await redis.del(key);
		} finally {
			redis.disconnect();
		}
	});

	it("allows exactly one concurrent acquisition and issues a valid fencing token", async () => {
		const results = await Promise.all(
			Array.from({ length: 10 }, () => store.acquire(key, randomUUID(), 5_000)),
		);
		const winners = results.filter((result) => result.acquired);

		expect(winners).toHaveLength(1);
		const token = winners[0]?.fencingToken;
		expect(Number.isSafeInteger(token)).toBe(true);
		expect(token).toBeGreaterThan(0);
	});

	it("extends the lease only for its current owner", async () => {
		await store.acquire(key, "owner", 1_000);

		await expect(store.renew(key, "stranger", 5_000)).resolves.toBe(false);
		expect(await redis.pttl(key)).toBeLessThanOrEqual(1_000);

		await expect(store.renew(key, "owner", 5_000)).resolves.toBe(true);
		expect(await redis.pttl(key)).toBeGreaterThan(1_000);
	});

	it("releases only for the current owner and never resets fencing tokens", async () => {
		const first = await store.acquire(key, "owner", 5_000);

		if (!first.acquired) throw new Error("Expected initial acquisition");

		await expect(store.release(key, "stranger")).resolves.toBe(false);
		await expect(store.acquire(key, "competitor", 5_000)).resolves.toEqual({
			acquired: false,
		});
		await expect(store.release(key, "owner")).resolves.toBe(true);
		await expect(store.release(key, "owner")).resolves.toBe(false);
		await expect(store.renew(key, "owner", 5_000)).resolves.toBe(false);

		const next = await store.acquire(key, "next", 5_000);

		if (!next.acquired) throw new Error("Expected acquisition after release");

		expect(next.fencingToken).toBeGreaterThan(first.fencingToken);
	});

	it("expires leases without resetting tokens and protects replacement leases from stale owners", async () => {
		const first = await store.acquire(key, "owner", 100);

		if (!first.acquired) throw new Error("Expected initial acquisition");

		await vi.waitFor(
			async () => {
				expect(await redis.exists(key)).toBe(0);
			},
			{ timeout: 2_000, interval: 20 },
		);

		await expect(store.renew(key, "owner", 5_000)).resolves.toBe(false);
		await expect(store.release(key, "owner")).resolves.toBe(false);

		const replacement = await store.acquire(key, "replacement", 5_000);

		if (!replacement.acquired)
			throw new Error("Expected replacement acquisition");

		expect(replacement.fencingToken).toBeGreaterThan(first.fencingToken);

		await expect(store.renew(key, "owner", 5_000)).resolves.toBe(false);
		await expect(store.release(key, "owner")).resolves.toBe(false);
		await expect(store.acquire(key, "competitor", 5_000)).resolves.toEqual({
			acquired: false,
		});
	});
});
