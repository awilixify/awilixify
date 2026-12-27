import { describe, expect, it } from "tstyche";
import {
	configureModule,
	createFactoryProvider,
	createModule,
	type ModuleDef,
} from "../../index.js";

class ConfigService {
	getHost(): string {
		return "broker";
	}
}

class PrivateService {
	declare private readonly secret: never;
}

declare module "../../lib/di/modules/module-def.types.js" {
	interface GlobalDependencies {
		globalConfig: ConfigService;
	}
}

type ConfigDef = ModuleDef<{
	providers: {
		config: ConfigService;
		privateService: PrivateService;
		count: number;
	};
	exportKeys: ["config", "count"];
}>;

const configModule = createModule<ConfigDef>({
	name: "Config",
	providers: {
		config: ConfigService,
		privateService: PrivateService,
		count: 42,
	},
	exports: ["config", "count"],
});

describe("configureModule types", () => {
	it("keeps static configured modules non-callable", () => {
		const configured = configureModule({
			inject: [],
			useFactory: () => ({ name: "Static" }),
		});
		expect<
			Extract<typeof configured, (...args: any[]) => unknown>
		>().type.toBe<never>();
	});

	it("preserves generic module definitions and restricted dependencies through imports", () => {
		const settings = { auth: "secret", port: 3000 };
		type Settings = typeof settings;
		type ScopedSettings<Key extends keyof Settings> = {
			get<K extends Key>(key: K): Settings[K];
		};

		const configured = configureModule({
			inject: [],
			useFactory: async () => {
				const factory = <const Key extends keyof Settings>(_scope: {
					keys: readonly Key[];
				}) => {
					type Def = ModuleDef<{
						providers: { config: ScopedSettings<Key> };
						exportKeys: ["config"];
					}>;

					return createModule<Def>({
						name: "Scoped",
						providers: { config: { get: (key) => settings[key] } },
						exports: ["config"],
					});
				};

				return factory;
			},
		});

		const scoped = configured({ keys: ["auth"] });
		type Consumer = ModuleDef<{ imports: [typeof scoped] }>;

		expect<Consumer["deps"]["config"]>().type.toBe<ScopedSettings<"auth">>();
		expect<Consumer["deps"]["config"]["get"]>().type.not.toBeCallableWith(
			"port",
		);
		expect(configured).type.not.toBeCallableWith({ keys: ["missing"] });

		configureModule({
			imports: [scoped],
			inject: ["config"],
			useFactory: (config) => {
				expect(config.get("auth")).type.toBe<string>();
				expect(config.get).type.not.toBeCallableWith("port");

				return { name: "Consumer" };
			},
		});
	});

	it("infers local class, useClass, and value providers without imports", () => {
		configureModule({
			providers: {
				config: ConfigService,
				other: { useClass: ConfigService },
				count: 42,
			},
			inject: ["config", "other", "count"],
			useFactory: (config, other, count) => {
				expect(config).type.toBe<ConfigService>();
				expect(other).type.toBe<ConfigService>();
				expect(count).type.toBe<42>();

				return { name: "Configured" };
			},
		});
	});

	it("infers factory dependencies from both local and global interfaces", () => {
		interface LocalDeps {
			count: number;
		}

		const provider = createFactoryProvider<{ deps: LocalDeps }>();
		provider({
			inject: ["count", "globalConfig"],
			useFactory: (count, config) => {
				expect(count).type.toBe<number>();
				expect(config).type.toBe<ConfigService>();
				return { count, host: config.getHost() };
			},
		});
		expect(provider).type.not.toBeCallableWith({
			inject: ["missing"],
			useFactory: () => ({}),
		});
	});

	it("infers local factories from imported exports and other local providers", () => {
		const settingsProvider =
			createFactoryProvider<
				ModuleDef<{
					imports: [typeof configModule];
					providers: { local: ConfigService };
				}>
			>();

		configureModule({
			imports: [configModule],
			providers: {
				local: ConfigService,
				settings: settingsProvider({
					inject: ["config", "local"],
					useFactory: (config, local) => {
						expect(config).type.toBe<ConfigService>();
						expect(local).type.toBe<ConfigService>();

						return { host: config.getHost() + local.getHost() };
					},
				}),
			},
			inject: ["settings", "count"],
			useFactory: (settings, count) => {
				expect(settings).type.toBe<{ host: string }>();
				expect(count).type.toBe<number>();

				return { name: "Configured" };
			},
		});
	});

	it("infers inline provider dependencies and awaited results", () => {
		configureModule({
			imports: [configModule],
			providers: {
				local: ConfigService,
				defaults: { useFactory: async () => ({ host: "broker" }) },
				settings: {
					inject: ["config", "local", "count", "defaults", "globalConfig"],
					useFactory: async (config, local, count, defaults, globalConfig) => {
						expect(config).type.toBe<ConfigService>();
						expect(local).type.toBe<ConfigService>();
						expect(count).type.toBe<number>();
						expect(defaults).type.toBe<{ host: string }>();
						expect(globalConfig).type.toBe<ConfigService>();

						return {
							host:
								config.getHost() +
								local.getHost() +
								defaults.host +
								globalConfig.getHost(),
							count,
						};
					},
					lifetime: "SINGLETON",
				},
			},
			inject: ["settings", "globalConfig"],
			useFactory: (settings, globalConfig) => {
				expect(settings).type.toBe<{ host: string; count: number }>();
				expect(globalConfig).type.toBe<ConfigService>();

				return { name: "Configured" };
			},
		});
	});

	it("supports injected factory chains with an explicitly typed producer", () => {
		configureModule({
			imports: [configModule],
			providers: {
				settings: {
					inject: ["config"],
					useFactory: (config: ConfigService) => {
						expect(config).type.toBe<ConfigService>();
						return { host: config.getHost() };
					},
				},
				server: {
					inject: ["settings"],
					useFactory: (settings) => {
						expect(settings).type.toBe<{ host: string }>();
						return { address: settings.host };
					},
				},
			},
			inject: ["server"],
			useFactory: (server) => {
				expect(server).type.toBe<{ address: string }>();
				return { name: "Configured" };
			},
		});
	});

	it("unwraps async local factory results", () => {
		const settingsProvider =
			createFactoryProvider<
				ModuleDef<{
					imports: [typeof configModule];
				}>
			>();

		configureModule({
			imports: [configModule],
			providers: {
				settings: settingsProvider({
					inject: ["config"],
					useFactory: async (config) => {
						expect(config).type.toBe<ConfigService>();

						return { host: config.getHost() };
					},
				}),
			},
			inject: ["settings"],
			useFactory: (settings) => {
				expect(settings).type.toBe<{ host: string }>();

				return { name: "Configured" };
			},
		});
	});

	it("rejects unknown local injection keys and invalid local factory dependencies", () => {
		expect(configureModule).type.not.toBeCallableWith({
			inject: ["missing"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			providers: { config: ConfigService },
			inject: ["missing"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			imports: [configModule],
			providers: {
				settings: { inject: ["privateService"], useFactory: () => ({}) },
			},
			inject: ["settings"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			providers: {
				count: 42,
				settings: {
					inject: ["count"],
					useFactory: (count: string) => ({ count }),
				},
			},
			inject: ["settings"],
			useFactory: () => ({ name: "Configured" }),
		});
	});

	it("rejects incompatible imported and global dependency annotations", () => {
		expect(configureModule).type.not.toBeCallableWith({
			inject: ["globalConfig"],
			useFactory: (_globalConfig: number) => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			providers: {
				settings: {
					inject: ["globalConfig"],
					useFactory: (globalConfig: number) => ({ globalConfig }),
				},
			},
			inject: ["settings"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			imports: [configModule],
			providers: {
				settings: {
					inject: ["config"],
					useFactory: (config: number) => ({ config }),
				},
			},
			inject: ["settings"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			imports: [configModule],
			inject: ["config"],
			useFactory: (_config: number) => ({ name: "Configured" }),
		});
	});

	it("keeps local providers out of the returned module's exports", () => {
		type ResultDef = ModuleDef<{
			providers: { host: string };
			exportKeys: ["host"];
		}>;
		const configured = configureModule({
			providers: { config: ConfigService },
			inject: ["config"],
			useFactory: (config) =>
				createModule<ResultDef>({
					name: "Configured",
					providers: { host: config.getHost() },
					exports: ["host"],
				}),
		});
		type Consumer = ModuleDef<{ imports: [typeof configured] }>;
		expect<Consumer["deps"]["host"]>().type.toBe<string>();
		expect<Extract<"config", keyof Consumer["deps"]>>().type.toBe<never>();
	});

	it("infers global-only arguments and mixed arguments in injection order", () => {
		configureModule({
			inject: ["globalConfig"],
			useFactory: (globalConfig) => {
				expect(globalConfig).type.toBe<ConfigService>();

				return { name: "Configured" };
			},
		});

		configureModule({
			imports: [configModule],
			inject: ["count", "config"],
			useFactory: (count, config) => {
				expect(count).type.toBe<number>();
				expect(config).type.toBe<ConfigService>();

				return { name: "Configured" };
			},
		});
	});

	it("rejects private and unknown injection keys", () => {
		expect(configureModule).type.toBeCallableWith({
			imports: [configModule],
			inject: ["config", "count"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			imports: [configModule],
			inject: ["privateService"],
			useFactory: () => ({ name: "Configured" }),
		});
		expect(configureModule).type.not.toBeCallableWith({
			imports: [configModule],
			inject: ["missing"],
			useFactory: () => ({ name: "Configured" }),
		});
	});

	it("preserves factory module exports for consumers and nested configuration", () => {
		type ResultDef = ModuleDef<{
			providers: { host: string };
			exportKeys: ["host"];
		}>;
		const configured = configureModule({
			imports: [configModule],
			inject: ["config"],
			useFactory: (config) =>
				createModule<ResultDef>({
					name: "Configured",
					providers: { host: config.getHost() },
					exports: ["host"],
				}),
		});

		type Consumer = ModuleDef<{ imports: [typeof configured] }>;
		expect<Consumer["deps"]["host"]>().type.toBe<string>();

		configureModule({
			imports: [configured],
			inject: ["host"],
			useFactory: (host) => {
				expect(host).type.toBe<string>();
				return { name: "Nested" };
			},
		});
	});

	it("preserves exports from a dynamic module returned by the factory", () => {
		class DatabaseService {
			constructor(public host: string) {}
		}
		type DatabaseDef = ModuleDef<{
			providers: { host: string; database: DatabaseService };
			exportKeys: ["database"];
		}>;
		function DatabaseModule(options: { host: string }) {
			return createModule<DatabaseDef>(
				{
					name: "Database",
					providers: { host: options.host, database: DatabaseService },
					exports: ["database"],
				},
				{ hashNameFrom: options },
			);
		}

		const configured = configureModule({
			imports: [configModule],
			inject: ["config"],
			useFactory: (config) => DatabaseModule({ host: config.getHost() }),
		});

		type Consumer = ModuleDef<{ imports: [typeof configured] }>;
		expect<Consumer["deps"]["database"]>().type.toBe<DatabaseService>();
		expect<Extract<"host", keyof Consumer["deps"]>>().type.toBe<never>();

		configureModule({
			imports: [configured],
			inject: ["database"],
			useFactory: (database) => {
				expect(database).type.toBe<DatabaseService>();
				return { name: "Consumer" };
			},
		});
	});

	it("preserves exports and injection types for async factories", () => {
		type ResultDef = ModuleDef<{
			providers: { host: string };
			exportKeys: ["host"];
		}>;
		const configured = configureModule({
			imports: [configModule],
			inject: ["config"],
			useFactory: async (config) => {
				expect(config).type.toBe<ConfigService>();

				return createModule<ResultDef>({
					name: "Async",
					providers: { host: config.getHost() },
					exports: ["host"],
				});
			},
		});

		type Consumer = ModuleDef<{ imports: [typeof configured] }>;
		expect<Consumer["deps"]["host"]>().type.toBe<string>();
		configureModule({
			imports: [configured],
			inject: ["host"],
			useFactory: (host) => {
				expect(host).type.toBe<string>();
				return { name: "Nested" };
			},
		});
	});

	it("rejects non-module factory results", () => {
		expect(configureModule).type.not.toBeCallableWith({
			imports: [],
			inject: [],
			useFactory: () => 42,
		});
		expect(configureModule).type.not.toBeCallableWith({
			imports: [],
			inject: [],
			useFactory: async () => 42,
		});
	});
});
