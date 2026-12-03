import { AsyncLocalStorage } from "node:async_hooks";

export interface LockExecutionContext {
	readonly key: string;
	readonly owner: string;
	readonly fencingToken: number;
	/** Aborts on caller cancellation, lease loss, shutdown, or callback completion. */
	readonly signal: AbortSignal;
}

export class LockContext {
	private readonly storage = new AsyncLocalStorage<LockExecutionContext>();

	get current(): LockExecutionContext | undefined {
		return this.storage.getStore();
	}

	get fencingToken(): number | undefined {
		return this.current?.fencingToken;
	}

	get signal(): AbortSignal | undefined {
		return this.current?.signal;
	}

	run<T>(context: LockExecutionContext, work: () => T): T {
		return this.storage.run(context, work);
	}
}
