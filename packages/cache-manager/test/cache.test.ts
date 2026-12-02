import { DIContext } from "awilixify";
import type { Cache as CacheManager } from "cache-manager";
import { Keyv } from "keyv";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Cache, CacheModule } from "../index.js";

const contexts: ReturnType<typeof DIContext.create>[] = [];

function bootstrap(
	service: new (...args: any[]) => object,
	module = CacheModule(),
) {
	const app = DIContext.create({
		name: "App",
		imports: [module],
		providers: { service },
	});
	contexts.push(app);

	return app;
}

afterEach(async () => {
	await Promise.all(contexts.splice(0).map((app) => app.close()));
	vi.useRealTimers();
});

describe("method caching", () => {
	it("caches by arguments and preserves this", async () => {
		const load = vi.fn(async (id: string) => ({ id }));
		class Service {
			readonly prefix = "user:";

			@Cache({ key: (id: string) => `users:${id}`, ttl: 60_000 })
			async find(id: string) {
				return load(`${this.prefix}${id}`);
			}
		}

		const app = bootstrap(Service);
		const service = app.scope.resolve<Service>("service");

		expect(await service.find("1")).toEqual({ id: "user:1" });
		expect(await service.find("1")).toEqual({ id: "user:1" });
		expect(await service.find("2")).toEqual({ id: "user:2" });
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("uses the module TTL and allows a method override", async () => {
		vi.useFakeTimers();
		const now = Date.now();
		class Service {
			@Cache({ key: "default" })
			async defaultTTL() {
				return "value";
			}

			@Cache({ key: "override", ttl: 200 })
			async overriddenTTL() {
				return "value";
			}
		}
		const app = bootstrap(Service, CacheModule({ ttl: 100 }));
		const service = app.scope.resolve<Service>("service");
		const cache = app.scope.resolve<CacheManager>("cacheManager");

		await service.defaultTTL();
		await service.overriddenTTL();

		expect(await cache.ttl("default")).toBe(now + 100);
		expect(await cache.ttl("override")).toBe(now + 200);
	});

	it("injects the native cache manager with configured stores", () => {
		const store = new Keyv();
		class Service {
			constructor(readonly cacheManager: CacheManager) {}
		}
		const app = bootstrap(Service, CacheModule({ stores: [store] }));
		const service = app.scope.resolve<Service>("service");

		expect(service.cacheManager.stores).toEqual([store]);
	});

	it("rejects invalid metadata and empty computed keys", async () => {
		expect(() => Cache({ key: "" })).toThrow("Cache key");
		for (const ttl of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => Cache({ key: "key", ttl })).toThrow("Cache TTL");
		}
		class Service {
			@Cache({ key: () => "" })
			async find() {
				return "value";
			}
		}

		const service = bootstrap(Service).scope.resolve<Service>("service");

		await expect(async () => service.find()).rejects.toThrow("Cache key");
	});
});

describe("cache module lifecycle", () => {
	it.each([undefined, true, false])(
		"respects store cleanup with option %s",
		async (disconnectOnShutdown) => {
			const store = new Keyv();
			const disconnect = vi.spyOn(store, "disconnect");
			const module = CacheModule({ stores: [store], disconnectOnShutdown });

			const app = bootstrap(class Service {}, module);

			await app.init();
			await app.close();

			expect(disconnect).toHaveBeenCalledTimes(
				disconnectOnShutdown !== false ? 1 : 0,
			);

			if (disconnectOnShutdown === false) await store.disconnect();
		},
	);
});
