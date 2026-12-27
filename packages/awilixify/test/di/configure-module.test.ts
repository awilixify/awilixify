import { Lifetime } from "awilix";
import { describe, expect, it, vi } from "vitest";
import {
	type AnyModule,
	AsyncDIContext,
	configureModule,
	createModule,
	DIContext,
	forwardRef,
	type ModuleDef,
	overrideModule,
} from "../../index.js";
import * as ERRORS from "../../lib/di/errors.js";

declare module "../../index.js" {
	interface GlobalDependencies {
		configuredGlobalAnswer: number;
	}
}

function configurationFixture(calls: string[]) {
	class ConfigService {
		host = "broker:5672";
		constructor() {
			calls.push("config.constructor");
		}
		async onInit() {
			calls.push("config.onInit");
		}
		afterInit() {
			calls.push("config.afterInit");
		}
	}

	type ConfigDef = ModuleDef<{
		providers: { config: ConfigService };
		exportKeys: ["config"];
	}>;
	const configModule = createModule<ConfigDef>({
		name: "Config",
		providers: { config: { useClass: ConfigService, eager: true } },
		exports: ["config"],
	});

	const factory = vi.fn((config: ConfigService) => {
		calls.push("factory");

		return {
			name: "Messaging",
			providers: { host: config.host },
			exports: ["host"],
		};
	});

	const messaging = configureModule({
		imports: [configModule],
		inject: ["config"],
		useFactory: factory,
	});

	return { configModule, messaging, factory };
}

function asyncFixture() {
	const resource = { host: "broker:5672", onInit: vi.fn() };
	const providerFactory = vi.fn(async () => resource);
	type Resource = typeof resource;

	class Lifecycle {
		constructor(private resource: Resource) {}
		onInit() {
			this.resource.onInit();
		}
	}

	type DependencyDef = ModuleDef<{
		providers: { resource: typeof resource; lifecycle: Lifecycle };
		exportKeys: ["resource"];
	}>;
	const dependency = createModule<DependencyDef>({
		name: "Dependency",
		providers: {
			resource: { useFactory: async () => providerFactory() },
			lifecycle: { useClass: Lifecycle, eager: true },
		},
		exports: ["resource"],
	});
	type MessagingDef = ModuleDef<{
		providers: { endpoint: string };
		exportKeys: ["endpoint"];
	}>;
	const factory = vi.fn(async ({ host }: typeof resource) =>
		createModule<MessagingDef>({
			name: "Messaging",
			providers: { endpoint: host },
			exports: ["endpoint"],
		}),
	);
	const configured = configureModule({
		imports: [dependency],
		inject: ["resource"],
		useFactory: factory,
	});

	return { resource, dependency, configured, factory, providerFactory };
}

class Connection {
	constructor(public host: string) {}
}

describe.each([
	{
		name: "sync",
		Context: DIContext,
		createResource: (connection: Connection) => connection,
	},
	{
		name: "async",
		Context: AsyncDIContext,
		createResource: async (connection: Connection) => connection,
	},
])("configureModule shared behavior, $name", ({ Context, createResource }) => {
	const create = (...args: Parameters<typeof DIContext.create>) =>
		Promise.resolve().then(() => Context.create(...args));

	it.each([false, true])(
		"keeps local providers private and manages their lifecycle, global: %s",
		async (global) => {
			const onInit = vi.fn();
			const onShutdown = vi.fn();
			const dispose = vi.fn();
			class Config {
				constructor(public host: string) {}
				onInit() {
					onInit();
				}
				onShutdown() {
					onShutdown();
				}
			}
			const factory = vi.fn((config: Config, enabled: boolean) => ({
				name: "Configured",
				providers: { endpoint: enabled ? "disabled" : config.host },
				exports: ["endpoint"],
			}));

			const configured = configureModule({
				providers: {
					host: "broker:5672",
					enabled: false,
					config: { useClass: Config, eager: true, dispose },
				},
				inject: ["config", "enabled"],
				useFactory: factory,
			});

			const context = await create(
				{ name: "App", imports: global ? [] : [configured] },
				{ globalModules: global ? [configured] : [] },
			);

			try {
				expect(context.scope.resolve("endpoint")).toBe("broker:5672");

				for (const key of ["host", "enabled", "config"]) {
					expect(context.scope.hasRegistration(key)).toBe(false);
				}

				const config = factory.mock.calls[0]?.[0];
				expect(factory).toHaveBeenCalledExactlyOnceWith(
					expect.any(Config),
					false,
				);

				expect(onInit).not.toHaveBeenCalled();
				expect(dispose).not.toHaveBeenCalled();

				await context.init();

				expect(onInit).toHaveBeenCalledOnce();
				await context.close();
				expect(onShutdown).toHaveBeenCalledOnce();
				expect(dispose).toHaveBeenCalledExactlyOnceWith(config);
			} finally {
				await context.close();
			}
		},
	);

	it("defers scope calls and shares one configured factory per context", async () => {
		const resource = { host: "broker" };
		const onShutdown = vi.fn();
		const scopeFactory = vi.fn(
			(key: string, connection: Connection, root: AnyModule) => ({
				name: `Scope_${key}`,
				imports: [root],
				providers: {
					value: { useFactory: () => ({ key, resource: connection }) },
				},
				exports: ["value"],
			}),
		);

		const configureFactory = vi.fn((connection: Connection) => {
			const factory = Object.assign(
				function ModuleFactory(key: string): AnyModule {
					return scopeFactory(key, connection, factory);
				},
				{
					providers: {
						lifecycle: { useFactory: () => ({ onShutdown }), eager: true },
					},
				},
			);
			return factory;
		});

		const configured = configureModule({
			providers: {
				connection: resource,
				resource: {
					inject: ["connection"],
					useFactory: createResource,
					lifetime: "SINGLETON",
				},
			},
			inject: ["resource"],
			useFactory: configureFactory,
		});

		const one = configured("one");
		const two = configured("two");

		expect(configureFactory).not.toHaveBeenCalled();
		expect(scopeFactory).not.toHaveBeenCalled();

		const root = {
			name: "App",
			imports: [
				configured,
				{ name: "One", imports: [one] },
				{ name: "Again", imports: [one] },
				{ name: "Two", imports: [two] },
			],
		};

		const contexts = await Promise.all([create(root), create(root)]);

		try {
			expect(configureFactory).toHaveBeenCalledTimes(2);
			expect(configureFactory.mock.calls).toEqual([[resource], [resource]]);
			expect(scopeFactory).toHaveBeenCalledTimes(4);

			for (const context of contexts) {
				const first = context.importedScopes.get("One")?.scope.resolve("value");
				expect(first).toEqual({ key: "one", resource });
				expect(
					context.importedScopes.get("Again")?.scope.resolve("value"),
				).toBe(first);
				expect(
					context.importedScopes.get("Two")?.scope.resolve("value"),
				).toEqual({ key: "two", resource });

				await context.init();
			}
		} finally {
			await Promise.all(contexts.map((context) => context.close()));
		}
		expect(onShutdown).toHaveBeenCalledTimes(2);
	});

	it("rejects scope configuration cycles instead of hanging", async () => {
		const configured = configureModule({
			inject: [],
			useFactory: () => (): AnyModule => scoped,
		});
		const scoped = configured();
		await expect(create({ name: "App", imports: [scoped] })).rejects.toThrow(
			ERRORS.CircularModuleConfigurationDependencyError,
		);
	});

	it("propagates scope factory failures and validates scoped results", async () => {
		const error = new Error("Invalid scope");
		const configured = configureModule({
			inject: [],
			useFactory:
				() =>
				(invalid: boolean): AnyModule => {
					if (invalid) return null as unknown as AnyModule;

					throw error;
				},
		});

		await expect(
			create({ name: "App", imports: [configured(false)] }),
		).rejects.toThrow(error);
		await expect(
			create({ name: "App", imports: [configured(true)] }),
		).rejects.toThrow(ERRORS.InvalidModuleConfigurationFactoryResultError);
	});

	it("scoped descriptors expose providers through DI, not direct field access", async () => {
		const configured = configureModule({
			inject: [],
			useFactory: () =>
				Object.assign(
					() => ({
						name: "Scoped",
						providers: { answer: 42 },
						exports: ["answer"],
					}),
					{ description: "factory" },
				),
		});
		const scoped = configured();
		// The retained generic signature describes the resolved module. Only imports
		// may consume this descriptor; reading concrete fields early is unsupported.
		expect(scoped.providers).toBeUndefined();
		expect(configured.description).toBeUndefined();
		const context = await create({ name: "App", imports: [scoped] });
		try {
			expect(context.scope.resolve("answer")).toBe(42);
		} finally {
			await context.close();
		}
	});

	it("rejects runtime scope calls on non-callable configured modules", async () => {
		const configured = configureModule({
			inject: [],
			useFactory: () => ({ name: "Static" }),
		});
		// @ts-expect-error Static configured modules have no public call signature.
		const scoped = configured({ keys: ["auth"] });
		await expect(create({ name: "App", imports: [scoped] })).rejects.toThrow(
			ERRORS.ConfiguredModuleNotCallableError,
		);
	});

	it("injects imported exports through a local provider into the module factory", async () => {
		type SourceDef = ModuleDef<{
			providers: { connection: Connection };
			exportKeys: ["connection"];
		}>;
		const source = createModule<SourceDef>({
			name: "Source",
			providers: { connection: new Connection("broker:5672") },
			exports: ["connection"],
		});

		const configured = configureModule({
			imports: [source],
			providers: {
				resource: { inject: ["connection"], useFactory: createResource },
			},
			inject: ["resource"],
			useFactory: (resource) => ({
				name: "Configured",
				providers: { endpoint: resource.host },
				exports: ["endpoint"],
			}),
		});

		const context = await create({ name: "App", imports: [configured] });

		try {
			expect(context.scope.resolve("endpoint")).toBe("broker:5672");
		} finally {
			await context.close();
		}
	});

	it("validates local dependencies before running the module factory", async () => {
		const factory = vi.fn(() => ({ name: "Configured" }));
		const providers: NonNullable<AnyModule["providers"]> = {
			resource: { inject: ["missing"], useFactory: () => ({}) },
		};
		const configured = configureModule({
			providers,
			inject: [],
			useFactory: factory,
		});
		await expect(
			create({ name: "App", imports: [configured] }),
		).rejects.toThrow(ERRORS.DependencyNotFoundError);
		expect(factory).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"makes ordinary globals available to configuration imports, configured first: %s",
		async (configuredFirst) => {
			const settings = {
				name: "Settings",
				providers: { host: "broker:5672" },
				exports: ["host"],
			};
			type ConnectionDef = ModuleDef<{
				providers: { connection: Connection; resource: Connection };
				exportKeys: ["resource"];
			}>;
			const connections = createModule<ConnectionDef>({
				name: "Connections",
				providers: {
					connection: Connection,
					resource: { inject: ["connection"], useFactory: createResource },
				},
				exports: ["resource"],
			});
			const configured = configureModule({
				imports: [connections],
				inject: ["resource"],
				useFactory: ({ host }) => ({
					name: "Messaging",
					providers: { endpoint: host },
					exports: ["endpoint"],
				}),
			});
			const context = await create(
				{ name: "App" },
				{
					globalModules: configuredFirst
						? [configured, settings]
						: [settings, configured],
				},
			);
			try {
				expect(context.scope.resolve("endpoint")).toBe("broker:5672");
			} finally {
				await context.close();
			}
		},
	);

	it.each([false, true])(
		"rejects configuration cycles, global: %s",
		async (global) => {
			const dependency: AnyModule = {
				name: "Dependency",
				imports: [forwardRef(() => configured)],
			};
			const configured = configureModule({
				imports: [dependency],
				inject: [],
				useFactory: () => ({ name: "Configured" }),
			});
			await expect(
				create(
					{ name: "App", imports: global ? [] : [configured] },
					{ globalModules: global ? [{ name: "Ordinary" }, configured] : [] },
				),
			).rejects.toThrow(ERRORS.CircularModuleConfigurationDependencyError);
		},
	);

	it("allows ordinary forward-reference cycles in configuration dependencies", async () => {
		const one: AnyModule = { name: "One" };
		const two = { name: "Two", imports: [forwardRef(() => one)] };
		one.imports = [two];
		const configured = configureModule({
			imports: [one],
			inject: [],
			useFactory: () => ({ name: "Configured" }),
		});
		const context = await create({ name: "App", imports: [configured] });
		await context.close();
	});

	it("rejects configured globals that import another global", async () => {
		const ordinary = { name: "Ordinary" };
		const configured = configureModule({
			imports: [],
			inject: [],
			useFactory: () => ({ name: "Configured", imports: [ordinary] }),
		});
		await expect(
			create(
				{ name: "App" },
				{
					globalModules: [configured, ordinary],
				},
			),
		).rejects.toThrow(ERRORS.GlobalModuleImportsGlobalModuleError);
	});

	it("rejects duplicate globals before running configuration factories", async () => {
		const factory = vi.fn(() => ({ name: "Configured" }));
		const configured = configureModule({
			imports: [],
			inject: [],
			useFactory: factory,
		});
		await expect(
			create(
				{ name: "App" },
				{
					globalModules: [configured, configured],
				},
			),
		).rejects.toThrow(ERRORS.DuplicateModuleImportError);
		expect(factory).not.toHaveBeenCalled();
	});

	it("makes configured globals available to configuration factories in registration order", async () => {
		const first = configureModule({
			inject: [],
			useFactory: () => ({
				name: "First",
				providers: { configuredGlobalAnswer: 42 },
				exports: ["configuredGlobalAnswer"],
			}),
		});
		const second = configureModule({
			inject: ["configuredGlobalAnswer"],
			useFactory: (answer) => ({
				name: "Second",
				providers: { doubledAnswer: 2 * answer },
				exports: ["doubledAnswer"],
			}),
		});
		const context = await create(
			{ name: "App" },
			{ globalModules: [first, second] },
		);
		try {
			expect(context.scope.resolve("doubledAnswer")).toBe(84);
		} finally {
			await context.close();
		}

		await expect(
			create({ name: "App" }, { globalModules: [second, first] }),
		).rejects.toThrow(ERRORS.ModuleConfigurationDependencyNotFoundError);
	});

	it("wires configured globals into ordinary modules", async () => {
		class Consumer {
			constructor(public answer: number) {}
		}
		const global = configureModule({
			imports: [],
			inject: [],
			useFactory: () => ({
				name: "Global",
				providers: { answer: 42 },
				exports: ["answer"],
			}),
		});
		const context = await create(
			{
				name: "App",
				imports: [
					{
						name: "Consumer",
						providers: { consumer: Consumer },
						exports: ["consumer"],
					},
				],
			},
			{ globalModules: [global] },
		);
		try {
			expect(context.scope.resolve<Consumer>("consumer").answer).toBe(42);
			expect(context.scope.resolve("answer")).toBe(42);
		} finally {
			await context.close();
		}
	});

	it("rejects configured roots before running their factories", async () => {
		const factory = vi.fn(() => ({ name: "Root" }));
		const configured = configureModule({
			imports: [],
			inject: [],
			useFactory: factory,
		});
		await expect(create(configured)).rejects.toThrow(
			ERRORS.ConfiguredModuleAsRootError,
		);
		expect(factory).not.toHaveBeenCalled();
	});

	it("validates final module names and exports during create", async () => {
		const make = () =>
			configureModule({
				imports: [],
				inject: [],
				useFactory: () => ({ name: "SameName" }),
			});

		await expect(
			create({ name: "App", imports: [make(), make()] }),
		).rejects.toThrow("SameName");

		const configured = configureModule({
			imports: [],
			inject: [],
			useFactory: () => ({
				name: "Configured",
				providers: { answer: 42 },
				exports: ["answer"],
			}),
		});

		await expect(
			create({
				name: "App",
				imports: [configured],
				providers: { answer: 1 },
			}),
		).rejects.toThrow("answer");

		await expect(
			create({ name: "App" }, { globalModules: [make(), make()] }),
		).rejects.toThrow("SameName");
	});

	it.each([
		{
			name: "missing injection",
			descriptor: configureModule({
				imports: [],
				// @ts-expect-error No imports export this key.
				inject: ["missing"],
				useFactory: () => ({ name: "Configured" }),
			}),
			error: ERRORS.ModuleConfigurationDependencyNotFoundError,
		},
		{
			name: "invalid result",
			descriptor: configureModule({
				imports: [],
				inject: [],
				// @ts-expect-error Configuration factories must return a module.
				useFactory: () => null,
			}),
			error: ERRORS.InvalidModuleConfigurationFactoryResultError,
		},
	])("rejects $name", async ({ descriptor, error }) => {
		await expect(
			create({ name: "App", imports: [descriptor] }),
		).rejects.toThrow(error);
		await expect(
			create({ name: "App", imports: [descriptor] }),
		).rejects.toThrow(
			expect.objectContaining({
				message: expect.stringContaining(descriptor.name),
			}),
		);
	});

	it("configures during create, shares dependencies, and leaves lifecycle hooks to init", async () => {
		const calls: string[] = [];
		const { configModule, messaging, factory } = configurationFixture(calls);

		const context = await create({
			name: "App",
			imports: [configModule, messaging],
		});

		expect(context.scope.resolve("host")).toBe("broker:5672");
		expect(calls).toEqual(["config.constructor", "factory"]);
		expect(factory.mock.calls[0]?.[0]).toBe(
			context.importedScopes.get("Config")?.scope.resolve("config"),
		);
		await Promise.all([context.init(), context.init()]);
		expect(calls).toEqual([
			"config.constructor",
			"factory",
			"config.onInit",
			"config.afterInit",
		]);
		expect(factory).toHaveBeenCalledOnce();
		await context.close();
	});

	it.each([false, true])(
		"retains configuration-only imports through shutdown, global=%s",
		async (global) => {
			const calls: string[] = [];
			const createResource = vi.fn(() => ({}));

			const onInit = vi.fn((_resource: object) => {
				calls.push("onInit");
			});
			const afterInit = vi.fn((_resource: object) => {
				calls.push("afterInit");
			});
			const beforeShutdown = vi.fn((_resource: object) => {
				calls.push("beforeShutdown");
			});
			const onShutdown = vi.fn((_resource: object) => {
				calls.push("onShutdown");
			});
			const dispose = vi.fn((_resource: object) => {
				calls.push("dispose");
			});

			class InfrastructureLifecycle {
				constructor(private readonly resource: object) {}
				onInit() {
					onInit(this.resource);
				}
				afterInit() {
					afterInit(this.resource);
				}
				beforeShutdown() {
					beforeShutdown(this.resource);
				}
				onShutdown() {
					onShutdown(this.resource);
				}
			}

			type InfrastructureDef = ModuleDef<{
				providers: {
					resource: object;
					infrastructureLifecycle: InfrastructureLifecycle;
				};
				exportKeys: ["resource"];
			}>;

			const infrastructure = createModule<InfrastructureDef>({
				name: "Infrastructure",
				providers: {
					resource: {
						useFactory: createResource,
						lifetime: Lifetime.SINGLETON,
						dispose,
					},
					infrastructureLifecycle: {
						useClass: InfrastructureLifecycle,
						lifetime: Lifetime.SINGLETON,
						eager: true,
					},
				},
				exports: ["resource"],
			});

			const factory = vi.fn((_resource: object) => {
				calls.push("configure");
				return { name: "Configured" };
			});
			const configured = configureModule({
				imports: [infrastructure],
				inject: ["resource"],
				useFactory: factory,
			});
			const context = await create(
				{ name: "App", imports: global ? [] : [configured] },
				{ globalModules: global ? [configured] : [] },
			);

			try {
				expect(factory).toHaveBeenCalledOnce();
				expect(calls).toEqual(["configure"]);

				await context.init();
				expect(calls).toEqual(["configure", "onInit", "afterInit"]);
				await context.close();
				expect(calls).toEqual([
					"configure",
					"onInit",
					"afterInit",
					"beforeShutdown",
					"onShutdown",
					"dispose",
				]);

				const resource = factory.mock.calls[0]?.[0];

				for (const hook of [
					onInit,
					afterInit,
					beforeShutdown,
					onShutdown,
					dispose,
				]) {
					expect(hook).toHaveBeenCalledExactlyOnceWith(resource);
				}
			} finally {
				await context.close();
			}
		},
	);

	it("shares a descriptor across importers but not contexts", async () => {
		const factory = vi.fn(() => ({ name: "Configured" }));
		const configured = configureModule({
			imports: [],
			inject: [],
			useFactory: factory,
		});
		const root = {
			name: "App",
			imports: [
				{ name: "One", imports: [configured] },
				{ name: "Two", imports: [configured] },
			],
		};
		const first = await create(root);
		expect(factory).toHaveBeenCalledOnce();
		const second = await create(root);
		expect(factory).toHaveBeenCalledTimes(2);
		await first.close();
		await second.close();
	});

	it("registers returned module eager providers for normal lifecycle initialization", async () => {
		const onInit = vi.fn();
		const context = await create({
			name: "App",
			imports: [
				configureModule({
					imports: [],
					inject: [],
					useFactory: () => ({
						name: "Configured",
						providers: {
							service: { eager: true, useFactory: () => ({ onInit }) },
						},
					}),
				}),
			],
		});

		expect(onInit).not.toHaveBeenCalled();
		await context.init();
		expect(onInit).toHaveBeenCalledOnce();
		await context.close();
	});

	it("applies overrides to configuration dependencies and returned modules", async () => {
		const calls: string[] = [];
		const { configModule } = configurationFixture(calls);
		const replacement = {
			host: "overridden",
			onInit: vi.fn(async () => {}),
			afterInit: vi.fn(),
		};
		type TargetDef = ModuleDef<{
			providers: { endpoint: string };
			exportKeys: ["endpoint"];
		}>;
		const target = createModule<TargetDef>({
			name: "Target",
			providers: { endpoint: "default" },
			exports: ["endpoint"],
		});
		const factory = vi.fn(() => target);
		const context = await create(
			{
				name: "App",
				imports: [
					configureModule({
						imports: [configModule],
						inject: ["config"],
						useFactory: factory,
					}),
				],
			},
			{
				moduleOverrides: [
					overrideModule(configModule, {
						providers: {
							config: { eager: true, useFactory: () => replacement },
						},
					}),
					overrideModule(target, { providers: { endpoint: "override" } }),
				],
			},
		);
		expect(calls).toEqual([]);
		expect(factory.mock.calls[0]).toEqual([replacement]);
		expect(context.scope.resolve("endpoint")).toBe("override");
		await context.init();
		expect(replacement.onInit).toHaveBeenCalledOnce();
		expect(calls).toEqual([]);
		await context.close();
	});

	it("supports nested imports and chained factory results", async () => {
		type DependencyDef = ModuleDef<{
			providers: { connection: Connection; resource: Connection };
			exportKeys: ["resource"];
		}>;
		const inner = configureModule({
			imports: [],
			inject: [],
			useFactory: () =>
				createModule<DependencyDef>({
					name: "Inner",
					providers: {
						connection: new Connection("broker:5672"),
						resource: { inject: ["connection"], useFactory: createResource },
					},
					exports: ["resource"],
				}),
		});
		const outer = configureModule({
			imports: [inner],
			inject: ["resource"],
			useFactory: ({ host }) =>
				configureModule({
					imports: [],
					inject: [],
					useFactory: () => ({
						name: "Outer",
						providers: { endpoint: host },
						exports: ["endpoint"],
					}),
				}),
		});
		const context = await create({ name: "App", imports: [outer] });
		try {
			expect(context.name).toBe("App");
			expect(context.scope.resolve("endpoint")).toBe("broker:5672");
		} finally {
			await context.close();
		}
	});

	it("rejects chained configuration cycles", async () => {
		const first: AnyModule = configureModule({
			imports: [],
			inject: [],
			useFactory: () => second,
		});
		const second: AnyModule = configureModule({
			imports: [],
			inject: [],
			useFactory: () => first,
		});
		await expect(create({ name: "App", imports: [first] })).rejects.toThrow(
			ERRORS.CircularModuleConfigurationDependencyError,
		);
	});
});

describe("synchronous configureModule with DIContext", () => {
	it("rejects async local providers before running the module factory", () => {
		const factory = vi.fn(() => ({ name: "Configured" }));
		const configured = configureModule({
			providers: { resource: { useFactory: async () => ({ host: "broker" }) } },
			inject: ["resource"],
			useFactory: factory,
		});
		expect(() =>
			DIContext.create({ name: "App", imports: [configured] }),
		).toThrow(ERRORS.AsyncFactoryRequiresAsyncCreateError);
		expect(factory).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		"rejects async factories synchronously, rejecting promise: %s",
		(rejecting) => {
			const configured = configureModule({
				imports: [],
				inject: [],
				useFactory: async () => {
					if (rejecting) throw new Error("Factory failed");
					return { name: "Configured" };
				},
			});
			expect(() =>
				DIContext.create({ name: "App", imports: [configured] }),
			).toThrow(ERRORS.AsyncModuleConfigurationFactoryError);
		},
	);

	it("propagates constructor validation and factory failures during create", () => {
		const error = new Error("Invalid environment");
		const factory = vi.fn(() => ({ name: "Configured" }));
		class InvalidConfig {
			constructor() {
				throw error;
			}
		}
		type ConfigDef = ModuleDef<{
			providers: { config: InvalidConfig };
			exportKeys: ["config"];
		}>;
		const config = createModule<ConfigDef>({
			name: "Config",
			providers: { config: InvalidConfig },
			exports: ["config"],
		});

		expect(() =>
			DIContext.create({
				name: "App",
				imports: [
					configureModule({
						imports: [config],
						inject: ["config"],
						useFactory: factory,
					}),
				],
			}),
		).toThrow(error);
		expect(factory).not.toHaveBeenCalled();

		expect(() =>
			DIContext.create({
				name: "App",
				imports: [
					configureModule({
						imports: [],
						inject: [],
						useFactory: () => {
							throw error;
						},
					}),
				],
			}),
		).toThrow(error);
	});
});

describe("configureModule with AsyncDIContext", () => {
	it("awaits local async providers and module factories without imports", async () => {
		const resource = { host: "broker:5672" };
		const factory = vi.fn(async ({ host }: typeof resource) => ({
			name: "Configured",
			providers: { endpoint: host },
			exports: ["endpoint"],
		}));
		const configured = configureModule({
			providers: { resource: { useFactory: async () => resource } },
			inject: ["resource"],
			useFactory: factory,
		});
		const context = await AsyncDIContext.create({
			name: "App",
			imports: [configured],
		});
		try {
			expect(context.scope.resolve("endpoint")).toBe(resource.host);
			expect(factory).toHaveBeenCalledExactlyOnceWith(resource);
		} finally {
			await context.close();
		}
	});

	it("awaits promise-returning factories and chained global configurations", async () => {
		const { configured, resource, factory } = asyncFixture();
		const outer = configureModule({
			imports: [],
			inject: [],
			useFactory: () => Promise.resolve(configured),
		});
		const context = await AsyncDIContext.create(
			{ name: "App" },
			{ globalModules: [outer] },
		);
		try {
			expect(context.scope.resolve("endpoint")).toBe(resource.host);
			expect(factory).toHaveBeenCalledExactlyOnceWith(resource);
		} finally {
			await context.close();
		}
	});

	it("propagates async configuration factory failures", async () => {
		const error = new Error("Factory failed");
		const configured = configureModule({
			imports: [],
			inject: [],
			useFactory: async () => {
				throw error;
			},
		});
		await expect(
			AsyncDIContext.create({ name: "App", imports: [configured] }),
		).rejects.toThrow(error);
	});

	it("validates asynchronously returned modules", async () => {
		const configured = configureModule({
			imports: [],
			inject: [],
			// @ts-expect-error Configuration factories must return a module.
			useFactory: async () => null,
		});
		await expect(
			AsyncDIContext.create({ name: "App", imports: [configured] }),
		).rejects.toThrow(ERRORS.InvalidModuleConfigurationFactoryResultError);
	});

	it("rejects async configuration factory cycles", async () => {
		const configured: AnyModule = configureModule({
			imports: [],
			inject: [],
			useFactory: async () => configured,
		});
		await expect(
			AsyncDIContext.create({ name: "App", imports: [configured] }),
		).rejects.toThrow(ERRORS.CircularModuleConfigurationDependencyError);
	});

	it("awaits configuration dependencies but leaves lifecycle hooks to init", async () => {
		const { resource, configured, factory } = asyncFixture();
		const context = await AsyncDIContext.create(
			Promise.resolve({ name: "App", imports: [Promise.resolve(configured)] }),
		);
		try {
			expect(factory).toHaveBeenCalledExactlyOnceWith(resource);
			expect(context.scope.resolve("endpoint")).toBe(resource.host);
			expect(resource.onInit).not.toHaveBeenCalled();
			await context.init();
			expect(resource.onInit).toHaveBeenCalledOnce();
		} finally {
			await context.close();
		}
	});

	it("shares concurrent configuration within a context, not between contexts", async () => {
		const { configured, factory, providerFactory } = asyncFixture();
		const root = {
			name: "App",
			imports: [
				{ name: "One", imports: [configured] },
				{ name: "Two", imports: [configured] },
			],
		};
		const contexts = await Promise.all([
			AsyncDIContext.create(root),
			AsyncDIContext.create(root),
		]);
		try {
			expect(factory).toHaveBeenCalledTimes(2);
			expect(providerFactory).toHaveBeenCalledTimes(2);
		} finally {
			await Promise.all(contexts.map((context) => context.close()));
		}
	});

	it("awaits overridden configuration dependencies and overrides factory results", async () => {
		const { dependency, configured, factory } = asyncFixture();
		const replacement = { host: "override", onInit: vi.fn() };
		const target = await factory(replacement);
		factory.mockClear();
		factory.mockResolvedValue(target);

		const context = await AsyncDIContext.create(
			{ name: "App", imports: [configured] },
			{
				moduleOverrides: [
					overrideModule(dependency, {
						providers: { resource: { useFactory: async () => replacement } },
					}),
					overrideModule(target, {
						providers: { endpoint: "overridden result" },
					}),
				],
			},
		);
		try {
			expect(factory).toHaveBeenCalledExactlyOnceWith(replacement);
			expect(context.scope.resolve("endpoint")).toBe("overridden result");
		} finally {
			await context.close();
		}
	});

	it("rejects promised configured roots before running factories", async () => {
		const { configured, factory, providerFactory } = asyncFixture();
		await expect(
			AsyncDIContext.create(Promise.resolve(configured)),
		).rejects.toThrow(ERRORS.ConfiguredModuleAsRootError);
		expect(factory).not.toHaveBeenCalled();
		expect(providerFactory).not.toHaveBeenCalled();
	});

	it("rejects configuration cycles across concurrent imports", async () => {
		const dependency: AnyModule = {
			name: "Dependency",
			imports: [forwardRef(() => configured)],
		};
		const configured = configureModule({
			imports: [dependency],
			inject: [],
			useFactory: () => ({ name: "Configured" }),
		});
		await expect(
			AsyncDIContext.create({ name: "App", imports: [dependency, configured] }),
		).rejects.toThrow(ERRORS.CircularModuleConfigurationDependencyError);
	});

	it("propagates async dependency failures without running configuration", async () => {
		const error = new Error("Dependency failed");
		const factory = vi.fn(() => ({ name: "Configured" }));
		const configured = configureModule({
			imports: [
				{
					name: "Dependency",
					providers: {
						resource: {
							useFactory: async () => {
								throw error;
							},
						},
					},
				},
			],
			inject: [],
			useFactory: factory,
		});
		await expect(
			AsyncDIContext.create({ name: "App", imports: [configured] }),
		).rejects.toThrow(error);
		expect(factory).not.toHaveBeenCalled();
	});

	it("rejects cross-branch configuration waits", async () => {
		const one: AnyModule = { name: "One" };
		const two: AnyModule = { name: "Two" };
		const first = configureModule({
			imports: [one],
			inject: [],
			useFactory: () => ({ name: "First" }),
		});
		const second = configureModule({
			imports: [two],
			inject: [],
			useFactory: () => ({ name: "Second" }),
		});
		one.imports = [forwardRef(() => second)];
		two.imports = [forwardRef(() => first)];
		await expect(
			AsyncDIContext.create({ name: "App", imports: [first, second] }),
		).rejects.toThrow(ERRORS.CircularModuleConfigurationDependencyError);
	});
});
