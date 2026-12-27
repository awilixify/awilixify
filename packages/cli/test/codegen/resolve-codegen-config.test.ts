import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCodegenConfig } from "../../src/codegen/config.js";
import { writeModule, writeTsx } from "./codegen-module-fixture.js";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories
			.splice(0)
			.map((path) => rm(path, { recursive: true, force: true })),
	);
});

async function makeProject() {
	const project = await mkdtemp(join(tmpdir(), "awilixify-codegen-load-"));
	directories.push(project);
	return project;
}

describe("codegen module discovery", () => {
	it("rejects an explicit file path", async () => {
		const entry = join(await makeProject(), "warehouse.codegen-module.ts");
		await writeFile(entry, "");
		await expect(resolveCodegenConfig(entry)).rejects.toThrow(
			"--module-dir must point to a directory",
		);
	});

	it("rejects a directory without a top-level match", async () => {
		const project = await makeProject();
		const nested = join(project, "nested");
		await mkdir(nested);
		await writeFile(join(nested, "warehouse.codegen-module.ts"), "");
		await expect(resolveCodegenConfig(project)).rejects.toThrow(
			`Expected exactly one *.codegen-module.ts in ${project}; found 0`,
		);
	});

	it.each([2, 3])("rejects a directory with %i matches", async (count) => {
		const project = await makeProject();
		for (let i = 0; i < count; i++) {
			await writeFile(join(project, `warehouse-${i}.codegen-module.ts`), "");
		}
		await expect(resolveCodegenConfig(project)).rejects.toThrow(
			`found ${count} (warehouse-0.codegen-module.ts, warehouse-1.codegen-module.ts`,
		);
	});
});

describe("resolveCodegenConfig", () => {
	it("explains how to load a TypeScript file when tsx is not installed", async () => {
		const project = await makeProject();
		await writeFile(
			join(project, "warehouse.codegen-module.ts"),
			"export default {};",
		);
		await expect(resolveCodegenConfig(project)).rejects.toThrow(
			/Could not register the project's tsx.*Cannot find package 'tsx'/,
		);
	});

	it("rejects a plain config that does not export a module and unregisters tsx", async () => {
		const project = await makeProject();
		const unregistered = await writeTsx(project);
		await writeFile(
			join(project, "warehouse.codegen-module.ts"),
			"export default {};",
		);
		await expect(resolveCodegenConfig(project)).rejects.toThrow(
			"Codegen module file must default-export an Awilixify module",
		);
		await expect(readFile(unregistered, "utf8")).resolves.toBe("unregistered");
	});

	it("reports why the project's Awilixify could not be imported", async () => {
		const project = await makeProject();
		const { unregistered } = await writeModule(project, "");
		await writeFile(
			join(project, "warehouse.codegen-module.ts"),
			'export default { name: "TestCodegenModule" };',
		);
		await writeFile(
			join(project, "node_modules", "awilixify", "index.mjs"),
			'throw new Error("Awilixify import failed");',
		);
		await expect(resolveCodegenConfig(project)).rejects.toThrow(
			"Could not load Awilixify from the codegen module's project. Awilixify import failed",
		);
		await expect(readFile(unregistered, "utf8")).resolves.toBe("unregistered");
	});

	it("resolves config from the single top-level codegen module", async () => {
		const project = await makeProject();
		await writeFile(join(project, "warehouse.module.ts"), "");
		await writeFile(join(project, "warehouse.codegen-module.mjs"), "");
		const config = {
			sourceUrl: pathToFileURL(join(project, "warehouse.json")).href,
			sourceServiceName: "warehouse",
			transport: "rabbitmq",
			transportModuleImport: "../rabbitmq/rabbitmq.module.js",
			transportModuleExport: "createWarehouseTransport",
		};
		const { closed, unregistered } = await writeModule(
			project,
			`codegenConfig: ${JSON.stringify(config)}`,
		);
		await expect(resolveCodegenConfig(project)).resolves.toMatchObject({
			sourceUrl: config.sourceUrl,
			modulePath: join(project, "warehouse-rabbitmq-client.module.ts"),
			transportModuleExport: config.transportModuleExport,
		});
		await expect(readFile(closed, "utf8")).resolves.toBe("closed");
		await expect(readFile(unregistered, "utf8")).resolves.toBe("unregistered");
	});

	it.each([
		{
			provider: "",
			error: "Could not resolve 'codegenConfig'",
		},
		{
			provider: "codegenConfig: null",
			error: "Codegen config must be a configuration object",
		},
		{
			provider: "codegenConfig: {}",
			error: "sourceUrl must be an AsyncAPI URL",
		},
	])(
		"closes the project's runtime when config resolution fails ($provider)",
		async ({ provider, error }) => {
			const project = await makeProject();
			const { closed, unregistered } = await writeModule(project, provider);
			await expect(resolveCodegenConfig(project)).rejects.toThrow(error);
			await expect(readFile(closed, "utf8")).resolves.toBe("closed");
			await expect(readFile(unregistered, "utf8")).resolves.toBe(
				"unregistered",
			);
		},
	);
});
