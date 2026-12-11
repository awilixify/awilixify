import * as Awilix from "awilix";
import {
	AWILIXIFY_DEVTOOLS_PROCESSOR,
	type DevtoolsProcessorRef,
} from "../../devtools/devtools.types.js";
import * as ERRORS from "../errors.js";
import { isConfiguredModule } from "../modules/configure-module.js";
import { ConfiguredModuleResolver } from "../modules/configured-module-resolver.js";
import type { InternalModuleLike as M } from "../modules/runtime-module.types.js";
import {
	type LifecycleMethods,
	LifecycleProcessor,
} from "../processors/lifecycle-processor.js";
import {
	type OverrideOptions,
	OverridesProcessor,
} from "../processors/overrides-processor.js";
import { InquirerResolverFactory } from "../providers/inquirer-resolver-factory.js";
import { ProviderDependencySorter } from "../providers/provider-dependency-sorter.js";
import type { ProviderResolver } from "../providers/provider-resolver.js";
import * as GUARGS from "../type-guards.js";
import { ModuleGraphEnsurer } from "./module-graph-ensurer.js";

interface ScopeContext {
	hasScopeContext: () => boolean;
	resolveFromScope: <T>(
		scope: Awilix.AwilixContainer,
		key: string | symbol,
	) => T;
}

export interface ContainerContextOptions<
	Options extends
		Awilix.BuildResolverOptions<any> = Awilix.BuildResolverOptions<any>,
> extends OverrideOptions {
	containerOptions?: Awilix.ContainerOptions;
	providerOptions?: Options;
	globalModules?: readonly M[];
}

export interface ModuleScope<
	S extends Awilix.AwilixContainer = Awilix.AwilixContainer,
> extends LifecycleMethods {
	name: string;
	scope: S;
	importedScopes: Map<string, ModuleScope>;
}

export type RegisteredModuleScope = {
	module: M;
	moduleScope: ModuleScope;
};

export abstract class ContainerContextBase<
	TOptions extends ContainerContextOptions = ContainerContextOptions,
> {
	protected readonly forwardRefModules = new WeakSet<M>();
	protected readonly moduleScopeMap = new WeakMap<M, Awilix.AwilixContainer>();
	protected readonly devtoolsProcessorRef: DevtoolsProcessorRef = {};

	protected readonly moduleTreeMap = new WeakMap<M, ModuleScope>();
	protected readonly options: TOptions;

	protected readonly inquirerResolverFactory = new InquirerResolverFactory();
	protected readonly sorter = new ProviderDependencySorter();
	protected readonly moduleGraphEnsurer = new ModuleGraphEnsurer();
	protected readonly lifecycleProcessor: LifecycleProcessor;
	protected readonly overridesProcessor: OverridesProcessor<M>;
	protected providerResolver: ProviderResolver;

	protected globalModulesWithScope: RegisteredModuleScope[] = [];

	private readonly configuredModuleResolver = new ConfiguredModuleResolver(
		(module) =>
			this.registerModuleWithScope(module, this.createContainer(module), [])
				.scope,
	);

	protected constructor(
		options: TOptions,
		private readonly scopeContext?: ScopeContext,
	) {
		this.options = {
			...options,
			containerOptions: {
				strict: true,
				injectionMode: Awilix.InjectionMode.CLASSIC,
				...options.containerOptions,
			},
			providerOptions: {
				lifetime: Awilix.Lifetime.SINGLETON,
				...options.providerOptions,
			},
		};

		this.overridesProcessor = new OverridesProcessor({
			moduleOverrides: this.options.moduleOverrides,
		});
		this.lifecycleProcessor = new LifecycleProcessor(
			this.options.providerOptions || {},
		);
	}

	protected bootstrapModule(module: M): ModuleScope {
		this.initializeGlobalModules(module);

		const moduleTree = this.registerModuleWithScope(
			module,
			this.createContainer(module),
			[],
		);
		this.overridesProcessor.ensureAllModuleOverridesApplied();

		return moduleTree;
	}

	protected createContainer(module?: M): Awilix.AwilixContainer {
		const scope = Awilix.createContainer({
			...this.options.containerOptions,
			...module?.containerOptions,
		});

		this.lifecycleProcessor.trackScope(scope);

		return scope;
	}

	protected registerModuleWithScope(
		m: M,
		scope: Awilix.AwilixContainer,
		moduleChain: M[],
	): ModuleScope {
		const existingTree = this.moduleTreeMap.get(m);

		if (existingTree) {
			return existingTree;
		}

		const imports = this.resolveImports(m);
		const moduleWithOverrides = this.overridesProcessor.applyModuleOverrides(m);
		const moduleId = this.prepareModuleRegistration(
			moduleWithOverrides,
			scope,
			imports,
		);

		const isCircular = moduleChain.includes(m);

		if (isCircular) {
			this.moduleGraphEnsurer.ensureCircularDependencyHasForwardRef({
				module: m,
				moduleChain,
				forwardRefModules: this.forwardRefModules,
			});

			return this.createModuleScope(
				m.name,
				// biome-ignore lint/style/noNonNullAssertion: circular module was already registered
				this.moduleScopeMap.get(m)!,
				[],
			);
		}

		this.moduleScopeMap.set(m, scope);

		const importedModulesWithScope = [
			...this.globalModulesWithScope,
			...imports.map((module) => {
				const moduleTree = this.registerModuleWithScope(
					module,
					this.createContainer(module),
					[...moduleChain, m],
				);

				return {
					module: this.overridesProcessor.getModuleWithOverrides(module),
					moduleScope: moduleTree,
				};
			}),
		];

		this.registerImportedFeatures(scope, importedModulesWithScope);

		const moduleForSorting: M = {
			...moduleWithOverrides,
			imports: importedModulesWithScope.map((el) => el.module),
		};

		this.beforeRegisterProviders(
			moduleWithOverrides,
			scope,
			importedModulesWithScope,
		);

		for (const [key, provider] of Object.entries(
			this.sorter.sortByDependencies(moduleForSorting),
		)) {
			scope.register({
				[key]: this.providerResolver.resolveProvider({
					key,
					moduleId,
					provider,
					resolutionScope: scope,
					module: moduleWithOverrides,
				}),
			});
		}

		return this.finalizeModuleRegistration(
			m,
			moduleWithOverrides,
			scope,
			importedModulesWithScope,
		);
	}

	protected prepareModuleRegistration(
		moduleWithOverrides: M,
		scope: Awilix.AwilixContainer,
		imports: M[],
	): string | undefined {
		if (
			Object.values(moduleWithOverrides.providers ?? {}).some(
				(provider) =>
					GUARGS.hasUseClass(provider) && provider.injectInquirer === true,
			)
		) {
			this.inquirerResolverFactory.enableTracking();
		}

		const moduleId = this.registerModuleInGraph({
			module: moduleWithOverrides,
			scope,
			importedModules: imports,
		});

		this.moduleGraphEnsurer.ensureImportedModulesUniqueness({
			module: moduleWithOverrides,
			resolvedImports: imports,
			globalModules: this.globalModulesWithScope.map((el) => el.module),
		});
		this.moduleGraphEnsurer.ensureNoProviderNameConflicts({
			module: moduleWithOverrides,
			resolvedImports: imports,
			globalModules: this.globalModulesWithScope.map((el) => el.module),
			getExportedProviderKeys: (module) => this.getExportedProviderKeys(module),
		});
		this.ensureAdditionalNameConflicts(moduleWithOverrides, imports);
		this.markModuleIfImportsUseForwardRef(moduleWithOverrides);

		return moduleId;
	}

	protected finalizeModuleRegistration(
		m: M,
		moduleWithOverrides: M,
		scope: Awilix.AwilixContainer,
		importedModulesWithScope: RegisteredModuleScope[],
	): ModuleScope {
		// Validate after registration to use effective lifetimes without duplicating option merging.
		this.moduleGraphEnsurer.ensureEagerProvidersUseSingletonLifetime({
			module: moduleWithOverrides,
			scope,
		});
		this.moduleGraphEnsurer.ensureShutdownHooksUseSingletonLifetime({
			module: moduleWithOverrides,
			scope,
		});
		this.lifecycleProcessor.collectEagerProviders(moduleWithOverrides, scope);

		this.afterRegisterProviders(
			moduleWithOverrides,
			scope,
			importedModulesWithScope,
		);

		const moduleTree = this.createModuleScope(
			m.name,
			scope,
			importedModulesWithScope,
		);
		this.moduleTreeMap.set(m, moduleTree);

		return moduleTree;
	}

	protected initializeGlobalModules(rootModule: M): void {
		this.moduleGraphEnsurer.ensureUniqueModuleNames(
			this.globalModules,
			"globalModules",
		);

		const ordinary = this.globalModules.filter(
			(module) => !isConfiguredModule(module),
		);

		this.globalModulesWithScope = [];
		this.attachDevtools(rootModule, ordinary);
		this.registerGlobalModules(ordinary);

		const resolved = this.globalModules
			.filter(isConfiguredModule)
			.map((module) => this.configuredModuleResolver.resolve(module));

		if (resolved.length === 0) return;

		this.devtoolsProcessorRef.current?.graphCollector.addGlobalModules(
			resolved,
		);
		this.registerGlobalModules(resolved);
	}

	private registerGlobalModules(modules: readonly M[]): void {
		this.moduleGraphEnsurer.ensureGlobalModulesDoNotImportGlobalModules({
			globalModules: [
				...this.globalModulesWithScope.map(({ module }) => module),
				...modules,
			],
			resolveImports: (module) => this.resolveImports(module),
		});

		for (const module of modules) {
			const moduleScope = this.registerModuleWithScope(
				module,
				this.createContainer(module),
				[],
			);
			this.globalModulesWithScope.push({ module, moduleScope });
		}
	}

	protected registerImportedFeatures(
		scope: Awilix.AwilixContainer,
		importedModulesWithScope: RegisteredModuleScope[],
	): void {
		this.registerExportedProviders(scope, importedModulesWithScope);
	}

	protected registerExportedProviders(
		scope: Awilix.AwilixContainer,
		importedModulesWithScope: RegisteredModuleScope[],
	): void {
		for (const {
			module: importedModule,
			moduleScope: importedModuleScope,
		} of importedModulesWithScope) {
			for (const key of this.getExportedProviderKeys(importedModule)) {
				if (!importedModule.providers?.[key]) {
					throw new ERRORS.InvalidProviderDefinitionError(
						importedModule.name,
						key,
					);
				}

				scope.register({
					[key]: Awilix.asFunction(
						() => {
							const registration =
								// biome-ignore lint/style/noNonNullAssertion: provider must be registered
								importedModuleScope.scope.registrations[key]!;

							return registration.lifetime === Awilix.Lifetime.SINGLETON
								? importedModuleScope.scope.resolve(key)
								: this.scopeContext?.hasScopeContext()
									? this.scopeContext.resolveFromScope(
											importedModuleScope.scope,
											key,
										)
									: importedModuleScope.scope.resolve(key);
						},
						{
							lifetime: Awilix.Lifetime.TRANSIENT,
							isLeakSafe: true,
						},
					),
				});
			}
		}
	}

	protected getExportedProviderKeys(module: M): string[] {
		return module.exports ? [...module.exports] : [];
	}

	protected markModuleIfImportsUseForwardRef(m: M): void {
		if ((m.imports || []).some(GUARGS.isForwardRef)) {
			this.forwardRefModules.add(m);
		}
	}

	protected createModuleScope(
		name: string,
		scope: Awilix.AwilixContainer,
		importedModulesWithScope: RegisteredModuleScope[],
	): ModuleScope {
		const importedScopes = importedModulesWithScope.reduce(
			(acc, { moduleScope }) => {
				acc.set(moduleScope.name, moduleScope);

				return acc;
			},
			new Map(),
		);

		return {
			name,
			scope,
			importedScopes,
			init: (options) => this.lifecycleProcessor.init(options),
			close: () => this.lifecycleProcessor.close(),
			enableShutdownHooks: () => this.lifecycleProcessor.enableShutdownHooks(),
		};
	}

	protected resolveImports(m: M): M[] {
		return (m.imports || []).map((importItem) => {
			const resolvedImport = GUARGS.isForwardRef(importItem)
				? importItem.resolve()
				: importItem;

			if (GUARGS.isPromiseLike(resolvedImport)) {
				throw new ERRORS.AsyncModuleRequiresAsyncCreateError(m.name);
			}

			return this.configuredModuleResolver.resolve(resolvedImport);
		});
	}

	protected registerModuleInGraph({
		module,
		scope,
		importedModules,
	}: {
		module: M;
		scope: Awilix.AwilixContainer;
		importedModules: readonly M[];
	}): string | undefined {
		if (!this.devtoolsProcessorRef.current) {
			return undefined;
		}

		const moduleId =
			this.devtoolsProcessorRef.current.graphCollector.registerModule({
				module,
				scope,
				importedModules,
			});

		return moduleId;
	}

	protected ensureAdditionalNameConflicts(
		_module: M,
		_resolvedImports: M[],
	): void {}

	protected beforeRegisterProviders(
		_module: M,
		_scope: Awilix.AwilixContainer,
		_importedModulesWithScope: RegisteredModuleScope[],
	): void {}

	protected afterRegisterProviders(
		_module: M,
		_scope: Awilix.AwilixContainer,
		_importedModulesWithScope: RegisteredModuleScope[],
	): void {}

	protected hasDevtoolsProcessorProvider(module: M): boolean {
		return Boolean(module.providers?.[AWILIXIFY_DEVTOOLS_PROCESSOR]);
	}

	protected get globalModules(): M[] {
		return (this.options.globalModules || [])
			.filter((module) => !this.hasDevtoolsProcessorProvider(module))
			.map((el) => this.overridesProcessor.getModuleWithOverrides(el));
	}

	protected attachDevtools(rootModule: M, globalModules: readonly M[]): void {
		const module = this.moduleGraphEnsurer.ensureSingleDevtoolsModule(
			(this.options.globalModules || []).filter((module) =>
				this.hasDevtoolsProcessorProvider(module),
			),
		);

		if (!module) return;

		const moduleTree = this.registerModuleWithScope(
			module,
			this.createContainer(module),
			[],
		);

		this.devtoolsProcessorRef.current = moduleTree.scope.resolve<
			NonNullable<DevtoolsProcessorRef["current"]>
		>(AWILIXIFY_DEVTOOLS_PROCESSOR);
		this.devtoolsProcessorRef.current.initialize({
			rootModule,
			globalModules,
		});
	}
}
