import { createDecoratorStateUpdater } from "awilixify";
import type { DistributedLockConfig } from "./distributed-lock.decorator.js";
import type { OnOneInstanceOptions } from "./on-one-instance.decorator.js";

type DistributedLockMethodState = {
	lock?: DistributedLockConfig<any[]>;
	instanceOwnership?: OnOneInstanceOptions;
};

export const distributedLockStateUpdater: ReturnType<
	typeof createDecoratorStateUpdater<{
		method: () => DistributedLockMethodState;
	}>
> = createDecoratorStateUpdater("distributedLock", {
	method: (): DistributedLockMethodState => ({}),
});

export const DISTRIBUTED_LOCK_METADATA_TOKEN =
	distributedLockStateUpdater.token;
