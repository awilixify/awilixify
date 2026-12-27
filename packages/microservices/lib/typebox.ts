import type { Static, TSchema } from "@sinclair/typebox";
import {
	defineMessage,
	type MessageBinding,
	type MessageConstructor,
} from "./message.js";

/** Create a schema-typed contract from an existing transport message definition. */
export function messageWithSchema<
	TSchemaType extends TSchema,
	const TBinding extends MessageBinding,
>(
	schema: TSchemaType,
	message: MessageConstructor & { readonly binding: TBinding },
) {
	return class extends defineMessage()(message.binding)<Static<TSchemaType>> {
		static readonly schema = schema;
	};
}
