import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCodegenConfig } from "../../src/codegen/config.js";
import { writeModule } from "./codegen-module-fixture.js";

const config = {
	sourceUrl: "file:///warehouse.json",
	sourceServiceName: "order-fulfillment",
	transport: "rabbitmq",
	transportModuleImport: "../rabbitmq/rabbitmq.module.js",
	includeTags: ["inventory", "inventory", "orders"],
};

describe("codegen config normalization", () => {
	it("derives names, paths and imports from the service name and transport", async () => {
		const directory = await mkdtemp(resolve(tmpdir(), "codegen-config-"));
		try {
			await writeModule(directory, `codegenConfig: ${JSON.stringify(config)}`);
			await expect(resolveCodegenConfig(directory)).resolves.toMatchObject({
				sourceUrl: config.sourceUrl,
				transportModuleImport: config.transportModuleImport,
				transportModuleExport: "RabbitMqModule",
				transport: "rabbitmq",
				includeTags: new Set(["inventory", "orders"]),
				messagesPath: resolve(directory, "order-fulfillment.messages.ts"),
				messagesTypesPath: resolve(
					directory,
					"order-fulfillment.messages.types.ts",
				),
				modulePath: resolve(
					directory,
					"order-fulfillment-rabbitmq-client.module.ts",
				),
				messagesConstName: "OrderFulfillmentMessages",
				moduleName: "OrderFulfillmentRabbitMqClientModule",
				clientProviderName: "orderFulfillmentRabbitMqClient",
				messagesImport: "./order-fulfillment.messages.js",
				messagesTypesImport: "./order-fulfillment.messages.types.js",
			});
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});

	it.each([
		{ override: { sourceUrl: "" }, error: "sourceUrl must be an AsyncAPI URL" },
		{
			override: { sourceServiceName: "../warehouse" },
			error: "sourceServiceName must be a lowercase service name",
		},
		{
			override: { transportModuleImport: " " },
			error: "transportModuleImport must be a module import path",
		},
		{
			override: { transportModuleExport: "create-transport" },
			error: "transportModuleExport must be a TypeScript identifier",
		},
		{
			override: { transport: undefined },
			error: 'transport must be "rabbitmq"',
		},
		{ override: { transport: "http" }, error: 'transport must be "rabbitmq"' },
		{ override: { connection: 1 }, error: "connection must be a string" },
		{
			override: { includeTags: [1] },
			error: "includeTags must be a non-empty array of tag names",
		},
	])("rejects invalid config: $error", async ({ override, error }) => {
		const directory = await mkdtemp(resolve(tmpdir(), "codegen-config-"));
		try {
			await writeModule(
				directory,
				`codegenConfig: ${JSON.stringify({ ...config, ...override })}`,
			);
			await expect(resolveCodegenConfig(directory)).rejects.toThrow(error);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
