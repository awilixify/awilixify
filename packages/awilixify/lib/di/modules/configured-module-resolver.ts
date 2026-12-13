import type * as Awilix from "awilix";
import * as ERRORS from "../errors.js";
import { isPromiseLike } from "../type-guards.js";
import {
	type ConfiguredModule,
	configuredModuleSymbolKey,
	isConfiguredModule,
} from "./configure-module.js";
import type { AnyModule } from "./module.types.js";
import type { InternalModuleLike as M } from "./runtime-module.types.js";

export class ConfiguredModuleResolver {
	private readonly configuredModules = new WeakMap<M, M>();
	private readonly configuringModules = new WeakSet<M>();
	private readonly pendingModules = new WeakMap<M, Promise<M>>();
	private readonly moduleDependencies = new WeakMap<M, Set<M>>();

	constructor(
		private readonly createConfigurationScope: (
			module: M,
		) => Awilix.AwilixContainer | Promise<Awilix.AwilixContainer>,
	) {}

	resolve(module: M): M {
		if (!isConfiguredModule(module)) return module;

		const cached = this.configuredModules.get(module);

		if (cached) return cached;

		if (this.pendingModules.has(module)) {
			throw new ERRORS.AsyncModuleRequiresAsyncCreateError(module.name);
		}

		if (this.configuringModules.has(module)) {
			throw new ERRORS.CircularModuleConfigurationDependencyError(module.name);
		}

		this.configuringModules.add(module);

		try {
			const configuration = module[configuredModuleSymbolKey];

			if ("source" in configuration) {
				const result = this.invokeModuleFactory(
					module,
					this.resolve(configuration.source),
					configuration.args,
				);

				this.ensureValidFactoryResult(module, result);

				const resolved = this.resolve(result);
				this.configuredModules.set(module, resolved);

				return resolved;
			}

			const scope = this.createConfigurationScope({
				name: module.name,
				imports: configuration.imports as M["imports"],
				providers: configuration.providers,
			});

			if (isPromiseLike(scope)) {
				throw new ERRORS.AsyncModuleRequiresAsyncCreateError(module.name);
			}

			const result = this.runConfigurationFactory(module, scope, configuration);

			if (isPromiseLike(result)) {
				// Sync creation rejects the factory, but its promise may already reject.
				void Promise.resolve(result).catch(() => {});
				throw new ERRORS.AsyncModuleConfigurationFactoryError(module.name);
			}

			this.ensureValidFactoryResult(module, result);
			const resolved = this.resolve(result);
			this.configuredModules.set(module, resolved);
			return resolved;
		} finally {
			this.configuringModules.delete(module);
		}
	}

	resolveAsync(module: M): Promise<M> {
		if (!isConfiguredModule(module)) return Promise.resolve(module);

		const resolved = this.configuredModules.get(module);

		if (resolved) return Promise.resolve(resolved);

		const cached = this.pendingModules.get(module);

		if (cached) return cached;

		// Cache before registration starts, including recursive and concurrent imports.
		const pending = Promise.resolve()
			.then(async () => {
				const configuration = module[configuredModuleSymbolKey];
				if ("source" in configuration) {
					this.trackAsyncDependency(module, configuration.source);
					const factory = await this.resolveAsync(configuration.source);
					const result = this.invokeModuleFactory(
						module,
						factory,
						configuration.args,
					);
					this.ensureValidFactoryResult(module, result);
					if (isConfiguredModule(result))
						this.trackAsyncDependency(module, result);
					const resolved = await this.resolveAsync(result);
					this.configuredModules.set(module, resolved);
					return resolved;
				}

				const configurationModule: M = {
					name: module.name,
					imports: configuration.imports as M["imports"],
					providers: configuration.providers,
				};

				this.trackAsyncDependency(module, configurationModule);

				const scope = await this.createConfigurationScope(configurationModule);
				const result = await this.runConfigurationFactory(
					module,
					scope,
					configuration,
				);

				this.ensureValidFactoryResult(module, result);

				if (isConfiguredModule(result))
					this.trackAsyncDependency(module, result);

				const resolved = await this.resolveAsync(result);

				this.configuredModules.set(module, resolved);

				return resolved;
			})
			.catch((error) => {
				this.pendingModules.delete(module);

				throw error;
			})
			.finally(() => {
				this.clearAsyncDependencies(module);
			});

		this.pendingModules.set(module, pending);

		return pending;
	}

	trackAsyncDependency(module: M, dependency: M): void {
		const dependencies = this.moduleDependencies.get(module) ?? new Set<M>();

		dependencies.add(dependency);
		this.moduleDependencies.set(module, dependencies);

		// Parallel imports can wait on each other without sharing an ancestry chain.
		const visitedPlain = new Set<M>();
		const visitedConfigured = new Set<M>();

		const findCycle = (current: M, configured?: M): M | undefined => {
			const configuration =
				configured ?? (isConfiguredModule(current) ? current : undefined);

			if (current === module) return configuration;

			const visited = configuration ? visitedConfigured : visitedPlain;

			if (visited.has(current)) return undefined;

			visited.add(current);

			for (const next of this.moduleDependencies.get(current) ?? []) {
				const cycle = findCycle(next, configuration);

				if (cycle) return cycle;
			}

			return undefined;
		};

		const cycle = findCycle(
			dependency,
			isConfiguredModule(module) ? module : undefined,
		);

		if (cycle) {
			throw new ERRORS.CircularModuleConfigurationDependencyError(cycle.name);
		}
	}

	clearAsyncDependencies(module: M): void {
		this.moduleDependencies.delete(module);
	}

	private invokeModuleFactory(
		module: M,
		factory: M,
		args: readonly unknown[],
	): M {
		if (typeof factory !== "function") {
			throw new ERRORS.ConfiguredModuleNotCallableError(module.name);
		}

		return (factory as unknown as (...args: unknown[]) => M)(...args);
	}

	private runConfigurationFactory(
		module: ConfiguredModule<AnyModule>,
		scope: Awilix.AwilixContainer,
		configuration: Extract<
			ConfiguredModule<AnyModule>[typeof configuredModuleSymbolKey],
			{ inject: readonly string[] }
		>,
	): M | Promise<M> {
		const args = configuration.inject.map((key) => {
			if (!scope.hasRegistration(key)) {
				throw new ERRORS.ModuleConfigurationDependencyNotFoundError(
					module.name,
					key,
				);
			}

			return scope.resolve(key);
		});

		return configuration.useFactory(...args);
	}

	private ensureValidFactoryResult(module: M, result: M): void {
		if (!result || typeof result.name !== "string") {
			throw new ERRORS.InvalidModuleConfigurationFactoryResultError(
				module.name,
			);
		}
	}
}
