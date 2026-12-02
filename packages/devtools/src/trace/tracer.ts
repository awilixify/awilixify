import path from "node:path";
import * as Awilix from "awilix";
import type {
	Tracer as ITracer,
	RecordSpanInput,
	WrapResolverInput,
} from "awilixify/devtools";
import type { Deps } from "../devtools.module.js";
import {
	DevtoolsTraceStore,
	type TraceCreationListenerInput,
} from "./store.js";

const DEFAULT_TRACE_HISTORY_FILE = ".awilixify-devtools/traces.json";

export class Tracer implements ITracer {
	private readonly traceStore: DevtoolsTraceStore;

	constructor(
		options: Deps["options"],
		graphCollector: Deps["graphCollector"],
	) {
		this.traceStore = new DevtoolsTraceStore(
			options.serviceName,
			resolveTraceHistoryFile(options.traceHistoryFile),
			(className, methodName) =>
				graphCollector.findEntrypoint(className, methodName),
			options.traceExcludePaths,
		);
	}

	getTraces() {
		return this.traceStore.getTraces();
	}

	// Streams finished traces to a subscriber (used by the SSE endpoint). Returns
	// an unsubscribe function.
	subscribe(
		listener: (trace: ReturnType<Tracer["getTraces"]>[number]) => void,
	) {
		return this.traceStore.subscribe(listener);
	}

	getTrace(traceId: string) {
		return this.traceStore.getTrace(traceId);
	}

	clearTraces() {
		this.traceStore.clearTraces();
	}

	deleteTrace(traceId: string) {
		return this.traceStore.deleteTrace(traceId);
	}

	recordSpan<T>(input: RecordSpanInput<T>): T | Promise<T> {
		return this.traceStore.recordSpan(input);
	}

	runInCurrentSpan<T>(callback: () => T | Promise<T>): T | Promise<T> {
		return this.traceStore.runInCurrentSpan(callback);
	}

	runInControllerTrace<T>(
		input: TraceCreationListenerInput<T>,
	): T | Promise<T> {
		return this.traceStore.runInControllerTrace(input);
	}

	wrapResolver(input: WrapResolverInput): ReturnType<ITracer["wrapResolver"]> {
		if (input.module.name === "DevtoolsModule") {
			return input.resolver;
		}

		return Awilix.createBuildResolver({
			...input.options,
			resolve: (container) =>
				this.createTracedInstance({
					...input,
					instance: input.resolver.resolve(container),
				}),
		});
	}

	private createTracedInstance<T>({
		className,
		instance,
		kind,
		module,
		moduleId,
		registrationKey,
	}: WrapResolverInput & {
		instance: T;
	}): T {
		if (!instance || typeof instance !== "object") {
			return instance;
		}

		const visited = new Set<PropertyKey>();
		for (
			let prototype: object | null = instance;
			prototype && prototype !== Object.prototype;
			prototype = Object.getPrototypeOf(prototype)
		) {
			for (const propertyKey of Reflect.ownKeys(prototype)) {
				if (visited.has(propertyKey)) continue;
				visited.add(propertyKey);
				if (propertyKey === "constructor") continue;
				if (kind === "prehandler" && propertyKey === "execute") continue;

				const descriptor = Object.getOwnPropertyDescriptor(
					prototype,
					propertyKey,
				);
				const value = descriptor?.value;
				if (typeof value !== "function" || isConstructor(value)) continue;

				const ownDescriptor = Object.getOwnPropertyDescriptor(
					instance,
					propertyKey,
				);
				if (
					ownDescriptor
						? !ownDescriptor.configurable && !ownDescriptor.writable
						: !Object.isExtensible(instance)
				)
					continue;

				// Instance wrappers keep internal calls traceable without changing this
				// or retrying application code after a private-member access error.
				Object.defineProperty(instance, propertyKey, {
					configurable: true,
					enumerable: descriptor?.enumerable ?? false,
					writable: true,
					...ownDescriptor,
					value: (...args: unknown[]) =>
						this.traceStore.recordSpan({
							kind,
							moduleId,
							moduleName: module.name,
							className,
							registrationKey,
							methodName: String(propertyKey),
							args,
							callback: () => value.apply(instance, args),
						}),
				});
			}
		}

		return instance;
	}
}

function resolveTraceHistoryFile(
	traceHistoryFile: string | false | undefined,
): string | null {
	if (traceHistoryFile === false) return null;

	return path.resolve(traceHistoryFile ?? DEFAULT_TRACE_HISTORY_FILE);
}

function isConstructor(value: { prototype?: unknown }): boolean {
	return Boolean(value.prototype && value.prototype.constructor === value);
}
