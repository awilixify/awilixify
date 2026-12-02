import { createModule, type ModuleDef, type OnShutdown } from "awilixify";
import {
	type Cache as CacheManager,
	type CreateCacheOptions,
	createCache,
} from "cache-manager";
import { CacheInterceptor } from "./cache.interceptor.js";

export type CacheModuleOptions = CreateCacheOptions & {
	disconnectOnShutdown?: boolean;
};

type CacheModuleDef = ModuleDef<{
	providers: {
		cacheManager: CacheManager;
		cacheLifecycle: OnShutdown;
	};
	interceptors: { cache: typeof CacheInterceptor };
	exportKeys: ["cacheManager"];
	exportInterceptorKeys: ["cache"];
}>;

let nextId = 0;

export function CacheModule(options: CacheModuleOptions = {}) {
	const { disconnectOnShutdown = true, ...config } = options;

	return createModule<CacheModuleDef>({
		name: `CacheModule_${++nextId}`,
		providers: {
			cacheManager: {
				useFactory: () => createCache(config),
				lifetime: "SINGLETON",
			},
			cacheLifecycle: {
				useFactory: (cacheManager) => ({
					onShutdown: async () => {
						if (disconnectOnShutdown) await cacheManager.disconnect();
					},
				}),
				inject: ["cacheManager"],
				lifetime: "SINGLETON",
				eager: true,
			},
		},
		exports: ["cacheManager"],
		interceptors: { cache: CacheInterceptor },
		interceptorExports: ["cache"],
	});
}
