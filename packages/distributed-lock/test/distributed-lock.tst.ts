import type { ModuleDef } from "awilixify";
import type { Redis } from "ioredis";
import { describe, expect, test } from "tstyche";
import {
	DistributedLock,
	DistributedLockModule,
	type InvocationSkippedEvent,
	type LeaderElectionRegistration,
	type LockEvent,
	type LockExecutionContext,
	type LockLostEvent,
	type LockResult,
	type LockStore,
	OnLockEvent,
	OnOneInstance,
	type OwnershipAcquiredEvent,
	type OwnershipLostEvent,
	type RedisLockClient,
	type SkipReason,
} from "../index.js";

declare const store: LockStore;
const LocksModule = DistributedLockModule({ store });
type AppDeps = ModuleDef<{ imports: [typeof LocksModule] }>["deps"];
declare const client: AppDeps["distributedLock"];

declare function methodContext<Method extends (...args: any[]) => unknown>(
	method: Method,
): ClassMethodDecoratorContext<unknown, Method>;

describe("programmatic client", () => {
	test("infers callback contexts and narrows execution results", async () => {
		for (const run of [client.withLock, client.runOnOneInstance]) {
			const invocation = run(
				{ key: "report", leaseMs: 1_000 },
				async (context) => {
					expect(context).type.toBe<LockExecutionContext>();

					return { id: "report" };
				},
			);
			expect(invocation).type.toBe<Promise<LockResult<{ id: string }>>>();

			const result = await invocation;

			if (result.executed) {
				expect(result.value).type.toBe<{ id: string }>();
				expect<"reason">().type.not.toBeAssignableTo<keyof typeof result>();
			} else {
				expect(result.reason).type.toBe<SkipReason>();
				expect<"value">().type.not.toBeAssignableTo<keyof typeof result>();
			}

			const voidInvocation = run({ key: "report", leaseMs: 1_000 }, () => {});
			expect(voidInvocation).type.toBe<Promise<LockResult<void>>>();
		}
	});

	test("infers the acquired context and accepts async hooks", () => {
		const registration = client.registerElection(
			{ key: "feed", leaseMs: 1_000 },
			async (context) => {
				expect(context).type.toBe<LockExecutionContext>();
				return "started";
			},
		);
		expect(registration).type.toBe<LeaderElectionRegistration>();
	});
});

describe("lock events", () => {
	test("infers all-event and filtered subscription handlers", () => {
		const unsubscribe = client.events.subscribe((event) => {
			expect(event).type.toBe<LockEvent>();
		});
		expect(unsubscribe).type.toBe<() => void>();

		client.events.subscribe("lock-lost", (event) => {
			expect(event).type.toBe<LockLostEvent>();
		});
		client.events.subscribe("invocation-skipped", (event) => {
			expect(event).type.toBe<InvocationSkippedEvent>();
		});
		client.events.subscribe("ownership-acquired", (event) => {
			expect(event).type.toBe<OwnershipAcquiredEvent>();
		});
		client.events.subscribe("ownership-lost", (event) => {
			expect(event).type.toBe<OwnershipLostEvent>();
		});
	});

	test("types event listener decorators without changing handler signatures", () => {
		class Monitor {
			@OnLockEvent("lock-lost")
			async onLost(_event: LockLostEvent) {}

			onSkipped(_event: InvocationSkippedEvent) {}

			@OnLockEvent(["ownership-acquired", "ownership-lost"])
			onOwnership(_event: OwnershipAcquiredEvent | OwnershipLostEvent) {}
		}

		expect(Monitor.prototype.onOwnership).type.toBe<
			(event: OwnershipAcquiredEvent | OwnershipLostEvent) => void
		>();
		expect(Monitor.prototype.onLost).type.toBe<
			(event: LockLostEvent) => Promise<void>
		>();
		expect(OnLockEvent).type.not.toBeCallableWith([]);
		expect(
			OnLockEvent(["lock-lost", "ownership-lost"]),
		).type.not.toBeCallableWith(
			Monitor.prototype.onLost,
			methodContext(Monitor.prototype.onLost),
		);
		expect(OnLockEvent("lock-lost")).type.toBeCallableWith(
			Monitor.prototype.onLost,
			methodContext(Monitor.prototype.onLost),
		);
		expect(OnLockEvent("lock-lost")).type.not.toBeCallableWith(
			Monitor.prototype.onSkipped,
			methodContext(Monitor.prototype.onSkipped),
		);
	});
});

describe("lock decorators", () => {
	test("rejects key resolvers incompatible with the decorated method arguments", () => {
		class Job {
			run(id: string): string | undefined {
				return id;
			}
		}

		expect(
			DistributedLock({ key: (id: number) => `${id}`, leaseMs: 1_000 }),
		).type.not.toBeCallableWith(
			Job.prototype.run,
			methodContext(Job.prototype.run),
		);
	});

	test("accepts a signal resolver matching the decorated method arguments", () => {
		class _Job {
			@DistributedLock({
				key: (id: string, _signal?: AbortSignal) => id,
				signal: (_id: string, signal?: AbortSignal) => signal,
				leaseMs: 1_000,
			})
			async run(
				id: string,
				_signal?: AbortSignal,
			): Promise<string | undefined> {
				return id;
			}
		}

		const caller = new AbortController();
		expect(DistributedLock).type.not.toBeCallableWith({
			key: (id: string) => id,
			leaseMs: 1_000,
			signal: (_id: number) => caller.signal,
		});
	});

	test("requires method return types to allow skipped execution", () => {
		class Job {
			allowsUndefined(): string | undefined {
				return "done";
			}

			async allowsAsyncUndefined(): Promise<string | undefined> {
				return "done";
			}

			returnsVoid(): void {}

			async returnsAsyncVoid(): Promise<void> {}

			returnsString(): string {
				return "done";
			}

			async returnsAsyncString(): Promise<string> {
				return "done";
			}

			returnsNullableString(): string | null {
				return null;
			}
		}

		for (const decorate of [
			DistributedLock({ key: () => "job", leaseMs: 1_000 }),
			OnOneInstance({ key: "job", leaseMs: 1_000 }),
		]) {
			expect(decorate).type.toBeCallableWith(
				Job.prototype.allowsUndefined,
				methodContext(Job.prototype.allowsUndefined),
			);
			expect(decorate).type.toBeCallableWith(
				Job.prototype.allowsAsyncUndefined,
				methodContext(Job.prototype.allowsAsyncUndefined),
			);
			expect(decorate).type.toBeCallableWith(
				Job.prototype.returnsVoid,
				methodContext(Job.prototype.returnsVoid),
			);
			expect(decorate).type.toBeCallableWith(
				Job.prototype.returnsAsyncVoid,
				methodContext(Job.prototype.returnsAsyncVoid),
			);

			expect(decorate).type.not.toBeCallableWith(
				Job.prototype.returnsString,
				methodContext(Job.prototype.returnsString),
			);
			expect(decorate).type.not.toBeCallableWith(
				Job.prototype.returnsAsyncString,
				methodContext(Job.prototype.returnsAsyncString),
			);
			expect(decorate).type.not.toBeCallableWith(
				Job.prototype.returnsNullableString,
				methodContext(Job.prototype.returnsNullableString),
			);
		}
	});

	test("supports combining execution locks and instance ownership", () => {
		class _Job {
			@OnOneInstance({ key: "owner", leaseMs: 1_000 })
			@DistributedLock({ key: (id: string) => id, leaseMs: 1_000 })
			async run(id: string): Promise<string | undefined> {
				return id;
			}

			@DistributedLock({ key: (id: string) => id, leaseMs: 1_000 })
			@OnOneInstance({ key: "owner", leaseMs: 1_000 })
			async reverse(id: string): Promise<string | undefined> {
				return id;
			}
		}
	});
});

describe("Redis adapter", () => {
	test("accepts the native ioredis client", () => {
		expect<Redis>().type.toBeAssignableTo<RedisLockClient>();
	});
});
