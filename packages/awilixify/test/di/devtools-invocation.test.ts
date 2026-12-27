import { createContainer } from "awilix";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createModule, type ModuleDef } from "../../index.js";
import { createDecoratorStateUpdater } from "../../lib/decorators/decorator-state.js";
import {
	AWILIXIFY_DEVTOOLS_PROCESSOR,
	type DevtoolsProcessor,
} from "../../lib/devtools/index.js";
import { DIContext } from "../../lib/di/contexts/di-context.js";
import { AsyncDIContext } from "../../lib/di/contexts/di-context-async.js";
import { DuplicateDevtoolsModuleError } from "../../lib/di/errors.js";
import { configureModule } from "../../lib/di/modules/configure-module.js";
import { InitializerProcessor } from "../../lib/di/processors/initializer-processor.js";
import { InterceptorProcessor } from "../../lib/di/processors/interceptor-processor.js";
import { InquirerResolverFactory } from "../../lib/di/providers/inquirer-resolver-factory.js";
import { Initializer } from "../../lib/di/providers/provider.types.js";
import { ProviderResolver } from "../../lib/di/providers/provider-resolver.js";
import type { MiddlewareContract } from "../../lib/mediator/middleware.types.js";

describe("Devtools invocation", () => {
	it("attaches devtools and invokes graph/provider/handler hooks when present", async () => {
		const devtools = createMockDevtoolsProcessor();

		class Query {
			static readonly key = "get-data";

			async executor(payload: { value: number }) {
				return payload.value + 1;
			}
		}

		class Service {
			getValue() {
				return 42;
			}
		}

		class AuthPreHandler {
			declare readonly contract: MiddlewareContract<
				string,
				Awaited<ReturnType<AuthPreHandler["execute"]>>
			>;
			async execute() {
				return { auth: true };
			}
		}

		const DevtoolsModule = {
			name: "DevtoolsModule",
			providers: {
				[AWILIXIFY_DEVTOOLS_PROCESSOR]: devtools,
			},
		};
		const AppModule = {
			name: "AppModule",
			providers: {
				service: Service,
			},
			queryPreHandlers: {
				auth: AuthPreHandler,
			},
			queryHandlers: [Query],
		};

		const app = DIContext.create(AppModule, {
			globalModules: [DevtoolsModule],
		});

		expect(devtools.initialize).toHaveBeenCalledWith({
			rootModule: AppModule,
			globalModules: [],
		});
		expect(devtools.graphCollector.registerModule).toHaveBeenCalledWith(
			expect.objectContaining({
				module: AppModule,
				importedModules: [],
			}),
		);
		expect(devtools.tracer.wrapResolver).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "provider",
				className: "Service",
				registrationKey: "service",
				moduleId: "graph-1",
			}),
		);
		expect(devtools.tracer.wrapResolver).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "handler",
				className: "Query",
				registrationKey: "Query",
			}),
		);

		await expect(
			app.scope.resolve<any>("queryMediator").execute("get-data", { value: 1 }),
		).resolves.toBe(2);
		expect(devtools.tracer.recordSpan).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "prehandler",
				className: "AuthPreHandler",
				registrationKey: "AuthPreHandler",
				methodName: "execute",
			}),
		);
	});

	it.each([
		{ mode: "sync", Context: DIContext },
		{ mode: "async", Context: AsyncDIContext },
	])(
		"passes resolved globals to devtools without rerunning initialization, $mode",
		async ({ Context }) => {
			const devtools = createMockDevtoolsProcessor();
			class Settings {}
			const ordinary = {
				name: "Settings",
				providers: { settings: Settings },
				exports: ["settings"],
			};
			const resolved = {
				name: "Configured",
				providers: { answer: 42 },
				exports: ["answer"],
			};
			const configured = configureModule({
				imports: [],
				inject: [],
				useFactory: () => resolved,
			});
			const root = { name: "App" };
			const app = await Context.create(root, {
				globalModules: [
					configured,
					ordinary,
					{
						name: "Devtools",
						providers: { [AWILIXIFY_DEVTOOLS_PROCESSOR]: devtools },
					},
				],
			});

			try {
				expect(devtools.initialize).toHaveBeenCalledOnce();
				expect(devtools.initialize).toHaveBeenCalledWith({
					rootModule: root,
					globalModules: [ordinary],
				});
				expect(devtools.graphCollector.addGlobalModules).toHaveBeenCalledWith([
					resolved,
				]);
			} finally {
				await app.close();
			}
		},
	);

	it.each([
		{ mode: "sync", Context: DIContext },
		{ mode: "async", Context: AsyncDIContext },
	])(
		"attaches configured devtools and records modules registered before it, $mode",
		async ({ Context }) => {
			const devtools = createMockDevtoolsProcessor();
			const loadSettings = vi.fn(() => ({ port: 3221 }));
			const settings = createModule<
				ModuleDef<{
					providers: { settings: ReturnType<typeof loadSettings> };
					exportKeys: ["settings"];
				}>
			>({
				name: "Settings",
				providers: { settings: { useFactory: loadSettings } },
				exports: ["settings"],
			});

			const { token } = createDecoratorStateUpdater("http", {
				method: () => ({}),
			});
			class HttpInitializer extends Initializer<typeof token> {
				readonly token = token;
				initialize() {}
			}

			class EarlyController {}
			const http = {
				name: "Http",
				controllers: [EarlyController],
				initializers: { http: HttpInitializer },
				initializerExports: ["http"],
			};
			const buildDevtools = vi.fn((options: { port: number }) => ({
				name: "Devtools",
				providers: { [AWILIXIFY_DEVTOOLS_PROCESSOR]: devtools, options },
				exports: ["options"],
				initializers: { http: HttpInitializer },
			}));
			const configured = configureModule({
				imports: [settings],
				inject: ["settings"],
				useFactory: (options) => {
					const module = buildDevtools(options);

					return Context === AsyncDIContext ? Promise.resolve(module) : module;
				},
			});
			class AppService {}
			const root = {
				name: "App",
				imports: [settings],
				providers: { appService: AppService },
			};
			const app = await Context.create(root, {
				globalModules: [http, configured],
			});

			onTestFinished(() => app.close());

			expect(devtools.initialize).toHaveBeenCalledExactlyOnceWith({
				rootModule: root,
				globalModules: [http],
			});
			expect(buildDevtools).toHaveBeenCalledExactlyOnceWith(
				app.scope.resolve("settings"),
			);
			expect(loadSettings).toHaveBeenCalledOnce();
			expect(app.scope.hasRegistration("options")).toBe(false);

			const { registerModule, collectModuleRoutes } = devtools.graphCollector;

			expect(registerModule).toHaveBeenCalledWith(
				expect.objectContaining({ module: settings }),
			);
			expect(collectModuleRoutes).toHaveBeenCalledWith(
				expect.objectContaining({ module: http }),
			);
			expect(devtools.tracer.wrapResolver).toHaveBeenCalledWith(
				expect.objectContaining({
					registrationKey: "appService",
					moduleId: "graph-1",
				}),
			);
		},
	);

	it.each([DIContext, AsyncDIContext])(
		"rejects a configured devtools module alongside a direct one, %p",
		async (Context) => {
			const direct = {
				name: "DirectDevtools",
				providers: {
					[AWILIXIFY_DEVTOOLS_PROCESSOR]: createMockDevtoolsProcessor(),
				},
			};
			const configured = configureModule({
				inject: [],
				useFactory: () => ({ ...direct, name: "ConfiguredDevtools" }),
			});
			await expect(async () =>
				Context.create(
					{ name: "App" },
					{
						globalModules: [direct, configured],
					},
				),
			).rejects.toThrow(DuplicateDevtoolsModuleError);
		},
	);

	it("invokes provider resolver devtools wrapping for provider shapes", () => {
		const devtools = createMockDevtoolsProcessor();
		const scope = createContainer();
		scope.register({
			dep: { resolve: () => 2 },
		});

		class ClassProvider {}
		class UseClassProvider {}
		const module = { name: "ProviderModule" } as any;
		const resolver = new ProviderResolver(
			undefined,
			{},
			undefined,
			new InquirerResolverFactory(),
			{ current: devtools },
		);

		resolver.resolveProvider({
			key: "classProvider",
			moduleId: "module-id",
			module,
			provider: ClassProvider,
			resolutionScope: scope,
		});
		resolver.resolveProvider({
			key: "factoryProvider",
			moduleId: "module-id",
			module,
			provider: {
				inject: ["dep"],
				useFactory: (dep: number) => dep,
			},
			resolutionScope: scope,
		});
		resolver.resolveProvider({
			key: "useClassProvider",
			moduleId: "module-id",
			module,
			provider: {
				useClass: UseClassProvider,
			},
			resolutionScope: scope,
		});

		expect(devtools.tracer.wrapResolver).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "provider",
				className: "ClassProvider",
				registrationKey: "classProvider",
				moduleId: "module-id",
			}),
		);
		expect(devtools.tracer.wrapResolver).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "provider",
				className: "factoryProvider",
				registrationKey: "factoryProvider",
				isFactory: true,
			}),
		);
		expect(devtools.tracer.wrapResolver).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "provider",
				className: "UseClassProvider",
				registrationKey: "useClassProvider",
				moduleId: "module-id",
			}),
		);
	});

	it("invokes interceptor devtools spans when interceptor chain runs", () => {
		const devtools = createMockDevtoolsProcessor();
		const processor = new InterceptorProcessor(
			{},
			new InquirerResolverFactory(),
			{
				current: devtools,
			},
		) as any;
		const token = { stateSymbol: Symbol("interceptor") };
		const metadataByToken = new Map([
			[
				token.stateSymbol,
				{
					state: {
						root: null,
						methods: new Map([["run", { enabled: true }]]),
						decoratorNames: new Map(),
					},
					method: {},
				},
			],
		]);
		const interceptor = {
			token,
			intercept: vi.fn(({ proceed }) => proceed()),
		};

		const result = processor.callWithInterceptorChain({
			target: {},
			methodName: "run",
			moduleName: "InterceptorModule",
			args: [1],
			metadataByToken,
			interceptors: [interceptor],
			proceed: () => "ok",
		});

		expect(result).toBe("ok");
		expect(devtools.tracer.recordSpan).toHaveBeenCalledWith(
			expect.objectContaining({
				kind: "interceptor",
				moduleName: "InterceptorModule",
				methodName: "intercept",
				args: [
					expect.objectContaining({
						moduleName: "InterceptorModule",
						methodName: "run",
						metadata: {},
						decoratorName: "interceptor",
					}),
				],
				getProceedDurationMs: expect.any(Function),
			}),
		);
		expect(devtools.tracer.runInCurrentSpan).toHaveBeenCalledTimes(1);
	});

	it("invokes initializer devtools route collection", async () => {
		const devtools = createMockDevtoolsProcessor();
		const { token, update } = createDecoratorStateUpdater("test", {
			method: () => ({ enabled: true }),
		});
		const metadataSymbol = getMetadataSymbol();

		class TestController {
			registerRoutes() {}
			[metadataSymbol] = undefined;

			handle() {
				return "handled";
			}
		}
		(TestController as any)[metadataSymbol] = {};
		update(
			{
				kind: "method",
				name: "handle",
				metadata: (TestController as any)[metadataSymbol],
			} as ClassMethodDecoratorContext,
			{
				method: (state) => state,
			},
		);

		class TestInitializer extends Initializer<typeof token> {
			readonly token = token;

			async initialize(context: any) {
				await context.invoke({ request: true }, { statusCode: 201 });
				await context.invoke({ request: false });
			}
		}

		const scope = createContainer();
		const module = {
			name: "InitializerModule",
			initializers: {
				test: TestInitializer,
			},
		} as any;
		const processor = new InitializerProcessor(new InquirerResolverFactory(), {
			current: devtools,
		});
		const task = processor.collectInitializers(
			module,
			scope,
			[],
			[
				{
					controllerClass: TestController,
					resolve: () => new TestController(),
				},
			],
		);

		expect(devtools.graphCollector.collectModuleRoutes).toHaveBeenCalledWith(
			expect.objectContaining({
				module,
			}),
		);
		await task?.();
	});
});

function createMockDevtoolsProcessor(): DevtoolsProcessor {
	const tracer = {
		recordSpan: vi.fn((input) => input.callback()),
		runInCurrentSpan: vi.fn((callback) => callback()),
		runInControllerTrace: vi.fn((input) => input.callback()),
		wrapResolver: vi.fn((input) => input.resolver),
	};

	return {
		graphCollector: {
			addGlobalModules: vi.fn(),
			registerModule: vi.fn(() => "graph-1"),
			collectModuleRoutes: vi.fn(),
		},
		tracer,
		initialize: vi.fn(),
	};
}

function getMetadataSymbol(): symbol {
	return Symbol.metadata ?? Symbol.for("Symbol.metadata");
}
