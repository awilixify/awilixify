export type LockAcquireResult =
	| { acquired: true; fencingToken: number }
	| { acquired: false };

/** Operations must be atomic. Backend failures reject rather than report contention. */
export interface LockStore {
	/**
	 * Acquires an absent or expired key. A successful acquisition returns a positive
	 * safe integer greater than every fencing token previously issued for this key.
	 * Tokens must never reset when a lease expires or is released.
	 */
	acquire(
		key: string,
		owner: string,
		leaseMs: number,
	): Promise<LockAcquireResult>;
	/** Extends an unexpired lease only if the owner still holds it. */
	renew(key: string, owner: string, leaseMs: number): Promise<boolean>;
	/** Removes a lease only if the owner still holds it. Never resets fencing tokens. */
	release(key: string, owner: string): Promise<boolean>;
}
