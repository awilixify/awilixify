import type { Deps } from "./distributed-lock.module.js";
import { LockNotAcquiredError, LockShutdownError } from "./errors.js";
import type { InvocationSkippedEvent } from "./events/lock-events.js";
import type { LeaderElectionOptions } from "./leader-election/leader-election.decorator.js";
import type { LeaderElectionRegistration } from "./leader-election/leader-election.service.js";
import type { LockOptions } from "./locking/distributed-lock.decorator.js";
import type { LockExecutionContext } from "./locking/lock-context.js";
import type { OnOneInstanceOptions } from "./locking/on-one-instance.decorator.js";

export type LockEvents = Readonly<Pick<Deps["lockEvents"], "subscribe">>;
export type LockInvocationMetadata = Pick<
	InvocationSkippedEvent,
	"moduleName" | "methodName"
>;
export type WithLockOptions = LockOptions & {
	key: string;
	instanceOwnership?: OnOneInstanceOptions;
};

export type SkipReason = InvocationSkippedEvent["reason"];
export type LockResult<T> =
	| { executed: true; value: T }
	| { executed: false; reason: SkipReason };

type InvocationStage = "ownership" | "execution-lock" | "work";
type LockWork<T> = (context: LockExecutionContext) => T | Promise<T>;
type Invocation = {
	stage: InvocationStage;
	key: string;
	signal?: AbortSignal;
	metadata?: LockInvocationMetadata;
};

export class DistributedLockClient {
	readonly events: LockEvents;

	constructor(
		private readonly distributedLockService: Deps["distributedLockService"],
		private readonly instanceOwnershipService: Deps["instanceOwnershipService"],
		private readonly leaderElectionService: Deps["leaderElectionService"],
		private readonly lockContext: Deps["lockContext"],
		private readonly lockEvents: Deps["lockEvents"],
	) {
		this.events = {
			subscribe: lockEvents.subscribe.bind(lockEvents),
		};
	}

	get context(): LockExecutionContext | undefined {
		return this.lockContext.current;
	}

	async withLock<T>(
		options: WithLockOptions,
		work: LockWork<T>,
		metadata?: LockInvocationMetadata,
	): Promise<LockResult<T>> {
		const { key, instanceOwnership, ...lockOptions } = options;
		const invocation: Invocation = {
			stage: instanceOwnership ? "ownership" : "execution-lock",
			key: instanceOwnership?.key ?? key,
			signal: lockOptions.signal,
			metadata,
		};

		const acquireExecutionLock = (ownership?: LockExecutionContext) => {
			invocation.stage = "execution-lock";
			invocation.key = key;
			const signal =
				lockOptions.signal && ownership
					? AbortSignal.any([lockOptions.signal, ownership.signal])
					: (lockOptions.signal ?? ownership?.signal);

			return this.distributedLockService.withLock(
				key,
				{ ...lockOptions, signal },
				(context) => {
					invocation.stage = "work";

					return work(context);
				},
			);
		};

		try {
			// Do not acquire persistent ownership for an already-cancelled invocation.
			lockOptions.signal?.throwIfAborted();

			if (!instanceOwnership) {
				const value = await acquireExecutionLock();

				return { executed: true, value };
			}

			const value = await this.instanceOwnershipService.runOnOneInstance(
				instanceOwnership,
				acquireExecutionLock,
			);

			return { executed: true, value };
		} catch (error) {
			return this.handleInvocationError(error, invocation);
		}
	}

	async runOnOneInstance<T>(
		options: OnOneInstanceOptions,
		work: LockWork<T>,
		metadata?: LockInvocationMetadata,
	): Promise<LockResult<T>> {
		const invocation: Invocation = {
			stage: "ownership",
			key: options.key,
			metadata,
		};

		try {
			const value = await this.instanceOwnershipService.runOnOneInstance(
				options,
				(context) => {
					invocation.stage = "work";

					return work(context);
				},
			);

			return { executed: true, value };
		} catch (error) {
			return this.handleInvocationError(error, invocation);
		}
	}

	registerElection(
		options: LeaderElectionOptions,
		onAcquired: (context: LockExecutionContext) => unknown,
	): LeaderElectionRegistration {
		return this.leaderElectionService.register(options, onAcquired);
	}

	private handleInvocationError(
		error: unknown,
		{ stage, key, signal, metadata }: Invocation,
	): LockResult<never> {
		if (signal?.aborted && error === signal.reason) throw error;
		// Keep the work stage through cleanup so release failures cannot become skips.
		if (
			stage === "work" ||
			!(
				error instanceof LockNotAcquiredError ||
				error instanceof LockShutdownError
			)
		)
			throw error;

		return {
			executed: false,
			reason: this.reportSkip(key, error, stage, metadata),
		};
	}

	private reportSkip(
		key: string,
		error: LockNotAcquiredError | LockShutdownError,
		stage: Exclude<InvocationStage, "work">,
		metadata?: LockInvocationMetadata,
	): SkipReason {
		const reason =
			error instanceof LockShutdownError
				? "shutdown"
				: stage === "ownership"
					? "ownership-unavailable"
					: "run-lock-unavailable";

		this.lockEvents.publish({
			type: "invocation-skipped",
			key,
			...metadata,
			reason,
		});

		const message =
			error instanceof LockShutdownError
				? "service shutting down"
				: "lock unavailable";

		const invocation =
			metadata?.moduleName && metadata.methodName
				? `${metadata.moduleName}.${metadata.methodName}: `
				: "";
		console.debug(`[DistributedLock] skipped ${invocation}${message}: ${key}`);

		return reason;
	}
}
