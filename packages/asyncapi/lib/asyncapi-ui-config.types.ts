type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| Readonly<{ [key: string]: JsonValue }>;

/** Adapted from `@asyncapi/react-component`'s `ConfigInterface`, without React extensions or non-JSON parser options. */
export type AsyncApiUiConfig = {
	schemaID?: string;
	show?: {
		sidebar?: boolean;
		info?: boolean;
		servers?: boolean;
		operations?: boolean;
		messages?: boolean;
		messageExamples?: boolean;
		schemas?: boolean;
		errors?: boolean;
		askAi?: boolean;
		operationExamples?: boolean;
	};
	expand?: {
		messageExamples?: boolean;
		operationExamples?: boolean;
	};
	sidebar?: {
		showServers?: "byDefault" | "bySpecTags" | "byServersTags";
		showOperations?: "byDefault" | "bySpecTags" | "byOperationsTags";
		useChannelAddressAsIdentifier?: boolean;
	};
	parserOptions?: Readonly<Record<string, JsonValue>>;
	publishLabel?: string;
	subscribeLabel?: string;
	sendLabel?: string;
	receiveLabel?: string;
	requestLabel?: string;
	replyLabel?: string;
	markdown?: { schemaDepth?: number };
	ai?: {
		label?: string;
		markdownUrl?: string;
		llmsTxtUrl?: string;
		chatProviders?: ("chatgpt" | "claude")[];
		mcpServer?: { name: string; url: string };
	};
	examples?: { languages?: string[] };
};
