import {
	Initializer,
	type InitializerContext,
	type MetadataInitializerContext,
} from "awilixify";
import type { ConsumerMetadata } from "awilixify/devtools";
import type { Deps } from "./event-emitter.module.js";
import { ON_EVENT_METADATA_TOKEN } from "./on-event.decorator.js";

type EventToken = typeof ON_EVENT_METADATA_TOKEN;

export class EventListenerInitializer extends Initializer<EventToken> {
	public readonly token = ON_EVENT_METADATA_TOKEN;

	constructor(
		private readonly eventBus: Deps["eventBus"],
		private readonly listenableEvents: Deps["listenableEvents"],
	) {
		super();
	}

	describeConsumers(
		context: MetadataInitializerContext<EventToken>,
	): readonly ConsumerMetadata[] {
		return [
			{
				id: this.eventBus.getConsumerId(context.metadata),
				transport: this.eventBus.devtoolsMetadata.transport,
				contracts: [context.metadata],
			},
		];
	}

	initialize(context: InitializerContext<EventToken>): void {
		const eventClass = context.metadata;

		if (!this.listenableEvents.includes(eventClass)) {
			throw new Error(
				`Event "${eventClass.name}" is not listenable in module "${context.moduleName}"`,
			);
		}

		this.eventBus.emittery.on(
			this.eventBus.getEventKey(eventClass),
			async ({ data }) => {
				await context.invoke(data);
			},
		);
	}
}
