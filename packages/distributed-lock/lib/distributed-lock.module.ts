import { createModule, type ModuleDef } from "awilixify";

import { DistributedLockClient } from "./distributed-lock.client.js";
import { LockEventListenerInitializer } from "./events/lock-event-listener.initializer.js";
import { LockEvents } from "./events/lock-events.js";
import { LeaderElectionInitializer } from "./leader-election/leader-election.initializer.js";
import { LeaderElectionService } from "./leader-election/leader-election.service.js";
import { DistributedLockInterceptor } from "./locking/distributed-lock.interceptor.js";
import { DistributedLockService } from "./locking/distributed-lock.service.js";
import { InstanceOwnershipService } from "./locking/instance-ownership.service.js";
import { LockContext } from "./locking/lock-context.js";
import type { LockStore } from "./stores/lock-store.interface.js";

export type DistributedLockModuleOptions = {
	store: LockStore;
	/** Maximum duration of each store call in milliseconds. Defaults to 10,000 ms. */
	storeTimeoutMs?: number;
};

type DistributedLockModuleDef = ModuleDef<{
	providers: {
		distributedLock: DistributedLockClient;
		distributedLockService: DistributedLockService;
		instanceOwnershipService: InstanceOwnershipService;
		leaderElectionService: LeaderElectionService;
		lockContext: LockContext;
		lockEvents: LockEvents;
		lockStore: LockStore;
		lockConfig: Pick<DistributedLockModuleOptions, "storeTimeoutMs">;
	};
	interceptors: {
		distributedLockInterceptor: typeof DistributedLockInterceptor;
	};
	initializers: {
		onLockEvent: typeof LockEventListenerInitializer;
		leaderElection: typeof LeaderElectionInitializer;
	};
	exportKeys: ["distributedLock"];
	exportInterceptorKeys: ["distributedLockInterceptor"];
	exportInitializerKeys: ["onLockEvent", "leaderElection"];
}>;

export type Deps = DistributedLockModuleDef["deps"];

let nextId = 0;

export function DistributedLockModule(options: DistributedLockModuleOptions) {
	return createModule<DistributedLockModuleDef>({
		name: `DistributedLockModule_${++nextId}`,
		providers: {
			distributedLock: {
				useClass: DistributedLockClient,
				lifetime: "SINGLETON",
			},
			lockStore: options.store,
			lockConfig: { storeTimeoutMs: options.storeTimeoutMs },
			lockContext: { useClass: LockContext, lifetime: "SINGLETON" },
			lockEvents: { useClass: LockEvents, lifetime: "SINGLETON" },
			distributedLockService: {
				useClass: DistributedLockService,
				lifetime: "SINGLETON",
			},
			instanceOwnershipService: {
				useClass: InstanceOwnershipService,
				lifetime: "SINGLETON",
			},
			leaderElectionService: {
				useClass: LeaderElectionService,
				lifetime: "SINGLETON",
				eager: true,
			},
		},
		exports: ["distributedLock"],
		interceptors: { distributedLockInterceptor: DistributedLockInterceptor },
		interceptorExports: ["distributedLockInterceptor"],
		initializers: {
			onLockEvent: LockEventListenerInitializer,
			leaderElection: LeaderElectionInitializer,
		},
		initializerExports: ["onLockEvent", "leaderElection"],
	});
}
