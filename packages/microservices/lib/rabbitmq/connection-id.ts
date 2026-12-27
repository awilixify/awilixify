import { unescape as decodeVhost } from "node:querystring";
import { InvalidMicroservicesOptionsError } from "../errors.js";
import type { RabbitMqOptions } from "./adapter.js";

export function getRabbitConnectionId(options: RabbitMqOptions): string {
	if (options.connectionOptions?.findServers)
		throw new InvalidMicroservicesOptionsError(
			"connectionId",
			"is required when RabbitMQ findServers is configured",
		);

	const endpoints = parseEndpoints(options).map((endpoint) => {
		const protocol = endpoint.protocol || "amqp";
		const host = (endpoint.hostname || "localhost")
			.toLowerCase()
			.replace(/^\[|\]$/g, "");
		const port = endpoint.port || (protocol === "amqps" ? 5671 : 5672);

		return JSON.stringify([protocol, host, port, endpoint.vhost]);
	});
	// URL order, duplicate endpoints, credentials, and tuning options do not identify a broker.
	return `rabbitmq:${JSON.stringify([...new Set(endpoints)].sort())}`;
}

export function getRabbitConnectionVhost(
	options: RabbitMqOptions,
): string | undefined {
	if (options.connectionOptions?.findServers) return undefined;

	const vhosts = new Set(parseEndpoints(options).map(({ vhost }) => vhost));

	return vhosts.size === 1 ? vhosts.values().next().value : undefined;
}

function parseEndpoints({ urls }: RabbitMqOptions) {
	return (Array.isArray(urls) ? urls : [urls]).map((input) => {
		let endpoint =
			typeof input === "string" ? input : "url" in input ? input.url : input;

		if (typeof endpoint === "string") {
			try {
				const url = new URL(endpoint);

				endpoint = {
					protocol: url.protocol.slice(0, -1),
					hostname: url.hostname,
					port: url.port ? Number(url.port) : undefined,
					vhost: url.pathname.slice(1),
				};
			} catch {
				// Do not include credential-bearing input in URL parsing errors.
				throw new InvalidMicroservicesOptionsError(
					"adapter.urls",
					"must contain valid RabbitMQ URLs",
				);
			}
		}

		return { ...endpoint, vhost: decodeVhost(endpoint.vhost || "/") };
	});
}
