import type { ModuleDef } from "awilixify";
import type { Cache as CacheManager, CreateCacheOptions } from "cache-manager";
import { describe, expect, test } from "tstyche";
import { Cache, CacheModule } from "../index.js";

const cacheModule = CacheModule();
type App = ModuleDef<{ imports: [typeof cacheModule] }>;

declare function methodContext<Method extends (...args: any[]) => unknown>(
	method: Method,
): ClassMethodDecoratorContext<unknown, Method>;

describe("cache integration types", () => {
	test("exports the native cache-manager type", () => {
		expect<App["deps"]["cacheManager"]>().type.toBe<CacheManager>();
	});

	test("uses native options with optional shutdown control", () => {
		expect<Parameters<typeof CacheModule>[0]>().type.toBe<
			(CreateCacheOptions & { disconnectOnShutdown?: boolean }) | undefined
		>();
	});

	test("rejects synchronous methods and incompatible key arguments", () => {
		class Service {
			sync() {
				return 1;
			}

			async find(id: string) {
				return id;
			}
		}
		expect(Cache({ key: "sync" })).type.not.toBeCallableWith(
			Service.prototype.sync,
			methodContext(Service.prototype.sync),
		);
		expect(
			Cache({ key: (id: number) => `users:${id}` }),
		).type.not.toBeCallableWith(
			Service.prototype.find,
			methodContext(Service.prototype.find),
		);
		expect(Cache({ key: (id: string) => `users:${id}` })).type.toBeCallableWith(
			Service.prototype.find,
			methodContext(Service.prototype.find),
		);
	});
});
