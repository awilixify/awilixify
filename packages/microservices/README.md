# @awilixify/microservices

Typed messaging for Awilixify.

## Install

Requires Node.js 22 or newer.

```sh
npm install @awilixify/microservices awilixify amqp-connection-manager amqplib
```

## RabbitMQ

### Message contracts

Define an exchange and share its message classes between producers and consumers. Payloads are serialized as JSON.

```ts
import { defineRabbitExchange } from "@awilixify/microservices/rabbitmq";

export const OrdersExchange = defineRabbitExchange({
  name: "orders",
  type: "topic",
});

export class OrderCreated extends OrdersExchange.defineMessage({
  routingKey: "orders.created",
})<{ id: string }> {}

export class OrderCancelled extends OrdersExchange.defineMessage({
  routingKey: "orders.cancelled",
})<{ id: string; reason: string }> {}
```

### Publish and consume

```ts
import { DIContext, type ModuleDef } from "awilixify";
import {
  createMicroservicesModuleFactory,
  onMessage,
  type PayloadOf,
} from "@awilixify/microservices";
import { rabbitmq } from "@awilixify/microservices/rabbitmq";
import { OrderCreated, OrderCancelled } from "./contracts.js";

const RabbitMqModule = createMicroservicesModuleFactory({
  adapter: rabbitmq({
    urls: process.env.RABBITMQ_URL ?? "amqp://localhost:5672",
    onError: (error) => console.error(error),
  }),
  waitForReady: true,
  subscribeOptions: { prefetch: 8 },
});

const OrdersMessaging = RabbitMqModule({
  publishable: { OrderCreated, OrderCancelled },
  consumable: [OrderCreated, OrderCancelled],
});

type Deps = ModuleDef<{ imports: [typeof OrdersMessaging] }>["deps"];

class OrdersConsumer {
  @onMessage([OrderCreated, OrderCancelled], { queueName: "billing.orders" })
  async handle(payload: PayloadOf<typeof OrderCreated | typeof OrderCancelled>) {
    console.log(payload);
  }
}

const app = DIContext.create({
  name: "Billing",
  imports: [OrdersMessaging],
  controllers: [OrdersConsumer],
});
await app.init();

const rabbitMq = app.scope.resolve<Deps["rabbitMq"]>("rabbitMq");
await rabbitMq.publish(new OrderCreated({ id: "123" }));

// Call when the application shuts down.
await app.close();
```

Import `OrdersMessaging` into the Awilixify module containing your consumers and services. Services can inject `Deps["rabbitMq"]` through a constructor parameter named `rabbitMq`.

- `publishable` permits publishing those message classes. `consumable` permits subscribing to them. Use `{}` or `[]` for an unused direction.
- Use `@onMessage(OrderCreated, options)` for one contract, or an array for several contracts on one queue.
- Separate queues receive independent copies. Application instances using the same queue compete for deliveries. Within one integration, give separate handlers distinct queue names.
- `publishOptions` and `subscribeOptions` can supply factory or feature-module defaults. Per-call and per-subscription options override them. Options are shallowly merged. `queueName` and `pattern` must be set on individual subscriptions, not in defaults.
- For separate brokers, create separate factories and import their integrations into separate feature-module scopes. Set `clientKey` on the factory to change its default dependency name, or on a feature module to override that default for just that module.
- For a publish-only feature, set `exportInitializer: false` so importing it does not also wire `@onMessage` handlers. You can import several publish-only features into the same scope when they use distinct `clientKey` values.

### Message-owned queues

Declare a queue on the contract when publishers must provision it before any consumer starts:

```ts
export class OrderCreated extends OrdersExchange.defineMessage({
  routingKey: "orders.created",
  queue: "billing.orders",
})<{ id: string }> {}
```

Consumers then use `@onMessage(OrderCreated)` without a queue name. For custom topology, `queue` also accepts `{ name, options, bindingArguments }`.

A message-owned queue cannot be overridden through subscription options or defaults. Grouped contracts must all declare the same compatible queue, or all omit it. Omit the contract's queue when subscribers need independently named queues.

### Topic subscriptions

Message routing keys are concrete. Wildcards belong to subscriptions: `*` matches one word and `#` matches zero or more words.

```ts
import { onMessage, type PatternEvent } from "@awilixify/microservices";

class OrdersConsumer {
  @onMessage([OrderCreated, OrderCancelled], {
    queueName: "orders.events",
    pattern: "orders.#",
  })
  handle(event: PatternEvent<typeof OrderCreated | typeof OrderCancelled>) {
    if (!event.known) return; // Unknown payloads require validation before use.

    if (event.routingKey === "orders.cancelled") {
      console.log(event.payload.reason);
    }
  }
}
```

Declared contracts must share one topic exchange, and the pattern must match every declared routing key. Matching events without a declared contract have `known: false` and an `unknown` payload. Returning successfully acknowledges them too.

For raw exchange events without registered message contracts:

```ts
import { onRabbitExchange } from "@awilixify/microservices/rabbitmq";

class OrdersAudit {
  @onRabbitExchange(OrdersExchange, {
    queueName: "orders.audit",
    pattern: "orders.#",
  })
  handle(payload: unknown) {
    console.log(payload);
  }
}
```

Register this controller in a module with a RabbitMQ integration. Exchange subscriptions do not require entries in `consumable`.

### Programmatic subscriptions

Use the injected client's `subscribe()` in an `onInit()` hook. Callback types are inferred from the selected contract:

```ts
await this.rabbitMq.subscribe(
  OrderCreated,
  { queueName: "orders.dynamic" },
  async (payload, context) => {
    console.log(payload.id, context.message.fields.redelivered);
  },
);
```

Message arrays and topic patterns work the same way as decorators. Registration alone does not wait for broker readiness; use factory `waitForReady: true` for startup subscriptions.

### Delivery and lifecycle

- `publish()` waits for broker confirmation, not handler completion. Unroutable messages reject with `RabbitUnroutableMessageError` by default. `{ mandatory: false }` allows them to be discarded.
- Exchanges and queues are durable by default; published messages are persistent. A matching queue must exist to retain messages.
- Successful handlers acknowledge deliveries. Parsing, validation, and handler failures reject without requeue by default. Without broker dead-letter routing, rejected messages are discarded.
- `requeueOnError: true` requeues failures immediately and can cause retry loops. Delayed retries and dead-letter destinations must be configured in RabbitMQ.
- For manual acknowledgement, set `ackMode: "manual"` and use `context.channel.ack(context.message)` or `nack()`. Type the context as `RabbitContext` from the RabbitMQ entry point. Settle deliveries before the handler returns; handler failures are not automatically rejected in manual mode.
- TypeScript payload types do not validate incoming JSON. Set factory `validate(messageClass, payload)` to validate known contracts before handling. Throw to reject invalid payloads. Unknown pattern events and raw exchange events require validation in the handler.
- Connections and subscriptions recover after reconnects. Deliveries can repeat; keep handlers idempotent. The native connection is available as `rabbitMq.connection`; the integration owns closing it.
- `waitForReady` defaults to `false`. Enable it to wait for startup consumers during `app.init()`. `startupTimeout` defaults to 10 seconds.
- Adapter `publishTimeoutMs` defaults to 10 seconds; per-publication `timeout` overrides it. Disconnected publications buffer in memory, not durable storage.
- Factory `maxMessageSizeBytes` optionally limits encoded payload size. Oversized incoming messages are rejected without requeue.
- `app.close()` drains active handlers and publications before closing connections. Factory `gracefulTimeout` defaults to 10 seconds; `gracefulShutdown: false` closes immediately.

### TypeBox payload schemas

Install `@sinclair/typebox` in the app and import `messageWithSchema` from the optional TypeBox entry point. Pass the schema and the contract returned by the transport's `defineMessage`:

```ts
import { messageWithSchema } from "@awilixify/microservices/typebox";
import { Type } from "@sinclair/typebox";

export class OrderCreated extends messageWithSchema(
  Type.Object({ id: Type.String({ minLength: 1 }) }),
  OrdersExchange.defineMessage({ routingKey: "orders.created" }),
) {}
```

The helper infers `{ id: string }` and keeps the original schema on `OrderCreated.schema` for tools such as AsyncAPI. It does not validate data. To validate incoming messages, use the existing `validate` factory option with TypeBox's `Value.Check` and throw on failure.
