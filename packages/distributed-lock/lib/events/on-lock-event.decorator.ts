import { createDecoratorStateUpdater } from "awilixify";
import type { LockEvent } from "./lock-events.js";

const updater = createDecoratorStateUpdater("Lock Event Listeners", {
	method: (): readonly LockEvent["type"][] => [],
});

export const ON_LOCK_EVENT_METADATA_TOKEN = updater.token;

export function OnLockEvent<TType extends LockEvent["type"]>(
	type: TType | readonly [TType, ...TType[]],
) {
	const types = typeof type === "string" ? [type] : type;

	if (types.length === 0)
		throw new Error("OnLockEvent requires at least one event type");

	return function decorate<TThis, TReturn>(
		_target: (
			this: TThis,
			event: Extract<LockEvent, { type: TType }>,
		) => TReturn,
		context: ClassMethodDecoratorContext<
			TThis,
			(this: TThis, event: Extract<LockEvent, { type: TType }>) => TReturn
		>,
	): void {
		updater.update(context, {
			method: (previous) => [...new Set([...previous, ...types])],
		});
	};
}
