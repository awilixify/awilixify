# @awilixify/distributed-lock

Lease-based locks, instance ownership, and leader election for Awilixify.

## Setup

Requires Node.js 22+ and Awilixify 3.5.1+. Redis is optional; other backends implement `LockStore`.

```sh
npm install @awilixify/distributed-lock awilixify ioredis
```

```ts
import { DistributedLockModule, RedisLockStore } from "@awilixify/distributed-lock";
import { DIContext } from "awilixify";
import { Redis } from "ioredis";

const redis = new Redis({
  enableOfflineQueue: false,
  maxRetriesPerRequest: 0,
  commandTimeout: 1_000,
});

const app = DIContext.create({
  name: "App",
  imports: [DistributedLockModule({
    store: new RedisLockStore(redis),
    storeTimeoutMs: 5_000, // Default: 10,000 ms per acquire, renew, or release.
  })],
  providers: { /* application services */ },
});

await app.init();
```

The module exports the `distributedLock` provider, lock interceptor, and event/election initializers. Import it into the module containing your decorated services or controllers.

## Decorators

### `@DistributedLock(options)`

Prevents concurrent execution for the same key across replicas. Acquires before each call, renews while work runs, and releases afterward. Use for per-resource updates or jobs that must not overlap.

```ts
import { DistributedLock } from "@awilixify/distributed-lock";

class ReportService {
  @DistributedLock({ key: (id: string) => `report:${id}`, leaseMs: 30_000 })
  async generate(id: string): Promise<string | undefined> {
    // Generate the report under an execution lock.
    return id;
  }
}
```

Contention skips the call and returns `undefined`. Value-returning methods must declare a return type including `undefined`; `void` and `Promise<void>` need no change. Original arguments are unchanged.

### `@OnOneInstance(options)`

Keeps a stable job key owned by one replica between calls. The first invocation acquires ownership; renewal continues while idle. Other replicas skip. After lease expiry, another replica can acquire on its next invocation. Use when every replica runs the same scheduler.

```ts
import { DistributedLock, OnOneInstance } from "@awilixify/distributed-lock";

class StockJob {
  @OnOneInstance({ key: "stock:reconcile", leaseMs: 30_000 })
  @DistributedLock({ key: () => "stock:reconcile", leaseMs: 30_000 })
  async reconcile() {
    // Your scheduler calls this on every replica.
  }
}
```

Ownership alone allows overlapping calls on the owner. Add `@DistributedLock()` to prevent overlap; either decorator order works. Their backend namespaces are separate. Returning or throwing does not release instance ownership. Return-type rules match `@DistributedLock()`.

Use stable, bounded job keys, not per-request keys. There is no background election or missed-tick replay.

### `@LeaderElection(options)`

Elects one replica for a continuous responsibility, such as a feed connection. Competition starts after application initialization and retries in the background.

```ts
import { LeaderElection, type LockExecutionContext } from "@awilixify/distributed-lock";

class FeedController {
  @LeaderElection({ key: "external-feed", leaseMs: 30_000 })
  async lead({ signal }: LockExecutionContext) {
    // Run the feed until signal aborts. Return its promise to drain it on shutdown.
  }
}
```

The method runs once per acquisition and receives the leadership context. Returning does not release leadership. Throwing or rejecting causes step-down and a later retry. Lease loss aborts the signal and resumes competition.

Register this class under `controllers`, preferably as a singleton:

```ts
controllers: [{ useClass: FeedController, lifetime: "SINGLETON" }]
```

One election per key is allowed in each lock module. Do not combine this decorator with lock or event decorators on the same method.

### `@OnLockEvent(type)`

Observes lock events. Register the class under `controllers`, as with leader election.

```ts
import { OnLockEvent, type LockLostEvent } from "@awilixify/distributed-lock";

class LockAlerts {
  @OnLockEvent("lock-lost")
  onLost(event: LockLostEvent) {
    console.error(event.key, event.error);
  }
}
```

Accepts one event type or a non-empty array. For multiple types, annotate the argument with their payload union. Do not combine with locking or election on the same method.

## Client API

Inject `DistributedLockClient` through the `distributedLock` provider, or resolve it from the importing module:

```ts
import { DistributedLockClient } from "@awilixify/distributed-lock";

const distributedLock = app.scope.resolve<DistributedLockClient>("distributedLock");

const result = await distributedLock.withLock(
  { key: "report:42", leaseMs: 30_000 },
  async ({ signal, fencingToken }) => {
    // Pass signal to I/O and fencingToken to protected writes.
    return "report-ready";
  },
);

if (result.executed) console.log(result.value);
else console.log(result.reason);
```

- `withLock(options, work, metadata?)` takes an execution lock. Add `instanceOwnership: { key, leaseMs, ... }` to restrict execution to the owning replica too.
- `runOnOneInstance(options, work, metadata?)` retains instance ownership between calls without an execution lock.
- Both accept sync or async work and return `Promise<LockResult<T>>`, either `{ executed: true, value }` or `{ executed: false, reason }`.
- Skip reasons are `"ownership-unavailable"`, `"run-lock-unavailable"`, and `"shutdown"`. Callback errors, backend failures, and caller cancellation reject rather than skip.
- Optional `metadata` supplies `moduleName` and `methodName` for skip events and logs. Decorators supply these automatically.

### Programmatic elections

```ts
const election = distributedLock.registerElection(
  { key: "external-feed", leaseMs: 30_000 },
  async ({ signal }) => {
    // Run the feed until signal aborts.
  },
);

election.start(); // Starts background competition without waiting for leadership.
await election.stop(); // Aborts leadership, drains the hook, and releases the lease.
```

`registerElection()` reserves the key but does not start competition. `start()` and `stop()` are idempotent. Stopping permanently disables the handle; the key can be registered again afterward. Do not await a registration's own `stop()` inside its acquired hook.

### Context and cancellation

`distributedLock.context` returns the current `LockExecutionContext`, or `undefined` outside locked work. Context follows async calls and contains `key`, `owner`, `fencingToken`, and `signal`. Programmatic callbacks receive it directly; decorated methods can read it through the injected client.

The signal aborts on lease loss, shutdown, caller cancellation, or callback completion. Cancellation is cooperative, not forced termination. Renewal continues while cancelled callbacks drain, subject to lease loss and `maxHoldMs`.

Pass a caller signal as `withLock({ ..., signal })`. A decorator instead resolves it from method arguments:

```ts
@DistributedLock({
  key: (id: string, _signal?: AbortSignal) => `report:${id}`,
  signal: (_id: string, signal?: AbortSignal) => signal,
  leaseMs: 30_000,
})
async generate(id: string, signal?: AbortSignal): Promise<void> {
  // Use this.distributedLock.context?.signal for I/O inside the method.
}
```

### Events

```ts
const unsubscribe = distributedLock.events.subscribe("lock-lost", (event) => {
  console.error(event.key, event.error.detectedBy);
});

// Or subscribe(listener) to receive every event.
unsubscribe();
```

| Event | Payload beyond `type` |
| --- | --- |
| `lock-lost` | `key`, `namespace`, `owner`, `fencingToken`, `error: LockLostError` |
| `invocation-skipped` | `key`, `reason`, optional `moduleName` and `methodName` |
| `ownership-acquired` | `key`, `owner`, `fencingToken`, `source` |
| `ownership-lost` | Same ownership fields plus `reason`: `shutdown`, `lease-lost`, `startup-failed`, or `stopped` |

`source` is `"on-one-instance"` or `"leader-election"`. Events are scoped to the lock module. Listeners are observers, not cleanup hooks: returned promises are not awaited, and failures are logged without interrupting locking. Skips also log to `console.debug`.

## Options

All durations are milliseconds. Keys must be non-empty strings.

| Option | Execution locks | Instance ownership / elections |
| --- | --- | --- |
| `key` | Argument-based function for the decorator; string for `withLock` | Stable string |
| `leaseMs` | Required safe integer greater than 1 | Same |
| `renewalIntervalMs` | Defaults to `floor(leaseMs / 3)`, bounded to Node's timer range | Same; also the election retry interval |
| `storeTimeoutMs` | Per-store-call timeout, inherited from the module, default `10_000` | Same |
| `maxPollAttempts` | Total acquisition attempts, default `1`; accepts `Infinity` | Not available; ownership tries once per invocation |
| `pollIntervalMs` | Default `1_000`; fixed delay or `(retryIndex) => delay`, starting at index `0` | Not available |
| `maxHoldMs` | Optional ownership cap, at least `leaseMs`; not a callback timeout | Not available |
| `signal` | Caller signal for `withLock`; argument resolver for the decorator | Not available directly |
| `minOwnershipMsAfterInvocation` | Only through nested `instanceOwnership` | Ownership only, default `1_000`; unavailable for elections |

Renewal intervals must be positive and shorter than the lease. Store timeouts and polling delays must be positive safe integers within Node's timer limit. Ownership shutdown retention must be a non-negative safe integer within that limit; `0` disables it.

`minOwnershipMsAfterInvocation` retains ownership during graceful shutdown until at least that long after the latest invocation started. It reduces duplicate ticks during handover, not crashes.

## Stores and safety

`RedisLockStore(client)` accepts an ioredis-compatible `RedisLockClient` with `eval()`. No driver is bundled, and the adapter does not manage connections. Configure driver timeouts too; `storeTimeoutMs` bounds waiting but cannot cancel backend commands.

For another backend, implement `LockStore`:

```ts
interface LockStore {
  acquire(key: string, owner: string, leaseMs: number): Promise<LockAcquireResult>;
  renew(key: string, owner: string, leaseMs: number): Promise<boolean>;
  release(key: string, owner: string): Promise<boolean>;
}
```

Acquisition must atomically claim an absent or expired lease and return `{ acquired: true, fencingToken }`, or `{ acquired: false }` for contention. Tokens must be positive safe integers that increase per key and never reset. Renewal extends only an unexpired matching owner's lease. Release removes only a matching owner's lease. Reject backend errors.

Leases do not guarantee exactly-once execution or stop stale work. Make side effects idempotent and enforce fencing tokens atomically at the protected resource. Signals alone cannot prevent stale writes.

The Redis adapter requires standalone Redis. Keep `distributed-lock:fencing-token` persistent, never delete or reset it, and use `maxmemory-policy noeviction`. Failover or restoring old snapshots must not roll back the counter; otherwise fencing safety is lost. The adapter's multi-key script is not Redis Cluster compatible across hash slots.

### Errors

| Export | Meaning |
| --- | --- |
| `LockLostError` | Signal abort reason after renewal failure or deadline expiry; exposes `key`, `detectedBy`, and optional `cause`. |
| `LockStoreTimeoutError` | Store call timed out; exposes backend `key`, `method`, and `timeoutMs`. |
| `LockShutdownError` | Shutdown abort reason; election registration/start during shutdown also throws it. |
| `LockNotAcquiredError` | Acquisition exhausted attempts; exposes `key` and `maxPollAttempts`. Public client calls convert pre-work contention to skipped results. |

Acquisition failures reject. Lease loss aborts the signal but does not force the callback to reject. Release failures reject and can replace a callback error.

## Shutdown

Call `await app.close()` or enable signal handling with `app.enableShutdownHooks()`.

Shutdown skips new invocations, aborts active signals, drains callbacks, and releases leases. Renewal continues while callbacks drain. Work that ignores cancellation can block shutdown indefinitely.

Close Redis or other store clients in Awilixify's later `onShutdown` phase, not `beforeShutdown`, so lock cleanup can finish first.
