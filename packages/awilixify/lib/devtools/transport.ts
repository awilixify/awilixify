export type ConsumerMetadata = {
	id: string;
	transport: string;
	contracts: readonly object[];
};

export type DevtoolsConnectionMetadata = {
	readonly transport: string;
	readonly connectionId: string;
	getConsumerId(contract: object): string;
};

export const CONNECTION_METADATA = Symbol.for("awilixify.devtools.connection");

export interface TransportClient {
	readonly [CONNECTION_METADATA]?: DevtoolsConnectionMetadata | undefined;
}

export function getConnectionMetadata(
	client: object,
): DevtoolsConnectionMetadata | undefined {
	return (client as Partial<TransportClient>)[CONNECTION_METADATA];
}
