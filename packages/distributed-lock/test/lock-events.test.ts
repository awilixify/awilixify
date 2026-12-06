import { overrideModule } from "awilixify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	DistributedLock,
	type DistributedLockClient,
	DistributedLockModule,
	type LockEvent,
	LockLostError,
	type LockLostEvent,
	OnLockEvent,
	OnOneInstance,
	type OwnershipAcquiredEvent,
	type OwnershipLostEvent,
} from "../index.js";
import { LockEvents } from "../lib/events/lock-events.js";
import { createAppFixture } from "./helpers/create-app.js";
import { createStore } from "./helpers/create-store.js";

type ListenerClass = new (...args: any[]) => object;

const { app: createApp, closeApps } = createAppFixture();

function setup(listener: ListenerClass) {
	const store = createStore();
	const events = new LockEvents();
	const locks = DistributedLockModule({ store });

	const app = createApp(
		{
			name: "LockListenerTest",
			imports: [locks],
			controllers: [{ useClass: listener, lifetime: "SINGLETON" }],
		},
		{
			moduleOverrides: [
				overrideModule(locks, { providers: { lockEvents: events } }),
			],
		},
	);

	return {
		app,
		events,
		service: app.scope.resolve<DistributedLockClient>("distributedLock"),
	};
}

const lost: LockLostEvent = {
	type: "lock-lost",
	key: "resource",
	namespace: "distributed-lock",
	owner: "owner",
	fencingToken: 42,
	error: new LockLostError("resource", "deadline"),
};

beforeEach(() => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	await closeApps();
	expect(vi.getTimerCount()).toBe(0);
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("LockEvents", () => {
	it("notifies all-event listeners and filters typed subscriptions", () => {
		const events = new LockEvents();
		const all = vi.fn();
		const filtered = vi.fn();
		const skipped: LockEvent = {
			type: "invocation-skipped",
			key: "job",
			reason: "run-lock-unavailable",
		};
		events.subscribe(all);
		events.subscribe("lock-lost", filtered);

		events.publish(skipped);
		events.publish(lost);

		expect(all.mock.calls).toEqual([[skipped], [lost]]);
		expect(filtered).toHaveBeenCalledExactlyOnceWith(lost);
	});

	it.each([false, true])(
		"unsubscribes idempotently, filtered=%s",
		(filtered) => {
			const events = new LockEvents();
			const listener = vi.fn();
			const unsubscribe = filtered
				? events.subscribe("lock-lost", listener)
				: events.subscribe(listener);

			events.publish(lost);
			unsubscribe();
			unsubscribe();
			events.publish(lost);

			expect(listener).toHaveBeenCalledExactlyOnceWith(lost);
		},
	);

	it("clears all subscriptions on shutdown", () => {
		const events = new LockEvents();
		const listener = vi.fn();

		events.subscribe(listener);
		events.subscribe("lock-lost", listener);

		events.onShutdown();

		events.publish(lost);

		expect(listener).not.toHaveBeenCalled();
	});

	it("isolates synchronous and asynchronous listener failures", async () => {
		const events = new LockEvents();
		const syncError = new Error("sync");
		const asyncError = new Error("async");
		const healthy = vi.fn();

		events.subscribe(() => {
			throw syncError;
		});
		events.subscribe("lock-lost", async () => {
			throw asyncError;
		});
		events.subscribe(healthy);

		expect(() => events.publish(lost)).not.toThrow();
		await vi.advanceTimersByTimeAsync(0);

		expect(healthy).toHaveBeenCalledExactlyOnceWith(lost);
		expect(console.error).toHaveBeenCalledWith(
			"[DistributedLock] event listener failed",
			syncError,
		);
		expect(console.error).toHaveBeenCalledWith(
			"[DistributedLock] event listener failed",
			asyncError,
		);
	});

	it("prevents a listener from mutating the event received by later listeners", () => {
		const events = new LockEvents();
		const event = { ...lost };
		const healthy = vi.fn();

		events.subscribe((event) => {
			Object.assign(event, { key: "changed" });
		});
		events.subscribe(healthy);

		expect(() => events.publish(event)).not.toThrow();

		expect(Object.isFrozen(event)).toBe(true);
		expect(healthy).toHaveBeenCalledExactlyOnceWith(lost);
		expect(console.error).toHaveBeenCalledWith(
			"[DistributedLock] event listener failed",
			expect.any(TypeError),
		);
	});
});

describe("OnLockEvent", () => {
	it("rejects an empty event array", () => {
		expect(() => OnLockEvent([] as never)).toThrow(
			"OnLockEvent requires at least one event type",
		);
	});

	it("filters arrays and stacked decorators without duplicate subscriptions", async () => {
		const received: (OwnershipAcquiredEvent | OwnershipLostEvent)[] = [];

		class Monitor {
			@OnLockEvent([
				"ownership-acquired",
				"ownership-lost",
				"ownership-acquired",
			])
			@OnLockEvent("ownership-acquired")
			onOwnership(event: OwnershipAcquiredEvent | OwnershipLostEvent) {
				received.push(event);
			}
		}

		const { app, events } = setup(Monitor);

		await app.init();

		const acquired: OwnershipAcquiredEvent = {
			type: "ownership-acquired",
			source: "on-one-instance",
			key: "job",
			owner: "owner",
			fencingToken: 42,
		};
		const ended: OwnershipLostEvent = {
			...acquired,
			type: "ownership-lost",
			reason: "shutdown",
		};
		events.publish(lost);
		events.publish(acquired);
		events.publish(ended);
		await vi.advanceTimersByTimeAsync(0);
		expect(received).toEqual([acquired, ended]);
	});

	it("stops delivering events to decorated handlers after app shutdown", async () => {
		const handler = vi.fn();
		class Monitor {
			@OnLockEvent("lock-lost")
			onLost(event: LockLostEvent) {
				handler(event);
			}
		}
		const { app, events } = setup(Monitor);
		await app.init();

		events.publish(lost);
		await vi.advanceTimersByTimeAsync(0);
		expect(handler).toHaveBeenCalledExactlyOnceWith(lost);

		await app.close();
		events.publish(lost);
		await vi.advanceTimersByTimeAsync(0);
		expect(handler).toHaveBeenCalledOnce();
	});
});

describe("lock event handler decorator conflicts", () => {
	const invalidListeners = [
		class EventOutsideLock {
			@OnLockEvent("lock-lost")
			@DistributedLock({
				key: (_event: LockLostEvent) => "handler",
				leaseMs: 1_000,
			})
			onLost(_event: LockLostEvent) {}
		},
		class LockOutsideEvent {
			@DistributedLock({
				key: (_event: LockLostEvent) => "handler",
				leaseMs: 1_000,
			})
			@OnLockEvent("lock-lost")
			onLost(_event: LockLostEvent) {}
		},
		class EventOutsideOwnership {
			@OnLockEvent("lock-lost")
			@OnOneInstance({ key: "handler", leaseMs: 1_000 })
			onLost(_event: LockLostEvent) {}
		},
		class OwnershipOutsideEvent {
			@OnOneInstance({ key: "handler", leaseMs: 1_000 })
			@OnLockEvent("lock-lost")
			onLost(_event: LockLostEvent) {}
		},
	];

	it.each(
		invalidListeners.map((listener) => [listener.name, listener] as const),
	)(
		"rejects %s during initialization before subscribing",
		async (_name, listener) => {
			const { app, service } = setup(listener);

			const subscribe = vi.spyOn(service.events, "subscribe");

			await expect(app.init()).rejects.toThrow(
				"cannot use @DistributedLock() or @OnOneInstance()",
			);
			expect(subscribe).not.toHaveBeenCalled();
		},
	);
});
