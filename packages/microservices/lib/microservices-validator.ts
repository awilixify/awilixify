import * as ERRORS from "./errors.js";
import type {
	MessagingModuleConfig,
	MicroservicesOptions,
} from "./microservices.module.js";

// biome-ignore lint/complexity/noStaticOnlyClass: Group module invariants with private validation helpers.
export class MicroservicesValidator {
	static validateOptions(options: MicroservicesOptions): void {
		MicroservicesValidator.validateSubscriptionDefaults(
			options.subscribeOptions,
		);

		for (const option of ["waitForReady", "gracefulShutdown"] as const) {
			if (options[option] !== undefined && typeof options[option] !== "boolean")
				throw new ERRORS.InvalidMicroservicesOptionsError(
					option,
					"must be a boolean",
				);
		}

		for (const option of ["startupTimeout", "gracefulTimeout"] as const) {
			const value = options[option];
			if (
				value !== undefined &&
				(!Number.isInteger(value) || value <= 0 || value > 2_147_483_647)
			)
				throw new ERRORS.InvalidMicroservicesOptionsError(
					option,
					"must be an integer between 1 and 2147483647 milliseconds",
				);
		}

		if (
			options.maxMessageSizeBytes !== undefined &&
			(!Number.isSafeInteger(options.maxMessageSizeBytes) ||
				options.maxMessageSizeBytes <= 0)
		)
			throw new ERRORS.InvalidMicroservicesOptionsError(
				"maxMessageSizeBytes",
				"must be a positive safe integer",
			);

		MicroservicesValidator.validateClientKey(
			options.clientKey ?? options.adapter.defaultClientKey,
		);
	}

	static validateFeature(
		config: MessagingModuleConfig,
		transport: string,
	): void {
		if (config.clientKey !== undefined)
			MicroservicesValidator.validateClientKey(config.clientKey);

		if (
			config.exportInitializer !== undefined &&
			typeof config.exportInitializer !== "boolean"
		)
			throw new ERRORS.InvalidMicroservicesOptionsError(
				"exportInitializer",
				"must be a boolean",
			);

		MicroservicesValidator.validateSubscriptionDefaults(
			config.subscribeOptions,
		);

		for (const [key, message] of Object.entries(config.publishable)) {
			MicroservicesValidator.validateMessage(
				message,
				`publishable.${key}`,
				transport,
			);
		}
		for (const [index, message] of config.consumable.entries()) {
			MicroservicesValidator.validateMessage(
				message,
				`consumable[${index}]`,
				transport,
			);
		}
	}

	private static validateClientKey(clientKey: unknown): void {
		if (typeof clientKey !== "string" || !clientKey.trim())
			throw new ERRORS.InvalidMicroservicesOptionsError(
				"clientKey",
				"must be a non-empty string",
			);

		if (
			[
				"publishableMessages",
				"consumableMessages",
				"subscribeOptions",
				"publishOptions",
				"messagingRegistry",
				"microservicesOptions",
			].includes(clientKey)
		)
			throw new ERRORS.InvalidMicroservicesOptionsError(
				"clientKey",
				`"${clientKey}" is reserved`,
			);
	}

	private static validateSubscriptionDefaults(
		options: { pattern?: unknown; queueName?: unknown } | undefined,
	): void {
		for (const option of ["pattern", "queueName"] as const) {
			if (options?.[option] !== undefined)
				throw new ERRORS.InvalidMicroservicesOptionsError(
					`subscribeOptions.${option}`,
					"must be declared per subscription, not in module defaults",
				);
		}
	}

	private static validateMessage(
		message: unknown,
		option: string,
		transport: string,
	): void {
		if (
			typeof message !== "function" ||
			!("binding" in message) ||
			!message.binding ||
			(typeof message.binding !== "object" &&
				typeof message.binding !== "function") ||
			!("transport" in message.binding) ||
			typeof message.binding.transport !== "string"
		)
			throw new ERRORS.InvalidMicroservicesOptionsError(
				option,
				"must be a message constructor with a transport binding",
			);

		if (message.binding.transport !== transport)
			throw new ERRORS.InvalidMicroservicesOptionsError(
				option,
				`message transport "${message.binding.transport}" does not match adapter "${transport}"`,
			);
	}
}
