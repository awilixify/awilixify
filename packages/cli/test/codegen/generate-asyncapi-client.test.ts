import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadAsyncApiDocument } from "../../src/codegen/asyncapi-document.js";
import { collectRabbitMqOperations } from "../../src/codegen/collect-rabbitmq-operations.js";
import type { CodegenConfig } from "../../src/codegen/config.js";
import { generateAsyncApiClient } from "../../src/codegen/generate-asyncapi-client.js";

async function generateFromDocument({
	asyncApi,
	outputDirectory,
	includeTags,
	...config
}: Pick<CodegenConfig, "connection" | "includeTags"> & {
	asyncApi: object;
	transportModuleImport?: string;
	transportModuleExport?: string;
	outputDirectory: string;
}) {
	const path = join(outputDirectory, "warehouse contract.json");
	await writeFile(
		path,
		JSON.stringify({
			asyncapi: "3.1.0",
			info: { title: "Warehouse", version: "1.0.0" },
			...asyncApi,
		}),
	);
	const messagesPath = join(outputDirectory, "warehouse.messages.ts");
	const messagesTypesPath = join(
		outputDirectory,
		"warehouse.messages.types.ts",
	);
	const modulePath = join(
		outputDirectory,
		"warehouse-rabbitmq-client.module.ts",
	);
	const sourceUrl = pathToFileURL(path).href;
	const document = await loadAsyncApiDocument(sourceUrl);
	const selectedTags = new Set(includeTags);
	const operations = collectRabbitMqOperations(
		document,
		config.connection,
		selectedTags,
	);
	await generateAsyncApiClient(
		{
			connection: undefined,
			includeTags: selectedTags,
			transportModuleImport: "../rabbitmq/rabbitmq.module.js",
			...config,
			transportModuleExport: config.transportModuleExport ?? "RabbitMqModule",
			sourceUrl,
			transport: "rabbitmq",
			messagesPath,
			messagesTypesPath,
			modulePath,
			messagesConstName: "WarehouseMessages",
			moduleName: "WarehouseRabbitMqClientModule",
			clientProviderName: "warehouseRabbitMqClient",
			messagesImport: "./warehouse.messages.js",
			messagesTypesImport: "./warehouse.messages.types.js",
		},
		operations,
	);
	return { messagesPath, messagesTypesPath, modulePath };
}

function receivePayloads(payloads: Record<string, Record<string, unknown>>) {
	const operations = Object.entries(payloads).map(([id, payload]) => ({
		id,
		message: { "x-awilixify-rabbitmq-message-type": id, payload },
		operation: {
			action: "receive",
			"x-awilixify-connection": "default",
			channel: { $ref: "#/channels/warehouse" },
			messages: [{ $ref: `#/channels/warehouse/messages/${id}` }],
		},
	}));
	return {
		channels: {
			warehouse: {
				address: "inventory.requests",
				bindings: {
					amqp: { exchange: { name: "warehouse.commands", type: "topic" } },
				},
				messages: Object.fromEntries(
					operations.map(({ id, message }) => [id, message]),
				),
			},
		},
		operations: Object.fromEntries(
			operations.map(({ id, operation }) => [id, operation]),
		),
	};
}

describe("generateAsyncApiClient", () => {
	const outputDirectories: string[] = [];

	afterEach(async () => {
		await Promise.all(
			outputDirectories
				.splice(0)
				.map((directory) => rm(directory, { force: true, recursive: true })),
		);
	});

	it.each([
		{
			ref: "#/channels/missing",
			error: "'#/channels/missing' does not exist",
		},
		{
			ref: "#/channels/warehouse/messages/reserve",
			error: 'Property "payload" is not expected to be here',
		},
	])("rejects invalid channel reference $ref", async ({ ref, error }) => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const { channels, operations } = receivePayloads({
			reserve: { type: "string" },
		});
		await expect(
			generateFromDocument({
				outputDirectory,
				asyncApi: {
					channels,
					operations: {
						reserve: { ...operations.reserve, channel: { $ref: ref } },
					},
				},
			}),
		).rejects.toThrow(error);
	});

	it("rejects external references without fetching them", async () => {
		let requests = 0;
		const server = createServer((_request, response) => {
			requests++;
			response.end("{}");
		}).listen(0, "127.0.0.1");
		try {
			await once(server, "listening");
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("Expected a TCP address");
			const ref = `http://127.0.0.1:${address.port}/channel.json#/channel`;
			const outputDirectory = await mkdtemp(
				join(tmpdir(), "asyncapi-codegen-"),
			);
			outputDirectories.push(outputDirectory);
			const { channels, operations } = receivePayloads({
				reserve: { type: "string" },
			});
			await expect(
				generateFromDocument({
					outputDirectory,
					asyncApi: {
						channels,
						operations: {
							reserve: { ...operations.reserve, channel: { $ref: ref } },
						},
					},
				}),
			).rejects.toThrow(`Only local AsyncAPI references are supported: ${ref}`);
			expect(requests).toBe(0);
		} finally {
			await once(server.close(), "close");
		}
	});

	it("validates payload references even outside the tag selection", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const { channels, operations } = receivePayloads({
			reserve: { type: "string" },
			audit: { $ref: "#/components/schemas/Missing" },
		});
		await expect(
			generateFromDocument({
				outputDirectory,
				includeTags: ["inventory"],
				asyncApi: {
					channels,
					operations: {
						...operations,
						reserve: { ...operations.reserve, tags: [{ name: "inventory" }] },
					},
				},
			}),
		).rejects.toThrow("'#/components/schemas/Missing' does not exist");
	});

	it.each([
		{
			exchange: { type: "topic" },
			error: "exchange name must be a non-empty string",
		},
		{
			exchange: { name: "warehouse.commands" },
			error: 'exchange type must be "direct", "topic", or "fanout"',
		},
		{
			exchange: { name: "warehouse.commands", type: "default" },
			error: 'exchange type must be "direct", "topic", or "fanout"',
		},
	])(
		"rejects an exchange codegen cannot use: $exchange",
		async ({ exchange, error }) => {
			const outputDirectory = await mkdtemp(
				join(tmpdir(), "asyncapi-codegen-"),
			);
			outputDirectories.push(outputDirectory);
			const { channels, operations } = receivePayloads({
				reserve: { type: "string" },
			});
			await expect(
				generateFromDocument({
					outputDirectory,
					asyncApi: {
						channels: {
							warehouse: {
								...channels.warehouse,
								bindings: { amqp: { exchange } },
							},
						},
						operations,
					},
				}),
			).rejects.toThrow(error);
		},
	);

	it("rejects a valid queue binding that has no exchange for codegen", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const { channels, operations } = receivePayloads({
			reserve: { type: "string" },
		});
		await expect(
			generateFromDocument({
				outputDirectory,
				asyncApi: {
					channels: {
						warehouse: {
							...channels.warehouse,
							bindings: { amqp: { is: "queue", queue: { name: "warehouse" } } },
						},
					},
					operations,
				},
			}),
		).rejects.toThrow(
			'RabbitMQ channel "warehouse" must declare an AMQP exchange for codegen',
		);
	});

	it("generates an AMQP publisher from a receive operation", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const legacyModulePath = join(
			outputDirectory,
			"warehouse-rabbit-client.module.ts",
		);
		await writeFile(legacyModulePath, "// Customized\n");

		const result = await generateFromDocument({
			asyncApi: {
				channels: {
					"warehouse/commands~v1": {
						address: "inventory.reserve.v1",
						bindings: {
							amqp: {
								exchange: {
									durable: true,
									name: "warehouse.commands",
									type: "direct",
								},
							},
						},
						messages: {
							ReserveInventory: {
								"x-awilixify-rabbitmq-message-type":
									"warehouse.reserve-inventory.v1",
								payload: {
									properties: {
										orderId: { minLength: 1, type: "string" },
									},
									required: ["orderId"],
									type: "object",
								},
							},
						},
					},
				},
				operations: {
					reserveInventory: {
						action: "receive",
						"x-awilixify-connection": "default",
						tags: [{ name: "inventory-commands" }],
						channel: { $ref: "#/channels/warehouse~1commands~0v1" },
						messages: [
							{
								$ref: "#/channels/warehouse~1commands~0v1/messages/ReserveInventory",
							},
						],
					},
				},
			},
			outputDirectory,
			connection: "default",
			includeTags: ["inventory-commands"],
			transportModuleImport: "../rabbitmq/rabbitmq.module.js",
		});

		const messages = await readFile(result.messagesPath, "utf8");
		const types = await readFile(result.messagesTypesPath, "utf8");
		const module = await readFile(result.modulePath, "utf8");
		await expect(
			readFile(join(outputDirectory, "warehouse-rabbitmq-client.ts")),
		).rejects.toMatchObject({ code: "ENOENT" });

		for (const source of [messages, types, module]) {
			expect(source.split("\n", 1)[0]).toBe(
				"// Generated from AsyncAPI. Do not edit.",
			);
		}

		expect(messages).toContain('"routingKey": "inventory.reserve.v1"');
		expect(messages).toContain('"durable": true');
		expect(messages).not.toContain('"autoDelete"');
		expect(messages).toContain('"type": "warehouse.reserve-inventory.v1"');
		expect(messages).not.toContain("operationId:");
		expect(messages).toContain('from "@awilixify/microservices/rabbitmq"');
		expect(types).toContain("export interface ReserveInventoryPayload");
		expect(types).toContain("orderId: string;");
		expect(messages).not.toContain("export interface ReserveInventoryPayload");
		expect(messages).toContain(
			'import type * as Payloads from "./warehouse.messages.types.js";',
		);
		expect(messages).not.toContain("export type");
		expect(messages).toContain(")<Payloads.ReserveInventoryPayload> {}");
		expect(messages).not.toContain("static readonly schema");
		expect(messages).not.toContain("@sinclair/typebox");
		expect(module.split("\n")).toEqual(
			expect.arrayContaining([
				'import { RabbitMqModule } from "../rabbitmq/rabbitmq.module.js";',
				'import { WarehouseMessages } from "./warehouse.messages.js";',
			]),
		);
		expect(module).not.toContain("export type Deps");
		expect(module).toContain(
			"export const WarehouseRabbitMqClientModule = RabbitMqModule({",
		);
		expect(module).toContain("publishable: WarehouseMessages");
		expect(module).toContain("consumable: []");

		expect(module).toContain('clientKey: "warehouseRabbitMqClient"');
		expect(module).toContain("exportInitializer: false");
		expect(module).not.toContain("createModule(");
		await generateFromDocument({
			asyncApi: {
				channels: {
					ReserveInventory: {
						address: "inventory.reserve.v1",
						bindings: {
							amqp: { exchange: { name: "warehouse.commands", type: "topic" } },
						},
						messages: {
							ReserveInventory: {
								"x-awilixify-rabbitmq-message-type":
									"warehouse.reserve-inventory.v1",
								payload: { type: "string" },
							},
						},
					},
				},
				operations: {
					reserveInventory: {
						action: "receive",
						"x-awilixify-connection": "default",
						channel: { $ref: "#/channels/ReserveInventory" },
						messages: [
							{
								$ref: "#/channels/ReserveInventory/messages/ReserveInventory",
							},
						],
					},
				},
			},
			outputDirectory,
			transportModuleImport: "@example/rabbitmq",
		});

		await expect(readFile(result.messagesTypesPath, "utf8")).resolves.toContain(
			"export type ReserveInventoryPayload = string;",
		);
		await expect(readFile(result.modulePath, "utf8")).resolves.toContain(
			'import { RabbitMqModule } from "@example/rabbitmq";',
		);
		await expect(readFile(legacyModulePath, "utf8")).resolves.toBe(
			"// Customized\n",
		);
	});

	it("imports a custom transport factory under the local RabbitMqModule name", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const { modulePath } = await generateFromDocument({
			asyncApi: receivePayloads({ reserve: { type: "string" } }),
			outputDirectory,
			transportModuleExport: "createWarehouseTransport",
			transportModuleImport: "@example/rabbitmq",
		});

		await expect(readFile(modulePath, "utf8")).resolves.toContain(
			'import { createWarehouseTransport as RabbitMqModule } from "@example/rabbitmq";',
		);
	});

	it("inlines unnamed nested types and prefixes named types per operation", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const payload = {
			title: "Inventory",
			type: "object",
			properties: {
				lines: {
					type: "array",
					minItems: 1,
					items: {
						type: "object",
						properties: { sku: { type: "string" } },
						required: ["sku"],
					},
				},
				primaryLine: { $ref: "#/components/schemas/Line" },
				empty: { type: "object" },
				tsType: { type: "string", tsType: "Date" },
				mode: { oneOf: [{ type: "string" }, { type: "boolean" }] },
				metadata: { type: "object", additionalProperties: { type: "string" } },
			},
			required: ["lines"],
		};
		const asyncApi = {
			...receivePayloads({
				reserveInventory: payload,
				cancelReservation: payload,
			}),
			components: {
				schemas: {
					Line: {
						title: "Line",
						type: "object",
						properties: { sku: { type: "string" } },
						required: ["sku"],
					},
				},
			},
		};
		const result = await generateFromDocument({
			asyncApi,
			outputDirectory,
		});
		const source = await readFile(result.messagesTypesPath, "utf8");
		expect(source).toContain("export interface ReserveInventoryPayload");
		expect(source).toContain("export interface CancelReservationPayload");
		expect(source.match(/lines: \{\s+sku: string;\s+\}\[\];/g)).toHaveLength(2);
		expect(source).toContain("export interface ReserveInventoryLine");
		expect(source).toContain("export interface CancelReservationLine");
		expect(source).not.toContain("LinesItem");
		expect(source).toContain("mode?: string | boolean;");
		expect(source).toContain("tsType?: string;");
		expect(source).not.toContain("tsType?: Date;");
		expect(source).toMatch(/\[\w+: string\]: string;/);
		expect(source).not.toMatch(/\[\w+: string\]: unknown;/);
	});

	it("rejects generated type names that collide across operations", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const payload = { type: "object", properties: { id: { type: "string" } } };
		await expect(
			generateFromDocument({
				asyncApi: receivePayloads({
					reserveInventory: payload,
					reserve_inventory: payload,
				}),
				outputDirectory,
			}),
		).rejects.toThrow(
			'Generated AsyncAPI type "ReserveInventoryPayload" conflicts between operations "reserveInventory" and "reserve_inventory"',
		);
	});

	it.each([undefined, 42])(
		"rejects an invalid message type extension: %s",
		async (messageType) => {
			const outputDirectory = await mkdtemp(
				join(tmpdir(), "asyncapi-codegen-"),
			);
			outputDirectories.push(outputDirectory);
			const { channels, operations } = receivePayloads({
				reserve: { type: "string" },
			});
			await expect(
				generateFromDocument({
					outputDirectory,
					asyncApi: {
						channels: {
							warehouse: {
								...channels.warehouse,
								messages: {
									reserve: {
										name: "reserve",
										"x-awilixify-rabbitmq-message-type": messageType,
									},
								},
							},
						},
						operations,
					},
				}),
			).rejects.toThrow(
				'AsyncAPI operation "reserve" x-awilixify-rabbitmq-message-type must be a string or null',
			);
		},
	);

	it("handles a null message type and skips non-AMQP operations", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);

		const result = await generateFromDocument({
			asyncApi: {
				channels: {
					Jobs: { address: "jobs" },
					RefreshInventory: {
						address: "",
						bindings: {
							amqp: {
								exchange: { name: "warehouse.refresh", type: "fanout" },
							},
						},
						messages: {
							RefreshInventory: {
								name: "warehouse.refresh-inventory.v1",
								"x-awilixify-rabbitmq-message-type": null,
							},
						},
					},
				},
				operations: {
					runJob: { action: "receive", channel: { $ref: "#/channels/Jobs" } },
					refreshInventory: {
						action: "receive",
						"x-awilixify-connection": "default",
						channel: { $ref: "#/channels/RefreshInventory" },
						messages: [
							{
								$ref: "#/channels/RefreshInventory/messages/RefreshInventory",
							},
						],
					},
				},
			},
			outputDirectory,
		});

		const messages = await readFile(result.messagesPath, "utf8");

		expect(messages).toContain("refreshInventory: class");
		expect(messages).not.toContain("RefreshInventoryPayload");
		expect(messages).not.toContain("warehouse.refresh-inventory.v1");
		expect(messages).not.toContain('"type": null');
		expect(messages).toContain('"routingKey": ""');
		expect(messages).toContain(")<unknown> {}");
		expect(messages).not.toContain("./warehouse.messages.types.js");
		await expect(readFile(result.messagesTypesPath, "utf8")).resolves.toContain(
			"export {};",
		);
		expect(messages).not.toContain("runJob");
	});

	it("selects operations matching any requested tag and rejects missing tags", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const payload = { type: "string" };
		const { channels, operations } = receivePayloads({
			reserve: payload,
			release: payload,
			audit: payload,
		});
		const options = {
			outputDirectory,
			asyncApi: {
				channels,
				components: { tags: { release: { name: "release" } } },
				operations: {
					reserve: { ...operations.reserve, tags: [{ name: "reserve" }] },
					release: {
						...operations.release,
						tags: [{ $ref: "#/components/tags/release" }],
					},
					audit: operations.audit,
				},
			},
		};
		const result = await generateFromDocument({
			...options,
			includeTags: ["reserve", "release"],
		});
		const messages = await readFile(result.messagesPath, "utf8");
		expect(messages).toContain("reserve: class");
		expect(messages).toContain("release: class");
		expect(messages).not.toContain("audit: class");
		await expect(
			generateFromDocument({ ...options, includeTags: ["reserve", "typo"] }),
		).rejects.toThrow("AsyncAPI receive operation tags not found: typo");
	});

	it.each([undefined, null, ""])(
		"rejects an invalid RabbitMQ connection name: %s",
		async (name) => {
			const outputDirectory = await mkdtemp(
				join(tmpdir(), "asyncapi-codegen-"),
			);
			outputDirectories.push(outputDirectory);
			const { channels, operations } = receivePayloads({
				reserve: { type: "string" },
			});
			await expect(
				generateFromDocument({
					outputDirectory,
					asyncApi: {
						channels,
						operations: {
							reserve: {
								...operations.reserve,
								"x-awilixify-connection": name,
							},
						},
					},
				}),
			).rejects.toThrow(
				'AsyncAPI operation "reserve" x-awilixify-connection must be a non-empty string',
			);
		},
	);

	it("selects receive operations from one named RabbitMQ connection", async () => {
		const outputDirectory = await mkdtemp(join(tmpdir(), "asyncapi-codegen-"));
		outputDirectories.push(outputDirectory);
		const channel = {
			address: "inventory.reserve.v1",
			bindings: {
				amqp: { exchange: { name: "warehouse.commands", type: "topic" } },
			},
			messages: {
				message: { "x-awilixify-rabbitmq-message-type": "reserve-inventory" },
			},
		};
		const options = {
			asyncApi: {
				channels: { warehouse: channel, backup: channel },
				operations: {
					reserveInventory: {
						action: "receive",
						"x-awilixify-connection": "warehouse-events",
						channel: { $ref: "#/channels/warehouse" },
						messages: [{ $ref: "#/channels/warehouse/messages/message" }],
					},
					reserveAtBackup: {
						action: "receive",
						"x-awilixify-connection": "backup",
						channel: { $ref: "#/channels/backup" },
						messages: [{ $ref: "#/channels/backup/messages/message" }],
					},
					reservationCreated: {
						action: "send",
						"x-awilixify-connection": "warehouse-events",
						channel: { $ref: "#/channels/warehouse" },
						messages: [{ $ref: "#/channels/warehouse/messages/message" }],
					},
				},
			},
			outputDirectory,
		};

		await expect(generateFromDocument(options)).rejects.toThrow(
			"multiple RabbitMQ connections",
		);
		const result = await generateFromDocument({
			...options,
			connection: "warehouse-events",
		});
		const messages = await readFile(result.messagesPath, "utf8");
		expect(messages).toContain("reserveInventory: class");
		expect(messages).not.toContain("reserveAtBackup");
		expect(messages).not.toContain("reservationCreated");
	});
});
