import { LockLostError } from "../errors.js";
import type { ResolvedLockOptions } from "../resolve-lock-options.js";

export class LockLease {
	readonly controller = new AbortController();
	private readonly holdDeadline: number;
	private leaseDeadline: number;
	private stopped = false;
	private lost = false;
	private renewalTimer: ReturnType<typeof setTimeout> | undefined;
	private deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingRenewal = Promise.resolve();

	constructor(
		private readonly params: {
			onLost: (error: LockLostError) => void;
			renew: (leaseMs: number) => Promise<boolean>;
			options: ResolvedLockOptions;
			startedAt: number;
		},
	) {
		const { options, startedAt } = params;

		this.holdDeadline = startedAt + (options.maxHoldMs ?? Infinity);
		this.leaseDeadline = Math.min(
			startedAt + options.leaseMs,
			this.holdDeadline,
		);
		this.checkLeaseExpiry();
	}

	get signal(): AbortSignal {
		return this.controller.signal;
	}

	scheduleRenewal(): void {
		const interval = this.params.options.renewalIntervalMs;

		if (!this.active) return;
		if (this.holdDeadline - performance.now() <= interval) return;

		this.renewalTimer = setTimeout(() => {
			this.pendingRenewal = this.renew();
		}, interval);
	}

	async stop(): Promise<void> {
		this.stopped = true;

		clearTimeout(this.renewalTimer);
		clearTimeout(this.deadlineTimer);

		this.controller.abort(new DOMException("Lock scope ended", "AbortError"));
		// Finish any in-flight renewal before releasing ownership.
		await this.pendingRenewal;
	}

	private get active(): boolean {
		return !this.stopped && !this.lost;
	}

	private async renew(): Promise<void> {
		const requestedAt = performance.now();

		const {
			options: { key, ...options },
		} = this.params;
		const leaseMs = Math.floor(
			Math.min(options.leaseMs, this.holdDeadline - requestedAt),
		);

		// Do not renew an expired lease or exceed maxHoldMs when no whole milliseconds remain.
		if (requestedAt >= this.leaseDeadline || leaseMs <= 0) {
			this.lose("deadline");

			return;
		}

		try {
			const renewed = await this.params.renew(leaseMs);
			// A late confirmation must never resurrect a scope whose lease already expired.
			if (!this.active) return;

			if (performance.now() >= this.leaseDeadline) {
				this.lose("deadline");

				return;
			}

			if (!renewed) {
				this.lose("renewal");
				console.error(`[DistributedLock] lease lost: ${key}`);

				return;
			}

			this.leaseDeadline = requestedAt + leaseMs;
			this.checkLeaseExpiry();
			this.scheduleRenewal();
		} catch (cause) {
			if (!this.active) return;

			this.lose("renewal", cause);
			console.error(`[DistributedLock] lease renewal failed: ${key}`, cause);
		}
	}

	// Abort if the lease expired; otherwise schedule another expiry check, independently of renewal.
	private checkLeaseExpiry(): void {
		clearTimeout(this.deadlineTimer);

		const remainingMs = this.leaseDeadline - performance.now();

		if (remainingMs <= 0) {
			this.lose("deadline");

			return;
		}

		// Long leases exceed Node's timer limit, so check them in bounded steps.
		this.deadlineTimer = setTimeout(
			() => this.checkLeaseExpiry(),
			Math.min(Math.ceil(remainingMs), 2_147_483_647),
		);
	}

	private lose(detectedBy: "renewal" | "deadline", cause?: unknown): void {
		if (!this.active) return;
		this.lost = true;

		clearTimeout(this.renewalTimer);
		clearTimeout(this.deadlineTimer);

		const error = new LockLostError(this.params.options.key, detectedBy, {
			cause,
		});
		this.controller.abort(error);
		this.params.onLost(error);
	}
}
