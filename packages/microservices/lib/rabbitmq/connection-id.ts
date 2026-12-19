import { unescape as decodeVhost } from "node:querystring";
import type { ConnectionUrl } from "amqp-connection-manager";
import type { Options } from "amqplib";
import { InvalidMicroservicesOptionsError } from "../errors.js";
import type { RabbitMqOptions } from "./adapter.js";

export function getRabbitConnectionId(options: RabbitMqOptions): string {
	if (options.connectionOptions?.findServers)
		throw new InvalidMicroservicesOptionsError(
			"connectionId",
			"is required when RabbitMQ findServers is configured",
		);

	const urls = Array.isArray(options.urls) ? options.urls : [options.urls];
	const endpoints = urls.map((url) => {
		const endpoint = parseEndpoint(url);
		const protocol = endpoint.protocol || "amqp";
		const host = (endpoint.hostname || "localhost")
			.toLowerCase()
			.replace(/^\[|\]$/g, "");
		const port = endpoint.port || (protocol === "amqps" ? 5671 : 5672);
		const vhost = decodeVhost(endpoint.vhost || "/");

		return JSON.stringify([protocol, host, port, vhost]);
	});
	// URL order, duplicate endpoints, credentials, and tuning options do not identify a broker.
	return `rabbitmq:${JSON.stringify([...new Set(endpoints)].sort())}`;
}

function parseEndpoint(input: ConnectionUrl): Options.Connect {
	const endpoint =
		typeof input === "string" ? input : "url" in input ? input.url : input;

	if (typeof endpoint !== "string") return endpoint;

	try {
		const url = new URL(endpoint);

		return {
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
