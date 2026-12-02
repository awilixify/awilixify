import { describe, expect, it } from "vitest";
import * as ERRORS from "../../lib/rabbitmq/errors.js";
import { defineRabbitExchange } from "../../lib/rabbitmq/index.js";
import { RabbitValidator } from "../../lib/rabbitmq/validator.js";
import { OrdersExchange, OrderUpdated } from "../helpers/message-fixture.js";
import { PaymentReceived } from "../helpers/microservices-fixture.js";
import { topicPatternCases } from "./cases.js";

const target = { bindings: [OrderUpdated.binding] };

function validate(
	target: Parameters<typeof RabbitValidator.validateSubscription>[0],
	options: Parameters<typeof RabbitValidator.validateSubscription>[1],
) {
	return RabbitValidator.validateSubscription(target, options, new Set());
}

describe("RabbitMQ pattern validation", () => {
	it.each(topicPatternCases)(
		"matches pattern %j against routing key %j: %s",
		(pattern, routingKey, matches) => {
			class Event extends OrdersExchange.defineMessage({ routingKey }) {}
			const register = () =>
				validate(
					{ bindings: [Event.binding] },
					{ queueName: "events", pattern },
				);
			if (matches) expect(register).not.toThrow();
			else
				expect(register).toThrow(ERRORS.RabbitPatternRoutingKeyMismatchError);
		},
	);

	it("requires a pattern to match every declared contract", () => {
		class Payment extends OrdersExchange.defineMessage({
			routingKey: "payment.created",
		}) {}
		expect(() =>
			validate(
				{ bindings: [OrderUpdated.binding, Payment.binding] },
				{
					queueName: "events",
					pattern: "orders.*",
				},
			),
		).toThrow(ERRORS.RabbitPatternRoutingKeyMismatchError);
	});

	it("handles repeated hashes without recursive backtracking", () => {
		class Event extends OrdersExchange.defineMessage({
			routingKey: `${"word.".repeat(40)}tail`,
		}) {}
		expect(() =>
			validate(
				{ bindings: [Event.binding] },
				{
					queueName: "events",
					pattern: `${"#.".repeat(40)}missing`,
				},
			),
		).toThrow(ERRORS.RabbitPatternRoutingKeyMismatchError);
	});

	it.each([null, 1, {}, []])("rejects a non-string pattern: %j", (pattern) => {
		expect(() =>
			Reflect.apply(validate, undefined, [
				target,
				{ queueName: "events", pattern },
			]),
		).toThrow(ERRORS.InvalidRabbitPatternError);
	});

	it.each([
		undefined,
		{},
		{ name: "events", type: "direct" },
		{ name: "", type: "topic" },
		{ name: 1, type: "topic" },
	])("rejects an invalid native exchange: %j", (exchange) => {
		expect(() =>
			validate(
				{ native: { kind: "exchange", exchange } },
				{
					queueName: "events",
					pattern: "#",
				},
			),
		).toThrow();
	});

	it.each([
		undefined,
		null,
		"exchange",
		{},
		OrdersExchange,
		{ kind: "queue", queueName: "unsupported" },
	])("rejects an unsupported native target: %j", (native) => {
		expect(() =>
			validate({ native }, { queueName: "events", pattern: "#" }),
		).toThrow(ERRORS.InvalidRabbitNativeSubscriptionError);
	});

	it("requires a pattern for native exchange subscriptions", () => {
		expect(() =>
			validate(
				{ native: { kind: "exchange", exchange: OrdersExchange } },
				{
					queueName: "events",
				},
			),
		).toThrow(ERRORS.InvalidRabbitPatternError);
	});

	it("does not require native patterns to match declared message keys", () => {
		expect(() =>
			validate(
				{ native: { kind: "exchange", exchange: OrdersExchange } },
				{
					queueName: "events",
					pattern: "payment.#",
				},
			),
		).not.toThrow();
	});

	it.each(["direct", "fanout", "headers"] as const)(
		"rejects patterns for %s exchanges",
		(type) => {
			const Exchange = defineRabbitExchange({ name: "other", type });
			class Event extends Exchange.defineMessage({
				routingKey: "orders.updated",
			}) {}
			expect(() =>
				validate(
					{ bindings: [Event.binding] },
					{ queueName: "events", pattern: "#" },
				),
			).toThrow(ERRORS.InvalidRabbitPatternError);
		},
	);

	it("rejects contracts spanning exchanges", () => {
		expect(() =>
			validate(
				{ bindings: [OrderUpdated.binding, PaymentReceived.binding] },
				{
					queueName: "events",
					pattern: "#",
				},
			),
		).toThrow(ERRORS.InvalidRabbitPatternError);
	});

	it("rejects differing configurations for the same topic exchange", () => {
		const Other = defineRabbitExchange({
			name: OrdersExchange.name,
			type: "topic",
			options: { durable: false },
		});
		class Event extends Other.defineMessage({ routingKey: "orders.other" }) {}
		expect(() =>
			validate(
				{ bindings: [OrderUpdated.binding, Event.binding] },
				{
					queueName: "events",
					pattern: "orders.#",
				},
			),
		).toThrow(ERRORS.InvalidRabbitPatternError);
	});
});
