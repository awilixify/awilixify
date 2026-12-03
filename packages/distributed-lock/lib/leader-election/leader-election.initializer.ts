import {
	Initializer,
	type InitializerContext,
	resolveDecoratorState,
} from "awilixify";
import type { Deps } from "../distributed-lock.module.js";
import { DISTRIBUTED_LOCK_METADATA_TOKEN } from "../locking/distributed-lock.metadata.js";
import { LEADER_ELECTION_METADATA_TOKEN } from "./leader-election.decorator.js";

type ElectionToken = typeof LEADER_ELECTION_METADATA_TOKEN;

export class LeaderElectionInitializer extends Initializer<ElectionToken> {
	readonly token = LEADER_ELECTION_METADATA_TOKEN;

	constructor(
		private readonly leaderElectionService: Deps["leaderElectionService"],
	) {
		super();
	}

	initialize(context: InitializerContext<ElectionToken>): void {
		const lockOptions = resolveDecoratorState(
			context.target,
			DISTRIBUTED_LOCK_METADATA_TOKEN,
		)?.methods.get(context.methodName);

		if (lockOptions?.lock || lockOptions?.instanceOwnership) {
			throw new Error(
				`Leader election hook "${context.moduleName}.${context.target.name}.${String(context.methodName)}" cannot use @DistributedLock() or @OnOneInstance()`,
			);
		}

		this.leaderElectionService.registerOnStartup(context.metadata, (leader) =>
			context.invoke(leader),
		);
	}
}
