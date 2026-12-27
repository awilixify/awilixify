# @awilixify/cli

Generate RabbitMQ publisher clients from AsyncAPI for [Awilixify](https://github.com/awilixify/awilixify) applications.

## Installation

```sh
npm install --save-dev @awilixify/cli
```

## Code generation

Default-export an Awilixify module that exports a `codegenConfig` provider. For TypeScript, use `CodegenModuleDef` from `@awilixify/cli/codegen`:

```ts
import type { CodegenModuleDef } from "@awilixify/cli/codegen";
import { createModule } from "awilixify";

export default createModule<CodegenModuleDef>({
	name: "WarehouseCodegenModule",
	providers: {
		codegenConfig: {
			sourceUrl: "http://127.0.0.1:3001/asyncapi.json",
			sourceServiceName: "warehouse",
			transport: "rabbitmq",
			transportModuleImport: "../rabbitmq/rabbitmq.module.js",
		},
	},
	exports: ["codegenConfig"],
});
```

You can also use `configureModule` to build the provider from injected settings. Install `tsx` as a dev dependency in the project that owns the module.

```sh
npx awilixify codegen --module-dir ./warehouse
```

Pass a directory containing exactly one top-level `*.codegen-module.ts` file. The CLI rejects file paths and directories with zero or multiple matches.

Awilixify is a peer dependency. The CLI loads the entry file's own `awilixify` installation, resolves the provider in a separate context, and closes the context without running startup hooks. Import only the modules needed to build the config, not the application root. Output paths are relative to the entry file.

Each module defines one generation job. Use the same command in CI with dev dependencies installed. Set `sourceUrl` to the AsyncAPI endpoint or a `file:` URL for a saved JSON contract. The CLI validates the entire AsyncAPI 3 document before selecting operations. References must point inside that document; the CLI does not fetch referenced files or URLs. A saved contract lets you generate without running the producer.

### AsyncAPI generation

The CLI extracts JSON Schema payloads from AsyncAPI and compiles them to standalone TypeScript declarations with `json-schema-to-typescript`. Generated clients do not import that compiler.

Set `sourceUrl`, `sourceServiceName`, `transport`, and `transportModuleImport`. Use a lowercase service name such as `warehouse` or `order-fulfillment`. The only supported transport is `"rabbitmq"`. For `warehouse`, every run writes three files next to the codegen config:

- `warehouse.messages.ts` defines the messages and their RabbitMQ bindings.
- `warehouse.messages.types.ts` contains the generated payload types.
- `warehouse-rabbitmq-client.module.ts` configures and exports the client.

The messages file uses a type-only import. Import payload types directly from `warehouse.messages.types.js`.

The generated module asks the transport factory to register and export a client named `warehouseRabbitMqClient`. It uses the factory's per-module `clientKey` and `exportInitializer` options, so the generated publisher doesn't register consumer handlers in the importing scope. Inject the client and publish a typed message directly:

```ts
await this.warehouseRabbitMqClient.publish(
	new this.warehouseRabbitMqClient.messages.reserveInventory(input),
);
```

All three files are overwritten on regeneration. For custom wiring, wrap the generated module in a handwritten module. When upgrading from a version that generated a separate client class, migrate calls to `publish` as shown above and remove the old client file once nothing imports it.

`transportModuleImport` is the module specifier, either a relative import or a package import. Relative imports are resolved from the emitted module. The CLI chooses the factory export based on the transport. For `rabbitmq`, it looks for the named export `RabbitMqModule`. If your factory has a different export name, set `transportModuleExport`, for example `transportModuleExport: "createWarehouseTransport"`. Codegen never loads that factory or takes broker credentials.

The RabbitMQ generator uses the source service's `receive` operations and ignores `send` operations. Selected exchanges must declare a non-empty `name` and a `type` of `direct`, `topic`, or `fanout`. Headers exchanges are skipped. Selected messages must declare `x-awilixify-rabbitmq-message-type` as a string or `null`. Use `null` to publish without an AMQP message type. Use `connection: "warehouse-events"` to match that `x-awilixify-connection` value. Every eligible RabbitMQ operation must declare `x-awilixify-connection`. The Awilixify exporter writes `default` for unnamed connections. If you use an external contract, add the actual connection name to each eligible operation before generating. Omitting `connection` accepts any single connection after filtering. Set `includeTags: ["inventory-commands"]` to select operations with any of the listed AsyncAPI operation tags. Every requested tag must match an eligible operation. Omit `includeTags` to generate all matching operations. To migrate from `include`, add tags on the producer and replace the operation ID list with tag names. To generate from multiple connections, use separate module directories and distinct output paths. `publish` accepts optional per-call publish settings, which override your module defaults.
