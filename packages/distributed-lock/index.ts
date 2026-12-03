export {
	DistributedLock,
	type LockOptions,
} from "./lib/distributed-lock.decorator.js";
export { DistributedLockInterceptor } from "./lib/distributed-lock.interceptor.js";
export {
	DistributedLockModule,
	type DistributedLockModuleOptions,
} from "./lib/distributed-lock.module.js";
export { DistributedLockService } from "./lib/distributed-lock.service.js";
export type { LockStore } from "./lib/lock-store.interface.js";
export {
	type RedisLockClient,
	RedisLockStore,
} from "./lib/redis-lock-store.js";
