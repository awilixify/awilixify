import { describe, expect, it } from "vitest";
import * as ERRORS from "../lib/errors.js";
import { MicroservicesValidator } from "../lib/microservices-validator.js";
import {
	fakeAdapter,
	KafkaOrder,
	OrderCreated,
	OrdersExchange,
} from "./helpers/microservices-fixture.js";

const timeouts = [
	0,
	-1,
	1.5,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	2_147_483_648,
];

describe("factory option validation", () => {
	it.each([
		...(["waitForReady", "gracefulShutdown"] as const).map((option) => ({
			option,
			value: "false",
			reason: "must be a boolean",
		})),
		...(["startupTimeout", "gracefulTimeout"] as const).flatMap((option) =>
			timeouts.map((value) => ({
				option,
				value,
				reason: "must be an integer between 1 and 2147483647 milliseconds",
			})),
		),
		...[
			0,
			-1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 1,
		].map((value) => ({
			option: "maxMessageSizeBytes",
			value,
			reason: "must be a positive safe integer",
		})),
		...["", " ", 42].map((value) => ({
			option: "clientKey",
			value,
			reason: "must be a non-empty string",
		})),
		...[
			"publishableMessages",
			"consumableMessages",
			"subscribeOptions",
			"publishOptions",
			"messagingRegistry",
			"microservicesOptions",
		].map((value) => ({
			option: "clientKey",
			value,
			reason: `"${value}" is reserved`,
		})),
	])("rejects $option=$value with details", ({ option, value, reason }) => {
		const fake = fakeAdapter();
		expect(() =>
			MicroservicesValidator.validateOptions({
				adapter: fake.definition,
				[option]: value,
			}),
		).toThrow(new ERRORS.InvalidMicroservicesOptionsError(option, reason));
	});

	it("validates the adapter's default client key when no override is provided", () => {
		const fake = fakeAdapter("rabbitmq", "messagingRegistry");
		expect(() =>
			MicroservicesValidator.validateOptions({ adapter: fake.definition }),
		).toThrow(
			new ERRORS.InvalidMicroservicesOptionsError(
				"clientKey",
				'"messagingRegistry" is reserved',
			),
		);
	});

	it.each([1, 2_147_483_647])("accepts timeout boundary %s", (timeout) => {
		const fake = fakeAdapter();
		expect(() =>
			MicroservicesValidator.validateOptions({
				adapter: fake.definition,
				startupTimeout: timeout,
				gracefulTimeout: timeout,
			}),
		).not.toThrow();
	});

	it.each([1, Number.MAX_SAFE_INTEGER])(
		"accepts message size boundary %s",
		(maxMessageSizeBytes) => {
			const fake = fakeAdapter();
			expect(() =>
				MicroservicesValidator.validateOptions({
					adapter: fake.definition,
					maxMessageSizeBytes,
				}),
			).not.toThrow();
		},
	);

	it("accepts omitted options and explicit boolean settings", () => {
		const fake = fakeAdapter();
		expect(() =>
			MicroservicesValidator.validateOptions({ adapter: fake.definition }),
		).not.toThrow();
		for (const value of [false, true]) {
			expect(() =>
				MicroservicesValidator.validateOptions({
					adapter: fake.definition,
					clientKey: "customMessaging",
					waitForReady: value,
					gracefulShutdown: value,
				}),
			).not.toThrow();
		}
	});
});

describe("subscription default validation", () => {
	it.each([
		{ scope: "factory", option: "pattern", subscribeOptions: { pattern: "#" } },
		{
			scope: "factory",
			option: "queueName",
			subscribeOptions: { queueName: "shared" },
		},
		{ scope: "feature", option: "pattern", subscribeOptions: { pattern: "#" } },
		{
			scope: "feature",
			option: "queueName",
			subscribeOptions: { queueName: "shared" },
		},
	])(
		"rejects $option in $scope defaults",
		({ scope, option, subscribeOptions }) => {
			expect(() => {
				if (scope === "factory") {
					MicroservicesValidator.validateOptions({
						adapter: fakeAdapter().definition,
						subscribeOptions: subscribeOptions as never,
					});
				} else {
					MicroservicesValidator.validateFeature(
						{
							publishable: {},
							consumable: [],
							subscribeOptions: subscribeOptions as never,
						},
						"rabbitmq",
					);
				}
			}).toThrow(
				new ERRORS.InvalidMicroservicesOptionsError(
					`subscribeOptions.${option}`,
					"must be declared per subscription, not in module defaults",
				),
			);
		},
	);
});

describe("feature validation", () => {
	it.each([
		{ option: "publishable.message", message: OrdersExchange },
		{ option: "consumable[0]", message: OrdersExchange },
		{ option: "publishable.message", message: class NotAMessage {} },
		{
			option: "consumable[0]",
			message: Object.assign(class Invalid {}, { binding: null }),
		},
	])("rejects an invalid constructor at $option", ({ option, message }) => {
		const config = option.startsWith("publishable")
			? { publishable: { message }, consumable: [] }
			: { publishable: {}, consumable: [message] };
		expect(() =>
			MicroservicesValidator.validateFeature(config as never, "rabbitmq"),
		).toThrow(
			new ERRORS.InvalidMicroservicesOptionsError(
				option,
				"must be a message constructor with a transport binding",
			),
		);
	});

	it.each([
		{
			option: "publishable.message",
			config: { publishable: { message: KafkaOrder }, consumable: [] },
		},
		{
			option: "consumable[0]",
			config: { publishable: {}, consumable: [KafkaOrder] },
		},
	])("rejects transport mismatches at $option", ({ option, config }) => {
		expect(() =>
			MicroservicesValidator.validateFeature(config as never, "rabbitmq"),
		).toThrow(
			new ERRORS.InvalidMicroservicesOptionsError(
				option,
				'message transport "kafka" does not match adapter "rabbitmq"',
			),
		);
	});
});
