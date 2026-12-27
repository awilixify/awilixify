import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function writeTsx(project: string) {
	const loader = join(project, "node_modules", "tsx");
	const unregistered = join(project, "unregistered");
	await mkdir(loader, { recursive: true });
	await writeFile(join(project, "package.json"), '{"type":"module"}');
	await writeFile(
		join(loader, "package.json"),
		JSON.stringify({
			name: "tsx",
			exports: { "./esm/api": "./index.mjs" },
		}),
	);
	await writeFile(
		join(loader, "index.mjs"),
		`
		import { writeFile } from "node:fs/promises";
		export function register() {
			return () => writeFile(${JSON.stringify(unregistered)}, "unregistered");
		}
	`,
	);
	return unregistered;
}

export async function writeModule(project: string, provider: string) {
	const unregistered = await writeTsx(project);
	const runtime = join(project, "node_modules", "awilixify");
	const closed = join(project, "closed");
	await mkdir(runtime, { recursive: true });
	await writeFile(
		join(runtime, "package.json"),
		JSON.stringify({
			name: "awilixify",
			exports: { import: "./index.mjs" },
		}),
	);
	await writeFile(
		join(runtime, "index.mjs"),
		`
		import { writeFile } from "node:fs/promises";
		export const fixtures = Symbol();
		export const AsyncDIContext = {
			create({ imports: [module] }) {
				if (!module[fixtures]) throw new Error("Wrong Awilixify runtime");
				return {
					scope: {
						resolve(name, options) {
							if (!Object.hasOwn(module.providers, name) && !options?.allowUnregistered) {
								throw new Error(\`Could not resolve '\${name}'.\`);
							}
							return module.providers[name];
						},
					},
					close: () => writeFile(${JSON.stringify(closed)}, "closed"),
				};
			},
		};
	`,
	);
	const entry = join(project, "warehouse.codegen-module.ts");
	await writeFile(
		entry,
		`
		import { fixtures } from "awilixify";
		export default { name: "TestCodegenModule", [fixtures]: true, providers: { ${provider} } };
	`,
	);
	return { closed, unregistered };
}
