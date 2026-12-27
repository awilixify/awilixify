import { readFile } from "node:fs/promises";
import type { AsyncAPIDocumentInterface } from "@asyncapi/parser";

export type JsonObject = Record<string, unknown>;

export async function loadAsyncApiDocument(
	input: string,
): Promise<AsyncAPIDocumentInterface> {
	const json = await loadAsyncApiJson(input);
	// The parser can fetch external references by default. Codegen only accepts local pointers.
	assertLocalReferences(json);

	const { DiagnosticSeverity, Parser } = await import("@asyncapi/parser");
	const { document, diagnostics } = await new Parser().parse(
		JSON.stringify(json),
		{
			// Codegen consumes JSON Schema directly, so skip custom schema conversion.
			parseSchemas: false,
		},
	);

	const errors = diagnostics.filter(
		({ severity }) => severity === DiagnosticSeverity.Error,
	);

	if (!document || errors.length) {
		const details = errors.map(({ path, message }) =>
			path.length ? `${path.join(".")}: ${message}` : message,
		);

		throw new Error(["Invalid AsyncAPI document", ...details].join("\n"));
	}

	if (!document.version().startsWith("3.")) {
		throw new Error(
			`Expected an AsyncAPI 3 document, got ${document.version()}`,
		);
	}

	return document;
}

async function loadAsyncApiJson(input: string): Promise<object> {
	const url = new URL(input);
	let json: unknown;

	if (url.protocol === "file:") {
		json = JSON.parse(await readFile(url, "utf8"));
	} else {
		const response = await fetch(input);

		if (!response.ok) {
			throw new Error(
				`Failed to fetch AsyncAPI document from ${input}: ${response.status} ${response.statusText}`,
			);
		}

		json = await response.json();
	}

	if (!json || typeof json !== "object" || Array.isArray(json)) {
		throw new Error("AsyncAPI document must be an object");
	}

	return json;
}

function assertLocalReferences(value: unknown): void {
	if (!value || typeof value !== "object") return;

	if (
		"$ref" in value &&
		typeof value.$ref === "string" &&
		!value.$ref.startsWith("#/")
	) {
		throw new Error(
			`Only local AsyncAPI references are supported: ${value.$ref}`,
		);
	}

	for (const child of Object.values(value)) assertLocalReferences(child);
}
