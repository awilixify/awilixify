/** Type-only transport capabilities. Adapters attach these to their bindings. */
export declare const bindingTypes: unique symbol;

export type MessageBinding<
	TSubscribeOptions = unknown,
	TContext = unknown,
	TPublishOptions = unknown,
	TResult = unknown,
> = {
	readonly transport: string;
	readonly [bindingTypes]?: {
		subscribeOptions: TSubscribeOptions;
		context: TContext;
		publishOptions: TPublishOptions;
		result: TResult;
	};
};

export type MessageConstructor<TTransport extends string = string> = {
	new (
		payload: never,
	): {
		readonly payload: unknown;
		readonly binding: MessageBinding & { readonly transport: TTransport };
	};
	readonly binding: MessageBinding & { readonly transport: TTransport };
	readonly schema?: Readonly<Record<string, unknown>>;
};

export function defineMessage<
	TBinding extends MessageBinding = MessageBinding,
>() {
	return <const TDefinition extends TBinding>(binding: TDefinition) =>
		class Message<TPayload = unknown> {
			static readonly binding: TDefinition & TBinding = binding;
			get binding(): TDefinition & TBinding {
				return binding;
			}
			constructor(public readonly payload: TPayload) {}
		} satisfies MessageConstructor;
}

export type PayloadOf<M extends MessageConstructor> =
	InstanceType<M>["payload"];
export type SubscribeOptionsOf<M extends MessageConstructor> = NonNullable<
	M["binding"][typeof bindingTypes]
>["subscribeOptions"];
export type ContextOf<M extends MessageConstructor> = NonNullable<
	M["binding"][typeof bindingTypes]
>["context"];
export type PublishOptionsOf<M extends MessageConstructor> = NonNullable<
	M["binding"][typeof bindingTypes]
>["publishOptions"];
export type PublishResultOf<M extends MessageConstructor> = NonNullable<
	M["binding"][typeof bindingTypes]
>["result"];
