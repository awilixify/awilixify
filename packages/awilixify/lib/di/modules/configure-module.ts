import type { EmptyObject } from "../common.types.js";
import type {
	AnyProvider,
	RuntimeProviderValue,
} from "../providers/provider.types.js";
import type {
	AnyModule,
	ImportModule,
	ModuleDefinition,
	ModuleImport,
} from "./module.types.js";
import type { ExtractExportsFromImports } from "./module-def.types.js";
import type { InternalModuleLike } from "./runtime-module.types.js";

export const configuredModuleSymbolKey = Symbol("awilixify.configureModule");

type Definition<M> =
	M extends ImportModule<infer Def extends ModuleDefinition>
		? Def
		: ModuleDefinition;

type ProviderValues<P> = { [K in keyof P]: RuntimeProviderValue<P[K]> };

type ConfigurationDependencies<
	Imports extends readonly ModuleImport[],
	P,
> = ExtractExportsFromImports<Imports> & ProviderValues<P>;

type ValidateProviderInjections<P, Deps> = {
	[K in keyof P]: P[K] extends { inject: infer Keys extends readonly string[] }
		? {
				inject: Keys & readonly Extract<keyof Deps, string>[];
				useFactory: (
					...args: {
						[I in keyof Keys]: Keys[I] extends keyof Deps
							? Deps[Keys[I]]
							: never;
					}
				) => unknown;
			}
		: unknown;
};

export type ConfiguredModule<M extends AnyModule> = InternalModuleLike &
	ImportModule<Definition<M>> & {
		readonly [configuredModuleSymbolKey]: {
			imports?: readonly ModuleImport[];
			providers?: Record<string, AnyProvider>;
			inject: readonly string[];
			useFactory: (...args: any[]) => M | Promise<M>;
		};
	};

let nextId = 0;

/** Creates a module before lifecycle hooks. AsyncDIContext awaits dependencies and the factory. */
export function configureModule<
	const Imports extends readonly ModuleImport[],
	const Keys extends readonly Extract<
		keyof ConfigurationDependencies<Imports, Providers>,
		string
	>[],
	M extends AnyModule,
	const Providers extends Record<string, AnyProvider> = EmptyObject,
>(options: {
	imports?: Imports;
	providers?: Providers &
		ValidateProviderInjections<
			Providers,
			ConfigurationDependencies<Imports, Providers>
		>;
	inject: Keys;
	useFactory: (
		...args: {
			[K in keyof Keys]: ConfigurationDependencies<Imports, Providers>[Keys[K]];
		}
	) => M | Promise<M>;
}): ConfiguredModule<M> {
	return {
		name: `ConfiguredModule_${++nextId}`,
		[configuredModuleSymbolKey]: options,
	};
}

export function isConfiguredModule(
	module: InternalModuleLike,
): module is ConfiguredModule<AnyModule> {
	return configuredModuleSymbolKey in module;
}
