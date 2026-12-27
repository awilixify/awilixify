import type * as Awilix from "awilix";
import * as ERRORS from "../errors.js";
import { isConfiguredModule } from "../modules/configure-module.js";
import { ConfiguredModuleResolver } from "../modules/configured-module-resolver.js";
import type { InternalModuleLike as M } from "../modules/runtime-module.types.js";
import * as GUARGS from "../type-guards.js";
import type { ModuleScope } from "./container-context-base.js";
import type { DiContextOptions } from "./di-context-base.js";
import { DIContextBase } from "./di-context-base.js";

export class AsyncDIContext extends DIContextBase {
	private readonly asyncConfiguredModuleResolver = new ConfiguredModuleResolver(
		async (module) =>
			(
				await this.registerModuleWithScopeAsync(
					module,
					this.createContainer(module),
					[],
				)
			).scope,
	);
	private readonly moduleTreePromiseMap = new WeakMap<
		M,
		Promise<ModuleScope>
	>();

	private constructor(options: DiContextOptions) {
		super(options);
	}

	static async create(
		module: M | Promise<M>,
		options?: DiContextOptions,
	): Promise<ModuleScope> {
		return new AsyncDIContext(options ?? {}).bootstrap(module);
	}

	private async bootstrap(module: M | Promise<M>): Promise<ModuleScope> {
		const rootModule = await module;

		if (isConfiguredModule(rootModule)) {
			throw new ERRORS.ConfiguredModuleAsRootError(rootModule.name);
		}

		await this.initializeGlobalModulesAsync(rootModule);

		const moduleTree = await this.registerModuleWithScopeAsync(
			rootModule,
			this.createContainer(rootModule),
			[],
		);
		this.overridesProcessor.ensureAllModuleOverridesApplied();

		return moduleTree;
	}

	private async initializeGlobalModulesAsync(rootModule: M): Promise<void> {
		const { ordinary, configured, directDevtools } =
			this.prepareGlobalModules();

		if (directDevtools)
			await this.attachDevtoolsAsync(directDevtools, rootModule, ordinary);

		await this.registerGlobalModulesAsync(ordinary);

		let attachedDevtools = directDevtools;

		for (const module of configured) {
			const resolved =
				await this.asyncConfiguredModuleResolver.resolveAsync(module);
			const configuredDevtools = this.getConfiguredDevtools(
				resolved,
				attachedDevtools,
			);

			if (configuredDevtools) {
				await this.attachDevtoolsAsync(
					configuredDevtools,
					rootModule,
					this.globalModulesWithScope.map(({ module }) => module),
				);
				attachedDevtools = configuredDevtools;
			} else {
				this.devtoolsProcessorRef.current?.graphCollector.addGlobalModules([
					resolved,
				]);
				await this.registerGlobalModulesAsync([resolved]);
			}
		}

		delete this.devtoolsProcessorRef.pendingGraph;
	}

	private async attachDevtoolsAsync(
		module: M,
		rootModule: M,
		globalModules: readonly M[],
	) {
		const { scope } = await this.registerModuleWithScopeAsync(
			module,
			this.createContainer(module),
			[],
		);

		this.initializeDevtools(scope, rootModule, globalModules);
	}

	private async registerGlobalModulesAsync(
		modules: readonly M[],
	): Promise<void> {
		const globalModules = [
			...this.globalModulesWithScope.map(({ module }) => module),
			...modules,
		];
		const imports = new Map(
			await Promise.all(
				globalModules.map(
					async (module) =>
						[module, await this.resolveImportsAsync(module)] as const,
				),
			),
		);
		this.moduleGraphEnsurer.ensureGlobalModulesDoNotImportGlobalModules({
			globalModules,
			resolveImports: (module) => imports.get(module) ?? [],
		});

		for (const module of modules) {
			const moduleTree = await this.registerModuleWithScopeAsync(
				module,
				this.createContainer(module),
				[],
			);
			this.globalModulesWithScope.push({
				module,
				moduleScope: moduleTree,
			});
		}
	}

	private async registerModuleWithScopeAsync(
		m: M,
		scope: Awilix.AwilixContainer,
		moduleChain: M[],
	): Promise<ModuleScope> {
		const existingTree = this.moduleTreeMap.get(m);

		if (existingTree) {
			return existingTree;
		}

		const imports = await this.resolveImportsAsync(m);
		const moduleWithOverrides = this.overridesProcessor.applyModuleOverrides(m);
		const moduleId = this.prepareModuleRegistration(
			m,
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

		const pendingTree = this.moduleTreePromiseMap.get(m);

		if (pendingTree) {
			return pendingTree;
		}

		const moduleTreePromise = this.registerNewModuleWithScopeAsync(
			// QUEST: why m and moduleWithOverrides at same time?
			m,
			moduleWithOverrides,
			moduleId,
			scope,
			imports,
			moduleChain,
		);
		this.moduleTreePromiseMap.set(m, moduleTreePromise);

		return moduleTreePromise;
	}

	private async registerNewModuleWithScopeAsync(
		m: M,
		moduleWithOverrides: M,
		moduleId: string | undefined,
		scope: Awilix.AwilixContainer,
		imports: M[],
		moduleChain: M[],
	): Promise<ModuleScope> {
		this.moduleScopeMap.set(m, scope);

		const importedModulesWithScope = [
			...this.getVisibleGlobalScopes(m),
			...(await Promise.all(
				imports.map(async (module) => {
					const moduleTree = await this.registerModuleWithScopeAsync(
						module,
						this.createContainer(module),
						[...moduleChain, m],
					);

					return {
						module: this.overridesProcessor.getModuleWithOverrides(module),
						moduleScope: moduleTree,
					};
				}),
			)),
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

		const providers = this.sorter.sortByDependencies(moduleForSorting);

		for (const [key, provider] of Object.entries(providers)) {
			scope.register({
				[key]: await this.providerResolver.resolveProviderAsync({
					key,
					moduleId,
					provider,
					resolutionScope: scope,
					module: moduleWithOverrides,
				}),
			});
		}

		const moduleTree = this.finalizeModuleRegistration(
			m,
			moduleWithOverrides,
			scope,
			importedModulesWithScope,
		);
		this.moduleTreePromiseMap.delete(m);
		this.asyncConfiguredModuleResolver.clearAsyncDependencies(m);

		return moduleTree;
	}

	private async resolveImportsAsync(m: M): Promise<M[]> {
		return Promise.all(
			(m.imports || []).map(async (importItem) => {
				const imported = await (GUARGS.isForwardRef(importItem)
					? importItem.resolve()
					: importItem);
				this.asyncConfiguredModuleResolver.trackAsyncDependency(m, imported);
				const resolved =
					await this.asyncConfiguredModuleResolver.resolveAsync(imported);

				if (resolved !== imported) {
					this.asyncConfiguredModuleResolver.trackAsyncDependency(m, resolved);
				}

				return resolved;
			}),
		);
	}
}
