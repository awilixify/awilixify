import { readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AnyModule } from "awilixify";
import { resolve as resolveImport } from "import-meta-resolve";

export type CodegenConfig = {
	sourceUrl: string;
	sourceServiceName: string;
	transport: "rabbitmq";
	transportModuleImport: string;
	transportModuleExport?: string;
	connection?: string;
	includeTags?: readonly string[];
};

export type CodegenModuleDef = {
	providers: { codegenConfig: CodegenConfig };
	exports: { codegenConfig: CodegenConfig };
	exportKeys: ["codegenConfig"];
};

export type NormalizedCodegenConfig = ReturnType<typeof normalizeCodegenConfig>;

export async function resolveCodegenConfig(
	modulePath: string,
): Promise<NormalizedCodegenConfig> {
	const codegenDirectory = resolve(modulePath);
	// From /repo/apps/orders-api: --module-dir src/infrastructure/warehouse-rabbit-client
	// codegenModulePath: /repo/apps/orders-api/src/infrastructure/warehouse-rabbit-client/warehouse.codegen-module.ts
	const codegenModulePath = await resolveCodegenModulePath(codegenDirectory);

	// Same path in a normal checkout. If there is a symlink, use its target.
	const realModulePath = await realpath(codegenModulePath);
	// file:///repo/apps/orders-api/src/infrastructure/warehouse-rabbit-client/warehouse.codegen-module.ts
	// Node uses this URL to import the module and find its project's dependencies.
	const codegenModuleUrl = pathToFileURL(realModulePath).href;

	// Register tsx so Node can load TypeScript files and resolve their imports.
	const unregister = await registerTsxLoader(codegenModuleUrl);

	try {
		const { default: entry } = (await import(codegenModuleUrl)) as {
			default?: AnyModule;
		};

		if (
			!entry ||
			(typeof entry !== "object" && typeof entry !== "function") ||
			typeof entry.name !== "string"
		) {
			throw new Error(
				"Codegen module file must default-export an Awilixify module",
			);
		}

		const AsyncDIContext = await resolveAsyncDIContext(codegenModuleUrl);

		const context = await AsyncDIContext.create({
			name: "AwilixifyCodegenRoot",
			imports: [entry],
		});

		try {
			const config = context.scope.resolve<unknown>("codegenConfig");

			return normalizeCodegenConfig(codegenDirectory, config);
		} finally {
			await context.close();
		}
	} finally {
		// Keep the TypeScript loader active only while reading the codegen config.
		await unregister();
	}
}

function normalizeCodegenConfig(directory: string, config: unknown) {
	if (!config || typeof config !== "object" || Array.isArray(config)) {
		throw new Error("Codegen config must be a configuration object");
	}

	const {
		sourceUrl,
		sourceServiceName,
		transportModuleImport,
		transportModuleExport: configuredTransportModuleExport,
		transport,
		connection,
		includeTags,
	} = config as Record<string, unknown>;

	if (typeof sourceUrl !== "string" || !URL.canParse(sourceUrl)) {
		throw new Error("sourceUrl must be an AsyncAPI URL");
	}

	if (
		typeof sourceServiceName !== "string" ||
		!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(sourceServiceName)
	) {
		throw new Error(
			'sourceServiceName must be a lowercase service name such as "warehouse" or "order-fulfillment"',
		);
	}

	if (
		typeof transportModuleImport !== "string" ||
		!transportModuleImport.trim()
	) {
		throw new Error("transportModuleImport must be a module import path");
	}

	if (transport !== "rabbitmq") {
		throw new Error('transport must be "rabbitmq"');
	}

	const transportClassName = { rabbitmq: "RabbitMq" }[transport];
	const transportModuleExport =
		configuredTransportModuleExport === undefined
			? `${transportClassName}Module`
			: configuredTransportModuleExport;

	if (
		typeof transportModuleExport !== "string" ||
		!/^[$A-Z_a-z][$\w]*$/.test(transportModuleExport)
	) {
		throw new Error("transportModuleExport must be a TypeScript identifier");
	}

	if (connection !== undefined && typeof connection !== "string") {
		throw new Error("connection must be a string");
	}

	if (
		includeTags !== undefined &&
		(!Array.isArray(includeTags) ||
			!includeTags.length ||
			includeTags.some((tag) => typeof tag !== "string" || !tag.trim()))
	) {
		throw new Error("includeTags must be a non-empty array of tag names");
	}

	const operationTags: ReadonlySet<string> = new Set(includeTags);
	const serviceClass = sourceServiceName
		.split("-")
		.map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
		.join("");

	const clientName = `${serviceClass}${transportClassName}Client`;
	const messagesFileBase = `${sourceServiceName}.messages`;

	return {
		sourceUrl,
		transportModuleImport,
		transportModuleExport,
		transport,
		connection,
		includeTags: operationTags,
		messagesPath: resolve(directory, `${messagesFileBase}.ts`),
		messagesTypesPath: resolve(directory, `${messagesFileBase}.types.ts`),
		modulePath: resolve(
			directory,
			`${sourceServiceName}-${transport}-client.module.ts`,
		),
		messagesConstName: `${serviceClass}Messages`,
		moduleName: `${clientName}Module`,
		clientProviderName: `${clientName.charAt(0).toLowerCase()}${clientName.slice(1)}`,
		messagesImport: `./${messagesFileBase}.js`,
		messagesTypesImport: `./${messagesFileBase}.types.js`,
	};
}

async function registerTsxLoader(
	codegenModuleUrl: string,
): Promise<() => Promise<void>> {
	try {
		// Use the app's installed tsx so the CLI doesn't need its own dependency.
		const tsxApiUrl = resolveImport("tsx/esm/api", codegenModuleUrl);

		const tsx = (await import(tsxApiUrl)) as {
			register(): () => Promise<void>;
		};

		return tsx.register();
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause);

		throw new Error(
			`Could not register the project's tsx. Make sure tsx is installed as a dev dependency. ${reason}`,
			{ cause },
		);
	}
}

async function resolveAsyncDIContext(codegenModuleUrl: string) {
	try {
		// Resolve from the project so its configured module and context share a runtime.
		const runtimeUrl = resolveImport("awilixify", codegenModuleUrl);
		const awilixify = (await import(runtimeUrl)) as typeof import("awilixify");

		return awilixify.AsyncDIContext;
	} catch (cause) {
		const reason = cause instanceof Error ? cause.message : String(cause);

		throw new Error(
			`Could not load Awilixify from the codegen module's project. ${reason}`,
			{ cause },
		);
	}
}

async function resolveCodegenModulePath(path: string): Promise<string> {
	if (!(await stat(path)).isDirectory()) {
		throw new Error(`--module-dir must point to a directory: ${path}`);
	}

	const files = (await readdir(path, { withFileTypes: true }))
		.filter(
			(entry) => entry.isFile() && entry.name.endsWith(".codegen-module.ts"),
		)
		.map((entry) => entry.name)
		.sort();

	const [file] = files;

	if (!file || files.length !== 1) {
		throw new Error(
			`Expected exactly one *.codegen-module.ts in ${path}; found ${files.length}${file ? ` (${files.join(", ")})` : ""}`,
		);
	}

	return join(path, file);
}
