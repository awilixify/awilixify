import { Parser } from "@asyncapi/parser";
import { describe, expect, it } from "vitest";
import { AsyncApiDocumentService } from "../lib/asyncapi-document.service.js";
import {
	AsyncApiCatalog,
	type AsyncApiSubscriptionDescription,
} from "../lib/catalog.module.js";
import type { RabbitBinding } from "../lib/subscription-binding.types.js";

type Subscription = AsyncApiSubscriptionDescription & {
	binding: RabbitBinding;
};

const subscription: Subscription = {
	methodName: "indexBook",
	operationTags: ["indexing", "catalog"],
	connection: { id: "library-broker", name: "library", vhost: "/catalog" },
	binding: {
		transport: "rabbitmq",
		exchange: {
			name: "library/events",
			type: "topic",
			options: { durable: true },
		},
		routingKey: "book.added",
		type: "BookAdded",
		queue: { name: "indexer" },
	},
	schema: { type: "object", properties: { isbn: { type: "string" } } },
	options: { pattern: "book.*" },
};

function build(...subscriptions: AsyncApiSubscriptionDescription[]) {
	const catalog = new AsyncApiCatalog();

	for (const entry of subscriptions) catalog.addConsumer(entry);

	return new AsyncApiDocumentService(
		catalog,
		{ info: { title: "Library", version: "1.0.0" } },
		new Parser(),
	).buildValidatedDocument();
}

describe("AsyncApiDocumentService", () => {
	it("exports receive operations on a shared route with separate message references", async () => {
		const { type: _type, ...untypedBinding } = subscription.binding;

		const result = await build(subscription, {
			...subscription,
			operationId: "refreshIndex",
			operationTags: undefined,
			binding: untypedBinding,
			schema: { type: "string" },
		});

		if (!result.ok) throw new Error(JSON.stringify(result.error));

		const { asyncapi, channels, operations } = result.value;

		expect(asyncapi).toBe("3.1.0");
		expect(Object.keys(channels)).toHaveLength(1);

		const [channelId] = Object.keys(channels);
		const channelRef = `#/channels/${channelId}`;

		expect(Object.values(channels)[0]).toMatchObject({
			address: "book.added",
			bindings: {
				amqp: {
					is: "routingKey",
					exchange: {
						name: "library/events",
						type: "topic",
						durable: true,
						vhost: "/catalog",
					},
				},
			},
			messages: {
				indexBook: {
					"x-awilixify-rabbitmq-message-type": "BookAdded",
					payload: subscription.schema,
				},
				refreshIndex: {
					"x-awilixify-rabbitmq-message-type": null,
					payload: { type: "string" },
				},
			},
		});
		expect(operations.indexBook).toMatchObject({
			action: "receive",
			tags: [{ name: "indexing" }, { name: "catalog" }],
			"x-awilixify-connection": "library",
			"x-awilixify-rabbitmq-queue": "indexer",
			"x-awilixify-rabbitmq-pattern": "book.*",
			channel: { $ref: channelRef },
			messages: [{ $ref: `${channelRef}/messages/indexBook` }],
		});
		expect(operations.refreshIndex).not.toHaveProperty("tags");
		expect(operations.refreshIndex).toMatchObject({
			channel: { $ref: channelRef },
			messages: [{ $ref: `${channelRef}/messages/refreshIndex` }],
		});
	});

	it("uses separate channels when two connections share an exchange name and routing key", async () => {
		const result = await build(subscription, {
			...subscription,
			methodName: "mirrorBook",
			connection: { id: "archive-broker", name: "archive", vhost: "/catalog" },
		});

		if (!result.ok) throw new Error(JSON.stringify(result.error));

		const { channels, operations } = result.value;

		expect(Object.keys(channels)).toHaveLength(2);
		expect(operations.mirrorBook?.["x-awilixify-connection"]).toBe("archive");
		expect(operations.mirrorBook?.channel).not.toEqual(
			operations.indexBook?.channel,
		);
	});

	it.each([
		{ operationId: "index-book", error: /Invalid AsyncAPI operation ID/ },
		{ operationId: "indexBook", error: /Duplicate AsyncAPI operation ID/ },
	])("rejects operation ID $operationId", async ({ operationId, error }) => {
		await expect(
			build(subscription, { ...subscription, operationId }),
		).rejects.toThrow(error);
	});

	it("rejects two different connections with the same name", async () => {
		await expect(
			build(subscription, {
				...subscription,
				methodName: "mirrorBook",
				connection: { ...subscription.connection, id: "archive-broker" },
			}),
		).rejects.toThrow(/connections use the name "library"/);
	});

	it("reports parser errors for an invalid payload schema", async () => {
		await expect(
			build({ ...subscription, schema: { type: "object", required: "isbn" } }),
		).resolves.toMatchObject({
			ok: false,
			error: expect.arrayContaining([
				expect.objectContaining({
					message: expect.stringContaining("required"),
				}),
			]),
		});
	});

	it("rejects unsupported transports", async () => {
		await expect(
			build({ ...subscription, binding: { transport: "bullmq" } }),
		).rejects.toThrow("Unsupported AsyncAPI transport: bullmq");
	});
});
