import {
	Initializer,
	type InitializerContext,
	type OnShutdown,
	resolveDecoratorState,
} from "awilixify";
import type { Deps } from "../distributed-lock.module.js";
import { DISTRIBUTED_LOCK_METADATA_TOKEN } from "../locking/distributed-lock.metadata.js";
import { ON_LOCK_EVENT_METADATA_TOKEN } from "./on-lock-event.decorator.js";

type EventToken = typeof ON_LOCK_EVENT_METADATA_TOKEN;

export class LockEventListenerInitializer
	extends Initializer<EventToken>
	implements OnShutdown
{
	readonly token = ON_LOCK_EVENT_METADATA_TOKEN;
	private readonly unsubscribes = new Set<() => void>();

	constructor(private readonly distributedLock: Deps["distributedLock"]) {
		super();
	}

	initialize(context: InitializerContext<EventToken>): void {
		const lockOptions = resolveDecoratorState(
			context.target,
			DISTRIBUTED_LOCK_METADATA_TOKEN,
		)?.methods.get(context.methodName);

		if (lockOptions?.lock || lockOptions?.instanceOwnership) {
			throw new Error(
				`Lock event handler "${context.moduleName}.${context.target.name}.${String(context.methodName)}" cannot use @DistributedLock() or @OnOneInstance()`,
			);
		}

		for (const type of context.metadata) {
			const unsubscribe = this.distributedLock.events.subscribe(
				type,
				async (event) => {
					await context.invoke(event);
				},
			);

			this.unsubscribes.add(unsubscribe);
		}
	}

	onShutdown(): void {
		for (const unsubscribe of this.unsubscribes) unsubscribe();

		this.unsubscribes.clear();
	}
}
