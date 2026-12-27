import { randomUUID } from "node:crypto";
import type { BeforeShutdown, OnShutdown } from "awilixify";
import type Emittery from "emittery";
import type { AnyEventConstructor } from "./event-emitter.types.js";

export class EventBus implements BeforeShutdown, OnShutdown {
	readonly devtoolsMetadata = {
		transport: "emittery" as const,
		connectionId: randomUUID(),
		getConsumerId: this.getConsumerId.bind(this),
	};

	private readonly keys = new WeakMap<AnyEventConstructor, symbol>();
	private readonly consumerIds = new WeakMap<AnyEventConstructor, string>();
	private readonly pending = new Set<Promise<void>>();

	constructor(
		readonly emittery: Emittery,
		private readonly drainOnShutdown: boolean,
	) {}

	getEventKey(eventClass: AnyEventConstructor): symbol {
		const existing = this.keys.get(eventClass);

		if (existing) return existing;

		// Constructor identity, not its name, distinguishes events within this bus.
		const key = Symbol(eventClass.name || "Event");
		this.keys.set(eventClass, key);

		return key;
	}

	getConsumerId(eventClass: AnyEventConstructor): string {
		const existing = this.consumerIds.get(eventClass);

		if (existing) return existing;

		const id = JSON.stringify([
			this.devtoolsMetadata.transport,
			this.devtoolsMetadata.connectionId,
			randomUUID(),
		]);

		this.consumerIds.set(eventClass, id);

		return id;
	}

	emit(eventClass: AnyEventConstructor, payload: unknown): Promise<void> {
		const emission = this.emittery.emit(this.getEventKey(eventClass), payload);
		this.pending.add(emission);

		emission.then(
			() => this.pending.delete(emission),
			() => this.pending.delete(emission),
		);

		return emission;
	}

	async beforeShutdown(): Promise<void> {
		if (!this.drainOnShutdown) return;

		// Producers must stop first, while listener dependencies remain available.
		// Repeat because running listeners can start additional emissions.
		while (this.pending.size > 0) {
			await Promise.allSettled([...this.pending]);
		}
	}

	onShutdown(): void {
		this.emittery.clearListeners();
	}
}
