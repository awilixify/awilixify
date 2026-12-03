import { addAbortListener } from "node:events";
import type { BeforeShutdown } from "awilixify";
import type { Deps } from "../distributed-lock.module.js";
import { LockNotAcquiredError, LockShutdownError } from "../errors.js";
import { resolveOwnershipOptions } from "../resolve-lock-options.js";
import type { LockOptions } from "./distributed-lock.decorator.js";
import type { DistributedLockService } from "./distributed-lock.service.js";
import type { LockContext, LockExecutionContext } from "./lock-context.js";
import type { OnOneInstanceOptions } from "./on-one-instance.decorator.js";

type InstanceOwnership = {
	ownershipContext: LockExecutionContext;
	pendingTasks: Set<Promise<unknown>>;
	releaseNotBefore: number;
};

export class InstanceOwnershipService implements BeforeShutdown {
	private stopping = false;
	private readonly ownerships = new Map<string, Promise<InstanceOwnership>>();

	constructor(
		private readonly distributedLockService: DistributedLockService,
		private readonly lockContext: LockContext,
		private readonly lockConfig: Deps["lockConfig"],
		private readonly lockEvents: Deps["lockEvents"],
	) {}

	async runOnOneInstance<T>(
		options: OnOneInstanceOptions,
		work: (lock: LockExecutionContext) => T | Promise<T>,
	): Promise<T> {
		this.throwIfShuttingDown();

		const ownershipOptions = resolveOwnershipOptions(
			options,
			this.lockConfig.storeTimeoutMs,
		);

		let pending = this.ownerships.get(ownershipOptions.key);

		if (!pending) {
			pending = this.acquireOwnership(ownershipOptions.key, ownershipOptions);
			this.ownerships.set(ownershipOptions.key, pending);
		}

		const ownership = await pending;

		this.throwIfShuttingDown();

		if (ownership.ownershipContext.signal.aborted)
			throw new LockNotAcquiredError(ownershipOptions.key, 1);

		const invocation = Promise.resolve().then(() => {
			this.throwIfShuttingDown();

			ownership.ownershipContext.signal.throwIfAborted();
			ownership.releaseNotBefore = Math.max(
				ownership.releaseNotBefore,
				performance.now() + ownershipOptions.minOwnershipMsAfterInvocation,
			);

			return this.lockContext.run(ownership.ownershipContext, () =>
				work(ownership.ownershipContext),
			);
		});

		ownership.pendingTasks.add(invocation);

		void invocation.then(
			() => ownership.pendingTasks.delete(invocation),
			() => ownership.pendingTasks.delete(invocation),
		);

		return invocation;
	}

	beforeShutdown(): void {
		// The shared lock service aborts and drains the tracked ownership lifetimes.
		this.stopping = true;
	}

	private acquireOwnership(
		key: string,
		options: LockOptions,
	): Promise<InstanceOwnership> {
		return new Promise<InstanceOwnership>((resolve, reject) => {
			let acquired = false;

			const lifetime = this.distributedLockService.withLock(
				key,
				options,
				async (ownershipContext) => {
					const ownership: InstanceOwnership = {
						ownershipContext,
						pendingTasks: new Set(),
						releaseNotBefore: 0,
					};
					acquired = true;

					this.lockEvents.publish({
						type: "ownership-acquired",
						source: "on-one-instance",
						key: ownershipContext.key,
						owner: ownershipContext.owner,
						fencingToken: ownershipContext.fencingToken,
					});

					resolve(ownership);

					// Keep this callback pending so withLock() keeps renewing instead of releasing ownership.
					await this.holdOwnership(ownership);
				},
				"instance-ownership",
			);

			void lifetime.then(
				() => this.ownerships.delete(key),
				(cause) => {
					this.ownerships.delete(key);

					if (!acquired) reject(cause);
					else
						console.error(
							`[DistributedLock] instance ownership cleanup failed: ${key}`,
							cause,
						);
				},
			);
		});
	}

	private async holdOwnership(ownership: InstanceOwnership): Promise<void> {
		const { key, owner, fencingToken, signal } = ownership.ownershipContext;

		await new Promise<void>((resolve) => {
			const listener = addAbortListener(signal, () => {
				listener[Symbol.dispose]();

				this.lockEvents.publish({
					type: "ownership-lost",
					source: "on-one-instance",
					key,
					owner,
					fencingToken,
					reason:
						signal.reason instanceof LockShutdownError
							? "shutdown"
							: "lease-lost",
				});
				resolve();
			});
		});

		// Aborting the signal does not stop callbacks. Wait for them to finish before releasing ownership.
		while (ownership.pendingTasks.size > 0) {
			await Promise.allSettled([...ownership.pendingTasks]);
		}

		// The shared lock service keeps renewing while this callback waits.
		if (signal.reason instanceof LockShutdownError) {
			const remainingMs = ownership.releaseNotBefore - performance.now();

			if (remainingMs > 0) {
				await new Promise<void>((resolve) =>
					setTimeout(resolve, Math.ceil(remainingMs)),
				);
			}
		}
	}

	private throwIfShuttingDown(): void {
		if (this.stopping) throw new LockShutdownError();
	}
}
