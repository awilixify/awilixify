import { type DIContext, overrideModule } from "awilixify";
import { type Mocked, vi } from "vitest";
import {
	type DistributedLockClient,
	DistributedLockModule,
	type LockEvent,
	type LockExecutionContext,
	type LockOptions,
	type OnOneInstanceOptions,
} from "../../index.js";
import { createAppFixture } from "./create-app.js";
import { createStore } from "./create-store.js";

function createMocks() {
	const context: LockExecutionContext = {
		key: "run",
		owner: "worker",
		fencingToken: 1,
		signal: new AbortController().signal,
	};
	const ownershipContext: LockExecutionContext = {
		...context,
		key: "owner",
		signal: new AbortController().signal,
	};

	const lockService = {
		async withLock<T>(
			_key: string,
			_options: LockOptions,
			work: (context: LockExecutionContext) => T | Promise<T>,
		): Promise<T> {
			return work(context);
		},
		beforeShutdown: vi.fn(async () => {}),
	};
	vi.spyOn(lockService, "withLock");

	const ownershipService = {
		async runOnOneInstance<T>(
			_options: OnOneInstanceOptions,
			work: (context: LockExecutionContext) => T | Promise<T>,
		): Promise<T> {
			return work(ownershipContext);
		},
		beforeShutdown: vi.fn<() => void>(),
	};
	vi.spyOn(ownershipService, "runOnOneInstance");

	const registration = {
		start: vi.fn<() => void>(),
		stop: vi.fn(async () => {}),
	};
	const electionService = {
		register: vi.fn(() => registration),
		registerOnStartup: vi.fn<() => void>(),
		afterInit: vi.fn<() => void>(),
		beforeShutdown: vi.fn(async () => {}),
	};

	const lockContext = {
		current: undefined as LockExecutionContext | undefined,
		fencingToken: undefined,
		signal: undefined,
		run<T>(_context: LockExecutionContext, work: () => T): T {
			return work();
		},
	};

	const unsubscribe = vi.fn<() => void>();
	const events = {
		subscribe: vi.fn(() => unsubscribe),
		publish: vi.fn<(event: LockEvent) => void>(),
		onShutdown: vi.fn<() => void>(),
	};

	return {
		context,
		ownershipContext,
		lockService,
		ownershipService,
		electionService,
		registration,
		lockContext,
		events,
		unsubscribe,
	};
}

type LockMocks = ReturnType<typeof createMocks>;
type ProviderOverrides = NonNullable<
	Parameters<
		typeof overrideModule<ReturnType<typeof DistributedLockModule>>
	>[1]["providers"]
>;
type LockFixture = Omit<LockMocks, "lockService" | "ownershipService"> & {
	app: ReturnType<typeof DIContext.create>;
	moduleScope: ReturnType<typeof DIContext.create>["scope"];
	client: DistributedLockClient;
	lockService: Mocked<LockMocks["lockService"]>;
	ownershipService: Mocked<LockMocks["ownershipService"]>;
};
type FixtureOptions = {
	controllers?: (new () => object)[];
	appProviders?: Record<string, new () => object>;
	providers?: (mocks: LockMocks) => ProviderOverrides;
};

export function createLockFixture(): {
	setup: (options?: FixtureOptions) => Promise<LockFixture>;
	closeApps: () => Promise<void>;
} {
	const { app: createApp, closeApps } = createAppFixture();

	async function setup({
		controllers = [],
		appProviders,
		providers,
	}: FixtureOptions = {}): Promise<LockFixture> {
		const mocks = createMocks();
		const overrides = providers?.(mocks);
		const locks = DistributedLockModule({
			store: createStore(),
			storeTimeoutMs: 100,
		});

		const app = createApp(
			{
				name: "DistributedLockTest",
				imports: [locks],
				controllers,
				providers: appProviders,
			},
			{
				moduleOverrides: [
					overrideModule(locks, {
						providers: {
							distributedLockService: mocks.lockService,
							instanceOwnershipService: mocks.ownershipService,
							leaderElectionService: mocks.electionService,
							lockContext: mocks.lockContext,
							lockEvents: mocks.events,
							...overrides,
						},
					}),
				],
			},
		);

		await app.init();

		const moduleScope = app.importedScopes.get(locks.name)?.scope;

		if (!moduleScope) throw new Error("Lock module scope was not registered");

		return {
			...mocks,
			app,
			moduleScope,
			client: app.scope.resolve<DistributedLockClient>("distributedLock"),
			lockService: vi.mocked(mocks.lockService),
			ownershipService: vi.mocked(mocks.ownershipService),
		};
	}

	return { setup, closeApps };
}
