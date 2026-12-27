#!/usr/bin/env node

import { parseArgs } from "node:util";

import { loadAsyncApiDocument } from "./codegen/asyncapi-document.js";
import { collectRabbitMqOperations } from "./codegen/collect-rabbitmq-operations.js";
import { resolveCodegenConfig } from "./codegen/config.js";
import { generateAsyncApiClient } from "./codegen/generate-asyncapi-client.js";

function printHelp(): void {
	console.log("Usage: awilixify codegen --module-dir <directory>");
}

async function main(): Promise<void> {
	const [, , command, ...args] = process.argv;

	if (!command || command === "--help" || command === "-h") {
		printHelp();

		return;
	}

	if (command !== "codegen") throw new Error(`Unknown command ${command}`);

	if (args.includes("--help") || args.includes("-h")) {
		printHelp();

		return;
	}

	const {
		values: { "module-dir": modulePath },
	} = parseArgs({
		args,
		options: { "module-dir": { type: "string" } },
	});

	if (!modulePath) throw new Error("Codegen requires --module-dir <directory>");

	const config = await resolveCodegenConfig(modulePath);
	const document = await loadAsyncApiDocument(config.sourceUrl);

	const operations = collectRabbitMqOperations(
		document,
		config.connection,
		config.includeTags,
	);

	await generateAsyncApiClient(config, operations);
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
