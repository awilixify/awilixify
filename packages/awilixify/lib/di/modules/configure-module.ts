import type { EmptyObject } from "../common.types.js";
import type {
	AnyProvider,
	FactoryProvider,
	RuntimeProviderValue,
} from "../providers/provider.types.js";
import type {
	AnyModule,
	ImportModule,
	ModuleDefinition,
	ModuleImport,
} from "./module.types.js";
import type {
	ExtractExportsFromImports,
	GlobalDependencies,
	NormalizeGlobalDependencies,
} from "./module-def.types.js";
import type { InternalModuleLike } from "./runtime-module.types.js";

export const configuredModuleSymbolKey = Symbol("awilixify.configureModule");

type Definition<M> =
	M extends ImportModule<infer Def extends ModuleDefinition>
		? Def
		: ModuleDefinition;

type ResolvedProviders<P> = { [K in keyof P]: RuntimeProviderValue<P[K]> };

type ConfigureModuleDeps<
	Imports extends readonly ModuleImport[],
	P,
> = ExtractExportsFromImports<Imports> &
	ResolvedProviders<P> &
	NormalizeGlobalDependencies<GlobalDependencies>;

type InjectionArguments<Keys extends readonly string[], Deps> = {
	[I in keyof Keys]: Keys[I] extends keyof Deps ? Deps[Keys[I]] : never;
};

type FactoryProviderOptions = Omit<
	FactoryProvider<any, any, readonly string[], false>,
	"inject" | "useFactory"
>;

// Inputs are inject tuples for factories, or the provider types for non-factories.
type ProvidersWithInferredArguments<
	ProviderInputs extends Record<string, unknown>,
	Deps,
> = {
	[K in keyof ProviderInputs]:
		| (ProviderInputs[K] & { useFactory?: never })
		| (FactoryProviderOptions & {
				inject?: ProviderInputs[K] & readonly Extract<keyof Deps, string>[];
				useFactory: (
					...args: InjectionArguments<
						Extract<ProviderInputs[K], readonly string[]>,
						Deps
					>
				) => unknown;
		  });
};

// Validate completed provider types without letting annotations widen dependencies.
type ValidateProviderInjections<P, Deps> = {
	[K in keyof P]: P[K] extends { inject: infer Keys extends readonly string[] }
		? {
				inject: Keys & readonly Extract<keyof Deps, string>[];
				useFactory: (...args: InjectionArguments<Keys, Deps>) => unknown;
			}
		: unknown;
};

export type ConfiguredModule<M extends AnyModule> = InternalModuleLike &
	ImportModule<Definition<M>> & {
		readonly [configuredModuleSymbolKey]:
			| {
					imports?: readonly ModuleImport[];
					providers?: Record<string, AnyProvider>;
					inject: readonly string[];
					useFactory: (...args: any[]) => M | Promise<M>;
			  }
			| {
					source: ConfiguredModule<AnyModule>;
					args: readonly unknown[];
			  };
	} & (M extends (...args: any[]) => AnyModule ? M : unknown);

let nextId = 0;

/**
 * Creates a module before lifecycle hooks. AsyncDIContext awaits dependencies and the factory.
 * Callable results retain their generic signature; scope calls create deferred,
 * import-only descriptors. Concrete fields in their return types are not available
 * on the descriptors at runtime.
 */
export function configureModule<
	const Imports extends readonly ModuleImport[],
	const Keys extends readonly Extract<
		keyof ConfigureModuleDeps<Imports, Providers>,
		string
	>[],
	M extends AnyModule,
	const Providers extends Record<string, unknown> = EmptyObject,
	const ProviderInputs extends Record<string, unknown> = Record<never, never>,
	// Break the contextual inference cycle. Chains of injected inline factories can
	// still need an explicitly typed producer because TS does not infer iteratively.
	Dependencies = ConfigureModuleDeps<Imports, Providers>,
>(options: {
	imports?: Imports;
	providers?: {
		[K in keyof Providers]: Providers[K];
	} & ValidateProviderInjections<
		NoInfer<Providers>,
		ConfigureModuleDeps<Imports, NoInfer<Providers>>
	> &
		ProvidersWithInferredArguments<ProviderInputs, NoInfer<Dependencies>>;
	inject: Keys;
	useFactory: (
		...args: {
			[K in keyof Keys]: ConfigureModuleDeps<Imports, Providers>[Keys[K]];
		}
	) => M | Promise<M>;
}): ConfiguredModule<M> {
	const descriptor = Object.assign(
		function createScopedDescriptor(...args: unknown[]) {
			return {
				name: `ConfiguredModuleScope_${++nextId}`,
				[configuredModuleSymbolKey]: {
					source: descriptor,
					args,
				},
			};
		},
		{ [configuredModuleSymbolKey]: options },
	);
	Object.defineProperty(descriptor, "name", {
		value: `ConfiguredModule_${++nextId}`,
		enumerable: true,
	});

	// Retain generic call signatures. Scoped results are import-only descriptors,
	// not concrete modules until the context resolves them.
	return descriptor as unknown as ConfiguredModule<M>;
}

export function isConfiguredModule(
	module: InternalModuleLike,
): module is ConfiguredModule<AnyModule> {
	return configuredModuleSymbolKey in module;
}
