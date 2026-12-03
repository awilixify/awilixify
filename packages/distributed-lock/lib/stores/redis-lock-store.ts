import type { LockAcquireResult, LockStore } from "./lock-store.interface.js";

/** Compatible with ioredis. Configure command timeouts and disable offline queuing. */
export interface RedisLockClient {
	eval(
		script: string,
		count: number,
		...args: (string | number)[]
	): Promise<unknown>;
}

export class RedisLockStore implements LockStore {
	constructor(private readonly client: RedisLockClient) {}

	async acquire(
		key: string,
		owner: string,
		leaseMs: number,
	): Promise<LockAcquireResult> {
		// Lua atomically claims the lease and issues an increasing fencing token.
		// Number.MAX_SAFE_INTEGER is too large to reach in practice.
		const fencingToken = await this.client.eval(
			`if redis.call('EXISTS', KEYS[1]) == 1 then
				return 0
			end
			local fencingToken = redis.call('INCR', KEYS[2])
			if fencingToken > ${Number.MAX_SAFE_INTEGER} then
				return redis.error_reply('Fencing token exceeds the safe integer limit')
			end
			redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
			return fencingToken`,
			2,
			key, // KEYS[1]
			// Reserved persistent counter. Never expire or delete it.
			"distributed-lock:fencing-token", // KEYS[2]
			owner,
			leaseMs,
		);

		if (fencingToken === 0) return { acquired: false };

		return { acquired: true, fencingToken: fencingToken as number };
	}

	async renew(key: string, owner: string, leaseMs: number) {
		return (
			(await this.client.eval(
				`if redis.call('GET', KEYS[1]) == ARGV[1] then
				return redis.call('PEXPIRE', KEYS[1], ARGV[2])
			end
			return 0`,
				1,
				key,
				owner,
				leaseMs,
			)) === 1
		);
	}

	async release(key: string, owner: string) {
		return (
			(await this.client.eval(
				`if redis.call('GET', KEYS[1]) == ARGV[1] then
				return redis.call('DEL', KEYS[1])
			end
			return 0`,
				1,
				key,
				owner,
			)) === 1
		);
	}
}
