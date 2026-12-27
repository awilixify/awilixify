import { createModule, type ModuleDef } from "awilixify";

/** A description reported by a messaging integration, not a live subscription. */
export type AsyncApiSubscriptionDescription = {
	methodName: string;
	operationId?: string;
	operationTags?: readonly string[];
	connection: {
		readonly id: string;
		readonly vhost?: string;
		readonly name: string;
	};
	/** The transport mapper interprets the fields beyond the transport tag. */
	binding: { readonly transport: string };
	schema?: Readonly<Record<string, unknown>>;
	options: Readonly<Record<string, unknown>>;
};

export class AsyncApiCatalog {
	private readonly consumers: AsyncApiSubscriptionDescription[] = [];

	addConsumer(consumer: AsyncApiSubscriptionDescription): void {
		const { id, name } = consumer.connection ?? {};

		if (typeof id !== "string" || !id.trim())
			throw new Error("AsyncAPI subscriptions require a connection ID.");

		if (typeof name !== "string" || !name.trim())
			throw new Error("AsyncAPI connectionName must be a non-empty string.");

		this.consumers.push(consumer);
	}

	listConsumers(): readonly AsyncApiSubscriptionDescription[] {
		return this.consumers;
	}
}

export const AsyncApiCatalogModule = createModule<
	ModuleDef<{
		providers: { asyncApiCatalog: AsyncApiCatalog };
		exportKeys: ["asyncApiCatalog"];
	}>
>({
	name: "AsyncApiCatalogModule",
	providers: {
		asyncApiCatalog: { useClass: AsyncApiCatalog, lifetime: "SINGLETON" },
	},
	exports: ["asyncApiCatalog"],
});
