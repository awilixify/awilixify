import type { ConnectionUrl } from "amqp-connection-manager";
import { describe, expect, it } from "vitest";
import { InvalidMicroservicesOptionsError } from "../../lib/errors.js";
import {
	getRabbitConnectionId,
	getRabbitConnectionVhost,
} from "../../lib/rabbitmq/connection-id.js";

describe("RabbitMQ connection identity", () => {
	it.each<[string, ConnectionUrl, ConnectionUrl]>([
		[
			"hostname casing and default AMQP port",
			"amqp://rabbit.example",
			"amqp://RABBIT.EXAMPLE:5672/",
		],
		[
			"credentials, query parameters, and encoded root vhost",
			"amqp://rabbit.example",
			"amqp://alice:secret@rabbit.example/%2f?heartbeat=30",
		],
		[
			"connection objects",
			"amqp://rabbit.example",
			{ protocol: "amqp", hostname: "rabbit.example", vhost: "/" },
		],
		[
			"URL objects and socket options",
			"amqp://rabbit.example",
			{
				url: "amqp://rabbit.example/%2F",
				connectionOptions: { servername: "alias.example", noDelay: true },
			},
		],
		[
			"default AMQPS port",
			"amqps://rabbit.example",
			{ protocol: "amqps", hostname: "RABBIT.EXAMPLE", port: 5671 },
		],
		[
			"IPv6 brackets and default connection fields",
			"amqp://[::1]/",
			{ hostname: "::1" },
		],
		[
			"connection-object credentials and tuning options",
			"amqp://rabbit.example/team",
			{
				hostname: "rabbit.example",
				vhost: "team",
				username: "alice",
				password: "secret",
				heartbeat: 60,
			},
		],
		[
			"decoded vhosts",
			"amqp://rabbit.example/team%2Forders",
			{ hostname: "rabbit.example", vhost: "team/orders" },
		],
	])("normalizes %s", (_name, first, second) => {
		expect(getRabbitConnectionId({ urls: first })).toBe(
			getRabbitConnectionId({ urls: second }),
		);
	});

	it.each([
		["hostname", "amqp://rabbit.example/team", "amqp://other.example/team"],
		["port", "amqp://rabbit.example/team", "amqp://rabbit.example:5673/team"],
		[
			"protocol",
			"amqp://rabbit.example:5672/team",
			"amqps://rabbit.example:5672/team",
		],
		["vhost", "amqp://rabbit.example/team", "amqp://rabbit.example/other"],
		[
			"single and double percent encoding",
			"amqp://rabbit.example/%2F",
			"amqp://rabbit.example/%252F",
		],
	])("distinguishes %s", (_name, first, second) => {
		expect(getRabbitConnectionId({ urls: first })).not.toBe(
			getRabbitConnectionId({ urls: second }),
		);
	});

	it("normalizes failover endpoint ordering and duplicates without assuming cluster aliases", () => {
		const first = "amqp://first.example/team";
		const second = "amqp://second.example/team";

		expect(getRabbitConnectionId({ urls: [first, second, first] })).toBe(
			getRabbitConnectionId({ urls: [second, first] }),
		);
		expect(getRabbitConnectionId({ urls: [first] })).toBe(
			getRabbitConnectionId({ urls: first }),
		);
		expect(getRabbitConnectionId({ urls: [first, second] })).not.toBe(
			getRabbitConnectionId({ urls: first }),
		);
	});

	it("reports the default vhost and decodes a vhost shared by failover endpoints", () => {
		expect(getRabbitConnectionVhost({ urls: "amqp://rabbit.example" })).toBe(
			"/",
		);

		expect(
			getRabbitConnectionVhost({
				urls: [
					"amqp://alice:secret@first.example/team%2Forders",
					{ hostname: "second.example", vhost: "team/orders" },
				],
			}),
		).toBe("team/orders");
	});

	it("does not guess a vhost for mixed or dynamically discovered endpoints", () => {
		expect(
			getRabbitConnectionVhost({
				urls: ["amqp://rabbit.example/team", "amqp://rabbit.example/orders"],
			}),
		).toBeUndefined();

		expect(
			getRabbitConnectionVhost({
				urls: "amqp://placeholder/team",
				connectionOptions: {
					findServers: async () => ["amqp://discovered/orders"],
				},
			}),
		).toBeUndefined();
	});

	it("requires an explicit identity for dynamically discovered servers", () => {
		expect(() =>
			getRabbitConnectionId({
				urls: "amqp://placeholder",
				connectionOptions: { findServers: async () => ["amqp://discovered"] },
			}),
		).toThrow("connectionId");
	});

	it("does not leak credentials when a URL cannot be parsed", () => {
		let error: unknown;
		try {
			getRabbitConnectionId({ urls: "amqp://alice:secret@[invalid" });
		} catch (caught) {
			error = caught;
		}

		expect(error).toBeInstanceOf(InvalidMicroservicesOptionsError);
		expect(String(error)).toContain("must contain valid RabbitMQ URLs");
		expect(String(error)).not.toMatch(/alice|secret/);
	});
});
