import type { ModuleDef } from "awilixify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onMessage } from "../index.js";
import * as ERRORS from "../lib/errors.js";
import type { MessagingRegistry } from "../lib/messaging-registry.js";
import type { MicroservicesOptions } from "../lib/microservices.module.js";
import { createAppFixture } from "./helpers/create-app.js";
import {
	createMessagingFixture,
	OrderCreated,
} from "./helpers/microservices-fixture.js";

const { app, closeApps } = createAppFixture();

afterEach(closeApps);

function createShutdownFixture(
	options: Pick<
		MicroservicesOptions,
		"gracefulShutdown" | "gracefulTimeout"
	> = {},
) {
	const {
		adapter: { adapter },
		MicroservicesModule,
	} = createMessagingFixture(undefined, options);

	const feature = MicroservicesModule({
		publishable: { OrderCreated },
		consumable: [OrderCreated],
	});
	const application = app({ imports: [feature] });
	const featureScope = application.importedScopes.get(feature.name)!;
	const registry =
		featureScope.scope.resolve<MessagingRegistry>("messagingRegistry");

	return { adapter, application, registry };
}

describe("registry shutdown", () => {
	it("waits for adapter.stop before closing, allowing publishing but rejecting subscriptions while draining", async () => {
		const { adapter, application, registry } = createShutdownFixture();

		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		vi.mocked(adapter.stop).mockReturnValue(gate);

		await application.init();

		const closing = application.close();

		try {
			await vi.waitFor(() => expect(adapter.stop).toHaveBeenCalledOnce());
			await expect(
				registry.subscribe({
					kind: "messages",
					messages: [OrderCreated],
					options: { queueName: "late" },
					handler: () => {},
				}),
			).rejects.toThrow(ERRORS.MessagingNotRunningError);
			// Publishing stays available while draining so in-flight handlers can finish.
			await registry.publish(new OrderCreated({ id: "last" }), {});

			expect(adapter.close).not.toHaveBeenCalled();
		} finally {
			release();
			await closing;
		}

		expect(adapter.publish).toHaveBeenCalledExactlyOnceWith(
			OrderCreated.binding,
			{ id: "last" },
			{},
		);
		expect(adapter.subscribe).not.toHaveBeenCalled();
		expect(adapter.close).toHaveBeenCalledOnce();
		expect(() =>
			registry.publish(new OrderCreated({ id: "closed" }), {}),
		).toThrow(ERRORS.MessagingNotRunningError);

		await expect(
			registry.subscribe({
				kind: "messages",
				messages: [OrderCreated],
				options: { queueName: "closed" },
				handler: () => {},
			}),
		).rejects.toThrow(ERRORS.MessagingNotRunningError);
	});

	it.each(["resolved", "rejected"])(
		"waits for a pending publication to be %s before closing",
		async (outcome) => {
			const { adapter, application, registry } = createShutdownFixture();

			let resolve!: () => void;
			let reject!: (error: Error) => void;
			const error = new Error("publish failed");
			vi.mocked(adapter.publish).mockReturnValue(
				new Promise<void>((res, rej) => {
					resolve = res;
					reject = rej;
				}),
			);

			await application.init();

			const publishing = registry.publish(
				new OrderCreated({ id: "pending" }),
				{},
			);
			const publication =
				outcome === "resolved"
					? expect(publishing).resolves.toBeUndefined()
					: expect(publishing).rejects.toBe(error);

			const closing = application.close();

			try {
				await vi.waitFor(() => expect(adapter.stop).toHaveBeenCalledOnce());
				expect(adapter.close).not.toHaveBeenCalled();
			} finally {
				if (outcome === "resolved") resolve();
				else reject(error);

				await publication;
				await closing;
			}

			expect(adapter.close).toHaveBeenCalledOnce();
		},
	);

	it("stops and closes the shared registry when adapter.subscribe throws, without closing again on app shutdown", async () => {
		const { adapter, application, registry } = createShutdownFixture();

		const error = new Error("invalid consumer configuration");
		vi.mocked(adapter.subscribe).mockImplementation(() => {
			throw error;
		});

		await application.init();

		await expect(
			registry.subscribe({
				kind: "messages",
				messages: [OrderCreated],
				options: { queueName: "billing" },
				handler: () => {},
			}),
		).rejects.toBe(error);

		expect(adapter.stop).toHaveBeenCalledOnce();
		expect(adapter.close).toHaveBeenCalledOnce();
		await application.close();
		expect(adapter.stop).toHaveBeenCalledOnce();
		expect(adapter.close).toHaveBeenCalledOnce();
	});

	it("rejects shutdown when adapter.close fails and leaves the registry closed", async () => {
		const { adapter, application, registry } = createShutdownFixture();

		const error = new Error("close failed");
		vi.mocked(adapter.close).mockRejectedValue(error);

		await application.init();

		await expect(application.close()).rejects.toMatchObject({
			name: "AggregateError",
			errors: expect.arrayContaining([error]),
		});
		expect(adapter.stop).toHaveBeenCalledOnce();
		expect(adapter.close).toHaveBeenCalledOnce();
		expect(() =>
			registry.publish(new OrderCreated({ id: "closed" }), {}),
		).toThrow(ERRORS.MessagingNotRunningError);
	});

	it("closes resources and rejects shutdown when adapter.stop fails", async () => {
		const { adapter, application, registry } = createShutdownFixture();

		const error = new Error("stop failed");
		vi.mocked(adapter.stop).mockRejectedValue(error);

		await application.init();

		await expect(application.close()).rejects.toMatchObject({
			name: "AggregateError",
			errors: expect.arrayContaining([error]),
		});
		expect(adapter.stop).toHaveBeenCalledOnce();
		expect(adapter.close).toHaveBeenCalledOnce();
		expect(() =>
			registry.publish(new OrderCreated({ id: "closed" }), {}),
		).toThrow(ERRORS.MessagingNotRunningError);
	});
});

describe("registry shutdown policy", () => {
	it("defaults graceful shutdown to a 10-second deadline in the factory", async () => {
		vi.useFakeTimers();
		const { adapter, application } = createShutdownFixture();

		let finish!: () => void;
		vi.mocked(adapter.stop).mockReturnValue(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		try {
			await application.init();
			const stopping = application.close();
			const rejection = expect(stopping).rejects.toMatchObject({
				name: "AggregateError",
				errors: expect.arrayContaining([
					expect.any(ERRORS.MessagingGracefulShutdownTimeoutError),
				]),
			});
			await vi.advanceTimersByTimeAsync(9_999);
			expect(adapter.close).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await rejection;
			expect(adapter.stop).toHaveBeenCalledOnce();
			expect(adapter.close).toHaveBeenCalledOnce();
		} finally {
			finish();
			vi.useRealTimers();
		}
	});

	it("closes immediately without draining when graceful shutdown is disabled", async () => {
		const { adapter, application, registry } = createShutdownFixture({
			gracefulShutdown: false,
		});

		let finish!: () => void;
		vi.mocked(adapter.publish).mockReturnValue(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);

		await application.init();

		const publishing = registry.publish(
			new OrderCreated({ id: "pending" }),
			{},
		);

		try {
			await application.close();

			expect(adapter.stop).not.toHaveBeenCalled();
			expect(adapter.close).toHaveBeenCalledOnce();
			expect(() =>
				registry.publish(new OrderCreated({ id: "closed" }), {}),
			).toThrow(ERRORS.MessagingNotRunningError);
		} finally {
			finish();
			await publishing;
		}
	});

	it("shares one deadline between adapter drain and pending publications", async () => {
		vi.useFakeTimers();
		const { adapter, application, registry } = createShutdownFixture({
			gracefulTimeout: 100,
		});

		let finishHandlers!: () => void;
		let finishPublication!: () => void;
		vi.mocked(adapter.stop).mockReturnValue(
			new Promise<void>((resolve) => {
				finishHandlers = resolve;
			}),
		);
		vi.mocked(adapter.publish).mockReturnValue(
			new Promise<void>((resolve) => {
				finishPublication = resolve;
			}),
		);

		await application.init();

		void registry.publish(new OrderCreated({ id: "1" }), {});

		try {
			const rejection = expect(application.close()).rejects.toMatchObject({
				name: "AggregateError",
				errors: expect.arrayContaining([
					expect.any(ERRORS.MessagingGracefulShutdownTimeoutError),
				]),
			});
			await vi.advanceTimersByTimeAsync(60);
			finishHandlers();
			await vi.advanceTimersByTimeAsync(39);
			expect(adapter.close).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(1);
			await rejection;
			expect(adapter.close).toHaveBeenCalledOnce();
		} finally {
			finishHandlers();
			finishPublication();
			vi.useRealTimers();
		}
	});
});

describe("registry startup", () => {
	it("does not wait for adapter readiness by default", async () => {
		const {
			adapter: { adapter },
			MicroservicesModule,
		} = createMessagingFixture();
		const application = app({
			imports: [MicroservicesModule({ publishable: {}, consumable: [] })],
		});

		await application.init();

		expect(adapter.ready).not.toHaveBeenCalled();
	});

	it("waits for readiness after onInit subscriptions and decorated consumers are registered", async () => {
		const {
			adapter: { adapter },
			MicroservicesModule,
		} = createMessagingFixture(undefined, {
			waitForReady: true,
		});

		let finish!: () => void;
		vi.mocked(adapter.ready!).mockReturnValue(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		const feature = MicroservicesModule({
			publishable: {},
			consumable: [OrderCreated],
		});
		type Deps = ModuleDef<{ imports: [typeof feature] }>["deps"];
		class Startup {
			constructor(private readonly rabbitMq: Deps["rabbitMq"]) {}
			async onInit() {
				await this.rabbitMq.subscribe(
					OrderCreated,
					{ queueName: "startup" },
					() => {},
				);
			}
		}
		class Consumer {
			@onMessage(OrderCreated, { queueName: "decorated" }) handle() {}
		}
		const application = app({
			imports: [feature],
			controllers: [Consumer],
			providers: { startup: { useClass: Startup, eager: true } },
		});
		let initialized = false;
		const initializing = application.init().then(() => {
			initialized = true;
		});

		try {
			await vi.waitFor(() => expect(adapter.ready).toHaveBeenCalledOnce());
			expect(adapter.subscribe).toHaveBeenCalledTimes(2);

			for (const order of vi.mocked(adapter.subscribe).mock
				.invocationCallOrder) {
				expect(order).toBeLessThan(
					vi.mocked(adapter.ready!).mock.invocationCallOrder[0]!,
				);
			}

			expect(initialized).toBe(false); // still waiting
		} finally {
			finish();
			await initializing;
		}
	});

	it.each([undefined, 25])(
		"closes resources on startup timeout %s",
		async (startupTimeout) => {
			vi.useFakeTimers();
			const {
				adapter: { adapter },
				MicroservicesModule,
			} = createMessagingFixture(undefined, {
				waitForReady: true,
				startupTimeout,
			});

			let finish!: () => void;
			vi.mocked(adapter.ready!).mockReturnValue(
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
			);

			const application = app({
				imports: [MicroservicesModule({ publishable: {}, consumable: [] })],
			});

			try {
				const rejection = expect(application.init()).rejects.toThrow(
					ERRORS.MessagingStartupTimeoutError,
				);
				await vi.advanceTimersByTimeAsync((startupTimeout ?? 10_000) - 1);
				expect(adapter.close).not.toHaveBeenCalled();
				await vi.advanceTimersByTimeAsync(1);
				await rejection;
				expect(adapter.close).toHaveBeenCalledOnce();
				expect(adapter.stop).not.toHaveBeenCalled();
			} finally {
				finish();
				vi.useRealTimers();
			}
		},
	);

	it("closes without draining when adapter readiness fails", async () => {
		const {
			adapter: { adapter },
			MicroservicesModule,
		} = createMessagingFixture(undefined, {
			waitForReady: true,
		});

		const error = new Error("queue conflict");
		vi.mocked(adapter.ready!).mockRejectedValue(error);

		const application = app({
			imports: [MicroservicesModule({ publishable: {}, consumable: [] })],
		});

		await expect(application.init()).rejects.toBe(error);

		expect(adapter.close).toHaveBeenCalledOnce();
		expect(adapter.stop).not.toHaveBeenCalled();
	});

	it("rejects readiness waiting for adapters without support", async () => {
		const {
			adapter: { adapter },
			MicroservicesModule,
		} = createMessagingFixture(undefined, {
			waitForReady: true,
		});

		delete adapter.ready;

		const application = app({
			imports: [MicroservicesModule({ publishable: {}, consumable: [] })],
		});

		await expect(application.init()).rejects.toThrow(
			ERRORS.AdapterReadinessUnsupportedError,
		);

		expect(adapter.close).toHaveBeenCalledOnce();
		expect(adapter.stop).not.toHaveBeenCalled();
	});
});
