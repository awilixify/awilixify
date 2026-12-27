import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { type Diagnostic, DiagnosticSeverity } from "@asyncapi/parser";
import { Result } from "awilixify";
import type { Deps } from "./asyncapi.module.js";
import type { AsyncApiSubscriptionDescription } from "./catalog.module.js";
import type { RabbitBinding } from "./subscription-binding.types.js";

type Channel = {
	address: string;
	bindings: Record<string, unknown>;
	messages: Record<string, Record<string, unknown>>;
};

type AsyncApiDocument = {
	asyncapi: string;
	info: Deps["options"]["info"];
	defaultContentType: string;
	channels: Record<string, Channel>;
	operations: Record<string, Record<string, unknown>>;
};

type SubscriptionMapper = (consumer: AsyncApiSubscriptionDescription) => {
	channelId: string;
	channel: Omit<Channel, "messages">;
	message: Record<string, unknown>;
	operation: Record<string, unknown>;
};

type DocumentConnection = AsyncApiSubscriptionDescription["connection"];

export class AsyncApiDocumentService {
	private readonly subscriptionMappers: ReadonlyMap<
		string,
		SubscriptionMapper
	> = new Map([["rabbitmq", this.mapRabbitSubscription]]);

	constructor(
		private readonly asyncApiCatalog: Deps["asyncApiCatalog"],
		private readonly options: Deps["options"],
		private readonly asyncApiParser: Deps["asyncApiParser"],
	) {}

	async buildValidatedDocument(): Promise<
		Result<AsyncApiDocument, Diagnostic[]>
	> {
		const channels = new Map<string, Channel>();
		const operations = new Map<string, Record<string, unknown>>();
		const connections = new Map<string, Map<string, DocumentConnection>>();

		for (const consumer of this.asyncApiCatalog.listConsumers()) {
			const { transport } = consumer.binding;
			const mapper = this.subscriptionMappers.get(transport);

			if (!mapper)
				throw new Error(`Unsupported AsyncAPI transport: ${transport}`);

			const operationId = this.operationId(consumer);

			if (operations.has(operationId))
				throw new Error(
					`Duplicate AsyncAPI operation ID "${operationId}". Set distinct operationIds in @onMessage.`,
				);

			this.registerConnection(connections, consumer);
			const { channelId, channel, message, operation } = mapper(consumer);

			const existing = channels.get(channelId);

			if (
				existing &&
				(existing.address !== channel.address ||
					!isDeepStrictEqual(existing.bindings, channel.bindings))
			)
				throw new Error(
					`Conflicting AsyncAPI channel binding for "${channelId}".`,
				);

			const merged = existing ?? { ...channel, messages: {} };
			const messageId =
				Object.keys(merged.messages).find((id) =>
					isDeepStrictEqual(merged.messages[id], message),
				) ?? operationId;

			merged.messages[messageId] = message;

			channels.set(channelId, merged);

			operations.set(operationId, {
				...operation,
				...(consumer.operationTags?.length && {
					tags: consumer.operationTags.map((name) => ({ name })),
				}),
				"x-awilixify-connection": consumer.connection.name,
				channel: { $ref: `#/channels/${channelId}` },
				messages: [{ $ref: `#/channels/${channelId}/messages/${messageId}` }],
			});
		}

		const document = {
			asyncapi: "3.1.0",
			info: this.options.info,
			defaultContentType: "application/json",
			channels: Object.fromEntries(channels),
			operations: Object.fromEntries(operations),
		};

		const diagnostics = await this.asyncApiParser.validate(document);

		const errors = diagnostics.filter(
			({ severity }) => severity === DiagnosticSeverity.Error,
		);

		return errors.length > 0 ? Result.error(errors) : Result.ok(document);
	}

	private registerConnection(
		connections: Map<string, Map<string, DocumentConnection>>,
		subscription: AsyncApiSubscriptionDescription,
	): void {
		const {
			connection,
			binding: { transport },
		} = subscription;

		const byName =
			connections.get(transport) ?? new Map<string, DocumentConnection>();

		const existing = byName.get(connection.name);

		if (
			existing &&
			(existing.id !== connection.id || existing.vhost !== connection.vhost)
		)
			throw new Error(
				`Multiple ${transport} connections use the name "${connection.name}". Set distinct connectionName values.`,
			);

		byName.set(connection.name, connection);

		if (byName.size > 1 && byName.has("default"))
			throw new Error(
				`The name "default" is reserved for a single ${transport} connection. Set distinct connectionName values.`,
			);

		connections.set(transport, byName);
	}

	private mapRabbitSubscription(consumer: AsyncApiSubscriptionDescription) {
		const binding = consumer.binding as RabbitBinding;

		const route = JSON.stringify([
			consumer.connection.name,
			consumer.connection.vhost,
			binding.exchange.name,
			binding.routingKey,
		]);
		const queue =
			typeof binding.queue === "string"
				? binding.queue
				: (binding.queue?.name ?? consumer.options.queueName);

		return {
			channelId: `rabbitmq:${Buffer.from(route).toString("base64url")}`,
			channel: {
				address: binding.routingKey,
				bindings: {
					amqp: {
						is: "routingKey",
						exchange: {
							name: binding.exchange.name,
							type: binding.exchange.type,
							autoDelete: binding.exchange.options?.autoDelete,
							durable: binding.exchange.options?.durable,
							// Failover or dynamic discovery can leave the vhost unknown.
							vhost: consumer.connection.vhost,
						},
						bindingVersion: "0.3.0",
					},
				},
			},
			message: {
				// Preserve the AMQP type for codegen, including when it is unset.
				"x-awilixify-rabbitmq-message-type": binding.type ?? null,
				payload: consumer.schema,
			},
			operation: {
				action: "receive",
				bindings: { amqp: { ack: true, bindingVersion: "0.3.0" } },
				// Consumer metadata for documentation; publishers don't use it.
				"x-awilixify-rabbitmq-queue": queue,
				...(typeof consumer.options.pattern === "string" && {
					"x-awilixify-rabbitmq-pattern": consumer.options.pattern,
				}),
			},
		};
	}

	private operationId({
		methodName,
		operationId,
	}: AsyncApiSubscriptionDescription): string {
		const id = operationId ?? methodName;

		if (
			typeof id !== "string" ||
			// example-name is not allowed; use exampleName.
			!/^[$A-Z_a-z][$\w]*$/.test(id) ||
			id === "constructor" ||
			id === "__proto__"
		)
			throw new Error(
				`Invalid AsyncAPI operation ID "${id}" for ${methodName}. Set a valid operation ID in @onMessage's operationIds.`,
			);

		return id;
	}
}
