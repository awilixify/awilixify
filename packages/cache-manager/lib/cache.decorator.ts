import { createDecoratorStateUpdater } from "awilixify";

export type CacheOptions<Args extends unknown[] = any[]> = {
	key: string | ((...args: Args) => string);
	/** Milliseconds. Omit to use the cache manager's default TTL. */
	ttl?: number;
};

const updater = createDecoratorStateUpdater("Cache", {
	method: (): CacheOptions => undefined as never,
});

export const CACHE_METADATA_TOKEN = updater.token;

export function Cache<Args extends unknown[] = any[]>(
	options: CacheOptions<Args>,
) {
	if (
		options.ttl !== undefined &&
		(!Number.isFinite(options.ttl) || options.ttl < 0)
	) {
		throw new Error("Cache TTL must be a finite, non-negative number");
	}

	if (
		typeof options.key !== "function" &&
		(typeof options.key !== "string" || !options.key)
	) {
		throw new Error("Cache key must be a non-empty string or a function");
	}

	return <This, MethodArgs extends Args, Value>(
		_target: (this: This, ...args: MethodArgs) => Promise<Value>,
		context: ClassMethodDecoratorContext<
			This,
			(this: This, ...args: MethodArgs) => Promise<Value>
		>,
	) => {
		updater.update(context, { method: () => ({ ...options }) });
	};
}
