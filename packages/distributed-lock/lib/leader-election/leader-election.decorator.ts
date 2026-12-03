import { createDecoratorStateUpdater } from "awilixify";
import type { LockExecutionContext } from "../locking/lock-context.js";
import type { OnOneInstanceOptions } from "../locking/on-one-instance.decorator.js";

export type LeaderElectionOptions = Omit<
	OnOneInstanceOptions,
	"minOwnershipMsAfterInvocation"
>;

const updater = createDecoratorStateUpdater("Leader Elections", {
	method: (): LeaderElectionOptions => undefined as never,
});

export const LEADER_ELECTION_METADATA_TOKEN = updater.token;

export function LeaderElection(options: LeaderElectionOptions) {
	return function decorate<TThis, TReturn>(
		_target: (this: TThis, leader: LockExecutionContext) => TReturn,
		context: ClassMethodDecoratorContext<
			TThis,
			(this: TThis, leader: LockExecutionContext) => TReturn
		>,
	): void {
		updater.update(context, { method: () => options });
	};
}
