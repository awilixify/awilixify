import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import type { JSONSchema } from "json-schema-to-typescript";

import type { JsonObject } from "./asyncapi-document.js";
import type { RabbitMqPublisherOperation } from "./collect-rabbitmq-operations.js";
import type { NormalizedCodegenConfig } from "./config.js";

export async function generateAsyncApiClient(
	options: NormalizedCodegenConfig,
	operations: readonly RabbitMqPublisherOperation[],
): Promise<void> {
	await writeFileAtomically(
		options.messagesTypesPath,
		await renderMessageTypes(operations),
	);
	await writeFileAtomically(
		options.messagesPath,
		renderMessages(options, operations),
	);
	await writeFileAtomically(options.modulePath, renderModule(options));
}

function renderMessages(
	options: NormalizedCodegenConfig,
	operations: readonly RabbitMqPublisherOperation[],
): string {
	const payloadTypeImport = operations.some(({ payload }) => !!payload)
		? `\nimport type * as Payloads from ${JSON.stringify(options.messagesTypesImport)};`
		: "";

	const entries = operations
		.map((operation) => {
			const { name, autoDelete, durable, type } = operation.exchange;

			const exchange = JSON.stringify(
				{
					name,
					options: { autoDelete, durable },
					type,
				},
				null,
				"\t",
			);
			const binding = JSON.stringify(
				{
					routingKey: operation.routingKey,
					type: operation.messageType ?? undefined,
				},
				null,
				"\t",
			);

			const payloadType = operation.payload
				? `Payloads.${toPascalCase(operation.operationId)}Payload`
				: "unknown";

			return dedent`
				${operation.operationId}: class extends defineRabbitExchange(${indent(exchange)}).defineMessage(${indent(binding)})<${payloadType}> {},
			`.trimEnd();
		})
		.join("\n");

	return dedent`
		// Generated from AsyncAPI. Do not edit.
		import { defineRabbitExchange } from "@awilixify/microservices/rabbitmq";${payloadTypeImport}

		export const ${options.messagesConstName} = {
		${entries}
		} as const;
		`;
}

async function renderMessageTypes(
	operations: readonly RabbitMqPublisherOperation[],
): Promise<string> {
	const header = "// Generated from AsyncAPI. Do not edit.\n\n";
	const operationsWithPayload = operations.filter(({ payload }) => !!payload);

	if (!operationsWithPayload.length) return `${header}export {};\n`;

	const { compile } = await import("json-schema-to-typescript");

	const compiledTypes = await Promise.all(
		operationsWithPayload.map(async ({ operationId, payload }) => {
			const operationPrefix = toPascalCase(operationId);
			const payloadTypeName = `${operationPrefix}Payload`;
			const schema = stripPayloadTypeOverrides(payload) as JSONSchema;

			const declarations = await compile(
				{ ...schema, title: payloadTypeName },
				payloadTypeName,
				{
					bannerComment: "",
					additionalProperties: false,
					ignoreMinAndMaxItems: true,
					style: { useTabs: true },
					$refOptions: { resolve: { external: false } },
					// Keep the root name; prefix nested types to avoid collisions across operations.
					customName: (schema, definitionName) => {
						const name = schema.title ?? schema.$id ?? definitionName;

						if (!name || name === payloadTypeName) return name;

						return `${operationPrefix}${toPascalCase(name)}`;
					},
				},
			);

			return { operationId, declarations };
		}),
	);

	assertUniqueTypeExports(compiledTypes);

	return `${header}${compiledTypes.map(({ declarations }) => declarations.trim()).join("\n\n")}\n`;
}

function assertUniqueTypeExports(
	compiledTypes: readonly { operationId: string; declarations: string }[],
): void {
	// Each compiler call deduplicates names only within one operation.
	const operationByTypeName = new Map<string, string>();

	for (const { operationId, declarations } of compiledTypes) {
		// Capture the name of each exported interface, type alias, or enum.
		const exports = declarations.matchAll(
			/^export (?:interface|type|(?:const )?enum) ([$\w]+)/gm,
		);

		for (const [, typeName] of exports) {
			if (!typeName) continue;

			const previousOperationId = operationByTypeName.get(typeName);

			if (previousOperationId !== undefined) {
				throw new Error(
					`Generated AsyncAPI type "${typeName}" conflicts between operations "${previousOperationId}" and "${operationId}".`,
				);
			}

			operationByTypeName.set(typeName, operationId);
		}
	}
}

// Only strip tsType from schema nodes; the compiler handles schema normalization.
function stripPayloadTypeOverrides(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(stripPayloadTypeOverrides);

	if (!schema || typeof schema !== "object") return schema;

	const model = { ...(schema as JsonObject) };

	delete model.tsType;

	for (const keyword of [
		"properties",
		"patternProperties",
		"definitions",
		"$defs",
		"dependencies",
	]) {
		const children = model[keyword];
		if (children === undefined) continue;
		if (!children || typeof children !== "object" || Array.isArray(children)) {
			throw new Error(`schema ${keyword} must be an object`);
		}

		model[keyword] = Object.fromEntries(
			Object.entries(children).map(([key, child]) => [
				key,
				stripPayloadTypeOverrides(child),
			]),
		);
	}

	for (const keyword of [
		"additionalProperties",
		"additionalItems",
		"not",
		"allOf",
		"anyOf",
		"oneOf",
		"items",
		"extends",
	]) {
		if (model[keyword] !== undefined) {
			model[keyword] = stripPayloadTypeOverrides(model[keyword]);
		}
	}

	return model;
}

function renderModule(options: NormalizedCodegenConfig): string {
	const factoryImport =
		options.transportModuleExport === "RabbitMqModule"
			? "RabbitMqModule"
			: `${options.transportModuleExport} as RabbitMqModule`;

	return dedent`
		// Generated from AsyncAPI. Do not edit.

		import { ${factoryImport} } from ${JSON.stringify(options.transportModuleImport)};
		import { ${options.messagesConstName} } from ${JSON.stringify(options.messagesImport)};

		export const ${options.moduleName} = RabbitMqModule({
			clientKey: ${JSON.stringify(options.clientProviderName)},
			exportInitializer: false,
			publishable: ${options.messagesConstName},
			consumable: [],
		});
		`;
}

function dedent(parts: TemplateStringsArray, ...values: string[]): string {
	const padding = parts.at(-1)?.split("\n").at(-1) ?? "";

	return parts
		.map(
			(part, index) =>
				part.replaceAll(`\n${padding}`, "\n") + (values[index] ?? ""),
		)
		.join("")
		.slice(1);
}

function indent(value: string, depth: number = 1): string {
	const prefix = "\t".repeat(depth);

	return value.replaceAll("\n", `\n${prefix}`);
}

async function writeFileAtomically(
	filePath: string,
	contents: string,
): Promise<void> {
	// Write to a temporary file so a failed write leaves the existing file intact.
	const temporaryPath = `${filePath}.${randomUUID()}.tmp`;

	try {
		await writeFile(temporaryPath, contents);
		await rename(temporaryPath, filePath);
	} finally {
		await rm(temporaryPath, { force: true });
	}
}

function toPascalCase(value: string): string {
	const result = value
		.replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")
		.split(/[^A-Za-z\d]+/)
		.filter(Boolean)
		.map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`)
		.join("");

	return result || "Payload";
}
