# @awilixify/emittery

Module-scoped events for Awilixify, powered by Emittery. Supports typed payloads and listener errors, optional validation, and shutdown draining.

## Install

```sh
npm install @awilixify/emittery awilixify awilix
```

## Usage

Create one factory per event bus and share it between feature modules:

```ts
// events.ts
import { createEventEmitterModuleFactory, Event } from "@awilixify/emittery";

export const EventsModule = createEventEmitterModuleFactory();

export class OrderCreated extends Event<{ id: string }> {}
```

Configure each feature's allowed events in its module file:

```ts
// orders.module.ts
import { createModule, type ModuleDef } from "awilixify";
import { onEvent } from "@awilixify/emittery";
import { EventsModule, OrderCreated } from "./events.js";

const events = EventsModule({
  emittable: { OrderCreated },
  listeners: [OrderCreated],
});

type Def = ModuleDef<{ imports: [typeof events] }>;

class OrdersController {
  constructor(private readonly eventEmitter: Def["deps"]["eventEmitter"]) {}

  async publish(id: string) {
    await this.eventEmitter.emit(
      new this.eventEmitter.events.OrderCreated({ id }),
    );
  }

  @onEvent(OrderCreated)
  onOrderCreated(payload: OrderCreated["payload"]) {
    console.log(payload.id);
  }
}

export const OrdersModule = createModule<Def>({
  name: "OrdersModule",
  imports: [events],
  controllers: [OrdersController],
});
```

Decorated listeners are discovered on controllers. Event constructor identity determines routing, not class names. Listeners may be synchronous or asynchronous; emission waits for all listeners to settle.

## Errors and validation

`emit()` rejects on failure. `emitWithResult()` returns an Awilixify `Result` instead; check its `ok` flag. Listener failures are grouped in `EventListenerErrors`, whose `.errors` contains all failures. Declare listener error types with `Event<Payload, ListenerError>`.

Validation is disabled by default. Supply `validate(EventType, payload)` in the factory options, returning an application error or `undefined` for success. For application-owned static schema metadata and typed validation errors, use:

```ts
createEventEmitterModuleFactory<typeof AppEvent, ValidationError>({ validate });
```

Validation errors are returned directly, separate from listener aggregates. Returned errors are type-checked; unexpected thrown errors cannot be tracked by TypeScript.

## Type-safe validation with TypeBox

Install TypeBox in your application. The wrapper has no validation-library dependency:

```sh
npm install @sinclair/typebox
```

Use an application-side helper to infer each payload from its schema, without repeating `Static<typeof schema>`:

```ts
import { type Static, type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { createEventEmitterModuleFactory, Event } from "@awilixify/emittery";

abstract class AppEvent<TPayload, TError extends Error = Error>
  extends Event<TPayload, TError> {
  static validationSchema?: TSchema;
}

function eventWithSchema<T extends TSchema>(schema: T) {
  abstract class SchemaEvent<TError extends Error = Error>
    extends AppEvent<Static<T>, TError> {
    static readonly validationSchema = schema;
  }
  return SchemaEvent;
}

class ValidationError extends Error {
  readonly code = "invalid_event_payload";
}

export const EventsModule = createEventEmitterModuleFactory<
  typeof AppEvent,
  ValidationError
>({
  validate(EventType, payload) {
    const schema = EventType.validationSchema;
    if (schema && !Value.Check(schema, payload)) {
      return new ValidationError("Invalid event payload");
    }
    return undefined;
  },
});

// Payload inferred as { id: number }.
export class OrderCreated extends eventWithSchema(
  Type.Object({ id: Type.Number() }),
) {}
```

For custom listener errors, use `extends eventWithSchema(schema)<OrderError>`. Events without a schema can extend `AppEvent<Payload>` directly and skip validation.

## Shutdown

The internal root module is imported automatically. By default, `beforeShutdown` drains pending emissions, including follow-up events started by listeners. Stop producers first and keep listener dependencies available until draining finishes. There is no built-in timeout.

Set `drainOnShutdown: false` in factory options to skip waiting. `onShutdown` always clears subscriptions; it does not cancel running handlers.
