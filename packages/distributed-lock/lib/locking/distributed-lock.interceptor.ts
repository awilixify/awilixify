import type { InterceptContext, Interceptor } from "awilixify";
import type { Deps } from "../distributed-lock.module.js";
import { DISTRIBUTED_LOCK_METADATA_TOKEN } from "./distributed-lock.metadata.js";

type LockToken = typeof DISTRIBUTED_LOCK_METADATA_TOKEN;

export class DistributedLockInterceptor implements Interceptor<LockToken> {
	public readonly token = DISTRIBUTED_LOCK_METADATA_TOKEN;

	constructor(private readonly distributedLock: Deps["distributedLock"]) {}

	async intercept(context: InterceptContext<LockToken>) {
		const { lock, instanceOwnership } = context.metadata;
		const metadata = {
			moduleName: context.moduleName,
			methodName: String(context.methodName),
		};

		if (lock) {
			const { key, signal, ...options } = lock;

			const result = await this.distributedLock.withLock(
				{
					key: key(...context.args),
					...options,
					signal: signal?.(...context.args),
					instanceOwnership,
				},
				() => context.proceed(),
				metadata,
			);

			return result.executed ? result.value : undefined;
		}

		if (instanceOwnership) {
			const result = await this.distributedLock.runOnOneInstance(
				instanceOwnership,
				() => context.proceed(),
				metadata,
			);

			return result.executed ? result.value : undefined;
		}

		return context.proceed();
	}
}
