import type { InterceptContext, Interceptor } from "awilixify";
import type { Cache as CacheManager } from "cache-manager";
import { CACHE_METADATA_TOKEN } from "./cache.decorator.js";

export class CacheInterceptor
	implements Interceptor<typeof CACHE_METADATA_TOKEN>
{
	readonly token = CACHE_METADATA_TOKEN;

	constructor(private readonly cacheManager: CacheManager) {}

	async intercept(context: InterceptContext<typeof CACHE_METADATA_TOKEN>) {
		const { key, ttl } = context.metadata;
		const resolvedKey = typeof key === "function" ? key(...context.args) : key;

		if (typeof resolvedKey !== "string" || !resolvedKey) {
			throw new Error("Cache key must resolve to a non-empty string");
		}

		return this.cacheManager.wrap(
			resolvedKey,
			async () => context.proceed(),
			ttl,
		);
	}
}
