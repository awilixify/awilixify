import { addAbortListener } from "node:events";
import type { AfterInit, BeforeShutdown } from "awilixify";
import type { Deps } from "../distributed-lock.module.js";
import { LockNotAcquiredError, LockShutdownError } from "../errors.js";
import type { LockExecutionContext } from "../locking/lock-context.js";
import { resolveOwnershipOptions } from "../resolve-lock-options.js";
import type { LeaderElectionOptions } from "./leader-election.decorator.js";

export type LeaderElectionRegistration = Readonly<{
	start: () => void;
	stop: () => Promise<void>;
}>;

type Election = {
	started: boolean;
	stopped: boolean;
	stopPromise?: Promise<void>;
	options: ReturnType<typeof resolveOwnershipOptions>;
	invoke: (leader: LockExecutionContext) => unknown;
	controller?: AbortController;
	timer?: ReturnType<typeof setTimeout>;
	pending?: Promise<void>;
};

export class LeaderElectionService implements AfterInit, BeforeShutdown {
	private readonly elections = new Map<string, Election>();
	private readonly startupElections = new Set<LeaderElectionRegistration>();
	private stopping = false;
	private shutdownPromise: Promise<void> | undefined;

	constructor(
		private readonly distributedLockService: Deps["distributedLockService"],
		private readonly lockConfig: Deps["lockConfig"],
		private readonly lockEvents: Deps["lockEvents"],
	) {}

	register(
		options: LeaderElectionOptions,
		invoke: (leader: LockExecutionContext) => unknown,
	): LeaderElectionRegistration {
		if (this.stopping) throw new LockShutdownError();

		const resolved = resolveOwnershipOptions(
			options,
			this.lockConfig.storeTimeoutMs,
		);

		if (this.elections.has(resolved.key)) {
			throw new Error(
				`Leader election "${resolved.key}" is already registered in this lock module`,
			);
		}

		const election: Election = {
			options: resolved,
			invoke,
			started: false,
			stopped: false,
		};
		this.elections.set(resolved.key, election);

		return {
			start: () => this.startElection(election),
			stop: () => this.stopElection(election),
		};
	}

	/** @internal Decorators register first; afterInit starts them once all listeners and definitions are ready. */
	registerOnStartup(
		options: LeaderElectionOptions,
		invoke: (leader: LockExecutionContext) => unknown,
	): void {
		this.startupElections.add(this.register(options, invoke));
	}

	afterInit(): void {
		if (this.stopping) return;

		// A leader's promise stays pending in the background until leadership ends;
		// awaiting it would block startup.
		for (const election of this.startupElections) election.start();

		this.startupElections.clear();
	}

	beforeShutdown(): Promise<void> {
		if (this.shutdownPromise) return this.shutdownPromise;

		this.stopping = true;

		this.startupElections.clear();
		this.shutdownPromise = Promise.allSettled(
			[...this.elections.values()].map((election) =>
				this.stopElection(election, new LockShutdownError()),
			),
		).then(() => {});

		return this.shutdownPromise;
	}

	private startElection(election: Election): void {
		if (this.stopping) throw new LockShutdownError();
		if (election.started || election.stopped) return;

		election.started = true;
		election.pending = this.runElection(election);
	}

	private stopElection(
		election: Election,
		reason: unknown = new DOMException("Leader election stopped", "AbortError"),
	): Promise<void> {
		if (election.stopPromise) return election.stopPromise;

		election.stopped = true;
		clearTimeout(election.timer);

		election.stopPromise = Promise.resolve(election.pending).finally(() => {
			this.elections.delete(election.options.key);
		});
		election.controller?.abort(reason);

		return election.stopPromise;
	}

	private async runElection(election: Election): Promise<void> {
		if (this.stopping || election.stopped) return;

		const controller = new AbortController();
		election.controller = controller;

		try {
			await this.distributedLockService.withLock(
				election.options.key,
				{ ...election.options, signal: controller.signal },
				// Keep the callback pending while leading so withLock() renews instead of releasing the lease.
				(context) => this.holdLeadership(election, context, controller),
				"leader-election",
			);
		} catch (error) {
			if (
				!(
					error instanceof LockNotAcquiredError ||
					error instanceof LockShutdownError
				) &&
				!(controller.signal.aborted && error === controller.signal.reason)
			) {
				console.error(
					`[DistributedLock] leader election failed: ${election.options.key}`,
					error,
				);
			}
		} finally {
			election.controller = undefined;

			if (!this.stopping && !election.stopped) {
				// A non-leader's attempt finishes here; retry on a timer instead of keeping its promise pending.
				election.timer = setTimeout(() => {
					election.pending = this.runElection(election);
				}, election.options.renewalIntervalMs);
			}
		}
	}

	private async holdLeadership(
		election: Election,
		context: LockExecutionContext,
		controller: AbortController,
	): Promise<void> {
		const { key, owner, fencingToken, signal } = context;
		let startupFailed = false;

		this.lockEvents.publish({
			type: "ownership-acquired",
			source: "leader-election",
			key,
			owner,
			fencingToken,
		});

		// Defer invocation so throwIfAborted(), synchronous invoke, and async invoke share the failure handler
		const startup = Promise.resolve()
			.then(() => {
				signal.throwIfAborted();

				return election.invoke(context);
			})
			.then(
				() => {},
				(error) => {
					if (signal.aborted) return;

					startupFailed = true;
					console.error(
						`[DistributedLock] leadership hook failed: ${key}`,
						error,
					);
					controller.abort(error);
				},
			);

		await new Promise<void>((resolve) => {
			const listener = addAbortListener(signal, () => {
				listener[Symbol.dispose]();

				this.lockEvents.publish({
					type: "ownership-lost",
					source: "leader-election",
					key,
					owner,
					fencingToken,
					reason: startupFailed
						? "startup-failed"
						: signal.reason instanceof LockShutdownError
							? "shutdown"
							: election.stopped
								? "stopped"
								: "lease-lost",
				});
				resolve();
			});
		});

		// Cancellation is cooperative: keep ownership until an in-flight hook settles.
		await startup;
	}
}
