import { createContainer } from "awilix";
import { describe, expect, it, vi } from "vitest";
import { configureModule } from "../../lib/di/modules/configure-module.js";
import { ConfiguredModuleResolver } from "../../lib/di/modules/configured-module-resolver.js";

describe("ConfiguredModuleResolver", () => {
	it("passes ordinary modules through without registering dependencies", () => {
		const register = vi.fn(() => createContainer());
		const resolver = new ConfiguredModuleResolver(register);

		const module = { name: "Ordinary" };

		expect(resolver.resolve(module)).toBe(module);
		expect(register).not.toHaveBeenCalled();
	});

	it.each(["sync", "async"])(
		"caches results but allows retry after failure, %s",
		async (mode) => {
			const register = vi.fn(() => createContainer());
			const resolver = new ConfiguredModuleResolver(register);

			const result = { name: "Configured" };
			const error = new Error("Configuration failed");
			const factory = vi
				.fn(() => result)
				.mockImplementationOnce(() => {
					throw error;
				});
			const descriptor = configureModule({
				imports: [],
				inject: [],
				useFactory: factory,
			});

			const resolve = async () =>
				mode === "sync"
					? resolver.resolve(descriptor)
					: resolver.resolveAsync(descriptor);

			await expect(resolve()).rejects.toThrow(error);
			expect(await resolve()).toBe(result);
			expect(await resolve()).toBe(result);
			expect(factory).toHaveBeenCalledTimes(2);
			expect(register).toHaveBeenCalledTimes(2);
			expect(register).toHaveBeenCalledWith({
				name: descriptor.name,
				imports: [],
			});
		},
	);
});
