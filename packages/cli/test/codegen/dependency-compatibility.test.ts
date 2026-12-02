import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

// Resolve through Modelina so these checks exercise its overridden dependencies.
const require = createRequire(import.meta.url);
const modelinaRequire = createRequire(require.resolve("@asyncapi/modelina"));
const parserRequire = createRequire(
	modelinaRequire.resolve("@asyncapi/multi-parser"),
);

describe("Modelina dependency overrides", () => {
	it.each(["parserapiv1", "parserapiv2"])(
		"preserves schema parsing and JSONPath trait application in %s",
		async (alias) => {
			const { Parser } = parserRequire(alias);
			const result = await new Parser().parse({
				asyncapi: "2.6.0",
				info: { title: "Inventory", version: "1.0.0" },
				channels: {
					inventory: {
						publish: {
							traits: [{ summary: "Publish inventory" }],
							message: {
								name: "Inventory",
								payload: {
									type: "object",
									properties: { id: { type: "string" } },
								},
							},
						},
					},
				},
			});

			expect(
				result.diagnostics.filter(
					(diagnostic: { severity: number }) => diagnostic.severity === 0,
				),
			).toEqual([]);
			expect(result.document.json().channels.inventory.publish.summary).toBe(
				"Publish inventory",
			);
		},
	);

	it("preserves legacy RAML conversion and draft migration", async () => {
		const legacyRequire = createRequire(parserRequire.resolve("parserapiv2"));
		const { dt2js } = legacyRequire("ramldt2jsonschema");
		const schema = await dt2js(
			"#%RAML 1.0\ntitle: Inventory\ntypes:\n  Inventory:\n    type: object\n    properties:\n      id: string\n",
			"Inventory",
			{ draft: "07" },
		);

		expect(schema.$schema).toBe("http://json-schema.org/draft-07/schema#");
		expect(schema.definitions.Inventory.properties.id.type).toBe("string");
		expect(schema.definitions.Inventory.required).toContain("id");
	});
});
