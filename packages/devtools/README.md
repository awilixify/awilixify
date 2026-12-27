# Awilixify DevTools

Developer tools for inspecting Awilixify module graphs, routes, traces, and
provider impact.

The `@awilixify/devtools` npm package runs alongside an observed application and
exposes a DevTools API. It does not serve or contain the UI.

## Installation

```sh
pnpm add -D @awilixify/devtools
```

Register `DevtoolsModule` as a global module in development:

```ts
import { DIContext } from "awilixify";

import { AppModule } from "./app.module.js";

const devtoolsModule =
  process.env.NODE_ENV === "development"
    ? (await import("@awilixify/devtools")).DevtoolsModule({
        serviceName: "my-service",
      })
    : undefined;

const app = DIContext.create(AppModule, {
  globalModules: devtoolsModule ? [devtoolsModule] : [],
});

await app.init();
```

The DevTools API listens on `http://127.0.0.1:3221` by default. Its endpoints
are mounted under `/__devtools`, and its OpenAPI documentation is available at
`/api-docs`.

## Configuration

```ts
DevtoolsModule({
  serviceName: "orders",
  host: "0.0.0.0",
  port: 3221,
  appUrl: "http://127.0.0.1:3000",
  providerImpact: true,
  traceExcludePaths: ["/health/live", "/health/ready"],
  traceHistoryFile: ".awilixify-devtools/traces.json",
});
```

- `host` defaults to `127.0.0.1`. Use `0.0.0.0` when the UI container must
  reach the API through the host.
- `serviceName` is required. It identifies the service in multi-service views
  and qualifies graph module IDs and trace IDs (for example,
  `orders--trace-42`). Use lowercase letters, numbers, and hyphens.
- `port` defaults to `3221`.
- `appUrl` proxies non-DevTools requests to the observed application.
- `providerImpact` defaults to `true` and analyzes changed providers using the
  local Git checkout and TypeScript source. Set it to `false` in containers or
  other deployments that do not include Git metadata and source files.
- `traceExcludePaths` lists exact HTTP route paths that should not create
  traces. It is useful for frequent infrastructure traffic such as health
  probes.
- `traceHistoryFile` defaults to `.awilixify-devtools/traces.json`. Set it to
  `false` to keep traces in memory.

The API exposes application structure and invocation capabilities. Keep it
disabled in production and do not expose it to untrusted networks.

## AI trace-debugging skill

The trace-debugging skill and its installer are distributed by
[`@awilixify/cli`](https://github.com/awilixify/awilixify-cli#devtools-ai-skill):

```sh
npx @awilixify/cli devtools init-ai
```

## Cross-service traces

Every service keeps its own qualified trace record ID while related records
share a W3C-compatible distributed trace ID. Each record also carries a span ID
and its upstream parent span ID, allowing the UI to bind service traces into one
execution without relying on timestamps. Trace context is propagated through
the standard `traceparent` header.

## Static messaging connections

Each caller contains `className` and one `consumerId`. Integrations generate the same matching ID independently for publishers and consumers. A caller is recorded even when no matching consumer is in the local graph. The UI connects it to every consumer with that ID; `entrypointId` distinguishes consumers sharing an ID. Neither `publications` nor consumer connection metadata is part of the graph DTO.

Integration clients expose a bound `getConsumerId()` resolver through their symbol-keyed `CONNECTION_METADATA`, read with `getConnectionMetadata()`. The resolver is not an ordinary public client method; emission and publication scope checks remain in `emit()` and `publish()`. Emittery uses bus and event-constructor identity. RabbitMQ uses its endpoint-derived connection ID, exchange, exchange type, and routing key, excluding routing keys for fanout and headers exchanges. Headers exchanges use approximate exchange-level IDs, so links can include consumers whose header filters would not match at runtime. Native subscriptions are not inferred. Devtools does not interpret transport bindings or look up local consumers to generate caller IDs.

This POC supports `this.field.emit(new this.field.events.Event(...))`, `emitWithResult`, and `this.field.publish(new this.field.messages.Message(...))` on constructor-injected clients in named module object literals. Imported event classes, aliases, event variables, computed expressions, unresolved calls, factory-produced callers, inherited publishing methods, and ambiguous registrations are skipped rather than guessed. Events are matched through the runtime emitter's `events` map, without resolving event types from source. Connections describe calls present in source, not proof that they execute.

Source inspection shares the decorator scanner's TypeScript project and caches results. The initial scan runs synchronously and loads TypeScript type information. Existing source-file changes invalidate the cache; restart after changing registrations, adding files, or rebuilding integration declarations. Without a source `tsconfig.json`, static connections are unavailable.

## UI

The web interface is distributed independently as
`ghcr.io/awilixify/awilixify-devtools-ui`. See the
[DevTools UI repository](https://github.com/awilixify/awilixify-devtools-ui)
for Docker Compose and local development instructions.

## Development

From the monorepo root, install shared tooling and package dependencies:

```sh
npm ci
npm --prefix packages/devtools ci
```

Run the checks:

```sh
npm --prefix packages/devtools run lint
npm --prefix packages/devtools run check-types
npm --prefix packages/devtools test
```
