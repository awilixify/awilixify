import { describe, expect, it } from "vitest";
import { AsyncApiCatalog } from "../lib/catalog.module.js";

const consumer = {
	methodName: "notifyReader",
	connection: { id: "notifications-broker", name: "notifications" },
	binding: { transport: "rabbitmq" },
	options: {},
};

describe("AsyncApiCatalog", () => {
	it("lists consumers in registration order", () => {
		const catalog = new AsyncApiCatalog();
		const otherConsumer = { ...consumer, methodName: "notifyLibrarian" };
		catalog.addConsumer(consumer);
		catalog.addConsumer(otherConsumer);

		expect(catalog.listConsumers()).toEqual([consumer, otherConsumer]);
	});

	it.each([
		{ field: "id", error: /require a connection ID/ },
		{ field: "name", error: /connectionName must be a non-empty string/ },
	])(
		"rejects a blank connection $field without recording the consumer",
		({ field, error }) => {
			const catalog = new AsyncApiCatalog();

			expect(() =>
				catalog.addConsumer({
					...consumer,
					connection: { ...consumer.connection, [field]: " " },
				}),
			).toThrow(error);
			expect(catalog.listConsumers()).toEqual([]);
		},
	);
});
