import { EventEmitter } from "node:events";
import type {
	AmqpConnectionManager,
	ChannelWrapper,
	CreateChannelOpts,
	connect,
	Options,
} from "amqp-connection-manager";
import type { Channel, ConfirmChannel } from "amqplib";
import { afterEach, beforeEach, vi } from "vitest";
import type { AdapterOptions } from "../../lib/adapter.js";
import { type RabbitMqOptions, rabbitmq } from "../../lib/rabbitmq/adapter.js";

// Select the promise overload rather than the trailing callback overload.
type PromiseMethod<T> = T extends {
	(...args: infer Args): Promise<infer Result>;
	(...args: any[]): void;
}
	? (...args: Args) => Promise<Result>
	: never;

const { connectMock } = vi.hoisted(() => ({
	connectMock: vi.fn<(...args: Parameters<typeof connect>) => unknown>(),
}));

export { connectMock };

vi.mock("amqp-connection-manager", () => ({ connect: connectMock }));

beforeEach(() => {
	vi.clearAllMocks();
	connectMock.mockReset();
});

afterEach(() => {
	vi.restoreAllMocks();
});

export function createChannelMock() {
	const channel = Object.assign(new EventEmitter(), {
		assertExchange: vi.fn<Channel["assertExchange"]>(async (exchange) => ({
			exchange,
		})),
		assertQueue: vi.fn<Channel["assertQueue"]>(async (queue = "") => ({
			queue,
			messageCount: 0,
			consumerCount: 0,
		})),
		bindQueue: vi.fn<Channel["bindQueue"]>(async () => ({})),
		prefetch: vi.fn<Channel["prefetch"]>(async () => ({})),
		consume: vi.fn<Channel["consume"]>(async () => ({
			consumerTag: "consumer",
		})),
		ack: vi.fn<Channel["ack"]>(),
		nack: vi.fn<Channel["nack"]>(),
		cancel: vi.fn<Channel["cancel"]>(async (consumerTag) => ({ consumerTag })),
		waitForConnect: vi.fn<PromiseMethod<ChannelWrapper["waitForConnect"]>>(
			async () => {},
		),
		addSetup: vi.fn<PromiseMethod<ChannelWrapper["addSetup"]>>(
			async (setup) => {
				await setup(channel as unknown as ConfirmChannel, () => {});
			},
		),
		// The public options alias keeps inferred declarations free of package-internal types.
		publish: vi.fn(
			async (
				_exchange: string,
				_routingKey: string,
				_content: unknown,
				_options?: Options.Publish,
			) => true,
		) satisfies PromiseMethod<ChannelWrapper["publish"]>,
		close: vi.fn<ChannelWrapper["close"]>(async () => {}),
	});

	return channel;
}

export function createRabbitAdapterFixture(
	options: Partial<RabbitMqOptions> = {},
	adapterOptions: AdapterOptions = {},
) {
	const publisherChannel = createChannelMock();
	const consumerChannels: ReturnType<typeof createChannelMock>[] = [];

	const connection = Object.assign(new EventEmitter(), {
		close: vi.fn<AmqpConnectionManager["close"]>(async () => {}),
		createChannel: vi.fn((options: CreateChannelOpts = {}) => {
			const channel =
				options.confirm === false ? createChannelMock() : publisherChannel;

			if (options.confirm === false) consumerChannels.push(channel);

			if (options.setup)
				void options.setup(channel as unknown as ConfirmChannel, () => {});

			return channel;
		}),
	});

	connectMock.mockReturnValueOnce(connection);

	const definition = rabbitmq({ urls: "amqp://localhost", ...options });
	const adapter = definition.create(adapterOptions);

	return {
		definition,
		adapter,
		connection,
		publisherChannel,
		consumerChannels,
	};
}
