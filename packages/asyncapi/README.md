# @awilixify/asyncapi

Serve an AsyncAPI 3.1 document for the RabbitMQ handlers registered in an Awilixify app. No Fastify dependency and no global module are required.

## Collect RabbitMQ contracts

```ts
import { AsyncApiCatalogModule } from "@awilixify/asyncapi";
import { createMicroservicesModuleFactory } from "@awilixify/microservices";
import { rabbitmq } from "@awilixify/microservices/rabbitmq";
import { configureModule } from "awilixify";

export const MessagingModule = configureModule({
  imports: [AsyncApiCatalogModule],
  inject: ["asyncApiCatalog"],
  useFactory: (catalog) =>
    createMicroservicesModuleFactory({
      adapter: rabbitmq({ urls: "amqp://localhost" }),
      onConsumerDiscovered: (consumer) => catalog.addConsumer(consumer),
    }),
});
```

Feature modules use `MessagingModule({ publishable, consumable })` and `@onMessage` as usual. The callback reports one record per concrete message binding when a decorated handler registers locally. Broker readiness is not required. Use `messageWithSchema` from `@awilixify/microservices/typebox` to infer the payload type and expose its JSON Schema. The exporter reads the static `.schema` on the message class. The handler method names the AsyncAPI operation by default. For a handler that accepts multiple message contracts, set distinct IDs with `operationIds` in `@onMessage`:

```ts
@onMessage([OrderCreated, OrderCancelled], {
  queueName: "orders",
  operationTags: ["order-commands"],
  operationIds: [
    [OrderCreated, "publishOrderCreated"],
    [OrderCancelled, "publishOrderCancelled"],
  ],
})
handleOrder() {}
```

Each override applies only to that message in this handler. IDs must be unique across the document and usable as generated TypeScript method names. The exporter rejects invalid IDs and collisions instead of renaming them. The Awilixify CLI uses these IDs as generated client method names. They do not affect RabbitMQ routing. `operationTags` applies to every operation for that handler and is emitted as standard AsyncAPI operation `tags`. Clients can select these tags with `includeTags`.

## Expose the document

Add `AsyncApiModule({ info: { title: "Warehouse", version: "1.0.0" } })` to the app's imports. It imports the same `AsyncApiCatalogModule`, uses the app's Awilixify HTTP integration to mount `GET /asyncapi.json`, and builds and validates the document on each request. If validation fails or a catalog entry uses an unsupported transport, the endpoint returns HTTP 500 instead of serving an invalid contract. Apps can point a browser renderer or the Awilixify CLI at that URL.

This version describes RabbitMQ `receive` operations for declared `@onMessage` contracts. Operations with the same broker, vhost, exchange, and routing key share a channel, but each operation references its own message contract. The exporter reads the vhost from the RabbitMQ connection URLs. If failover endpoints use different vhosts or servers are discovered dynamically, the exporter omits `vhost` instead of rejecting the subscription. The AMQP binding spec defaults an omitted vhost to `/`, so the document does not describe alternate vhosts in those cases. Set `connectionName` on each `createMicroservicesModuleFactory` when a document describes more than one connection for a transport. A single unnamed connection is exported as `default`, which is reserved for documents with one connection per transport. If you add a subscription directly to the catalog, provide `connection: { id, name, vhost }`. The operation's `x-awilixify-connection` tells codegen which contracts to select. The generated client still uses the RabbitMQ connection configured by the app. Native wildcard handlers without a concrete contract, outgoing operations, and BullMQ are not exported. The RabbitMQ client generator skips headers exchanges because a routing key alone cannot select which queue receives the message.

The exporter records consumer details as `x-awilixify-rabbitmq-queue` and `x-awilixify-rabbitmq-pattern`. The message carries `x-awilixify-rabbitmq-message-type` instead of a `name` field. A `null` message type means the publisher should leave the AMQP `type` unset.

## Enable the browser UI

Install the optional peer with `npm install @asyncapi/react-component@^3.3.6`. Pass a `ui.send` callback when importing the module. For Fastify:

```ts
import { AsyncApiModule } from "@awilixify/asyncapi";
import type { FastifyReply } from "fastify";

const DocsModule = AsyncApiModule({
  info: { title: "Warehouse", version: "1.0.0" },
  ui: {
    config: { show: { sidebar: true, schemas: false } },
    send: (reply: FastifyReply, { contentType, body }) =>
      reply.type(contentType).send(body),
  },
});
```

The HTTP integration supplies the callback's reply as the second controller argument. The module serves `/asyncapi-docs` and its assets locally, and the browser reads `/asyncapi.json`. The optional `ui.config` passes typed, JSON-serializable settings to the standalone renderer, including `markdown`, `examples`, and `ai`. React extensions and parser callbacks are not supported. Omit `ui` to serve only the JSON document; the renderer is not needed in that case.
