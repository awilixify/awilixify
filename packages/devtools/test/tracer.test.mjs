import assert from "node:assert/strict";
import { test } from "node:test";
import { asClass, asFunction, createContainer } from "awilix";
import { Tracer } from "../dist/trace/tracer.js";

function tracedService(Service, { kind = "provider", isFactory = false } = {}) {
	const tracer = new Tracer(
		{ serviceName: "test", traceHistoryFile: false },
		{ findEntrypoint: () => undefined },
	);
	const container = createContainer();
	container.register({
		service: tracer.wrapResolver({
			kind,
			module: { name: "TestModule" },
			className: Service.name,
			registrationKey: "service",
			options: {},
			isFactory,
			resolver: isFactory ? asFunction(() => new Service()) : asClass(Service),
		}),
	});
	const service = container.resolve("service");
	const run = (callback) =>
		tracer.runInControllerTrace({
			moduleName: "TestModule",
			className: "Entrypoint",
			registrationKey: "entrypoint",
			methodName: "run",
			args: [],
			callback,
		});
	return {
		service,
		run,
		getSpans: () =>
			tracer
				.getTraces()[0]
				.spans.filter((span) => span.className !== "Entrypoint"),
	};
}

test("traces undecorated internal and inherited calls while preserving #private access", () => {
	let executions = 0;
	class BaseService {
		increment(value) {
			return value + 1;
		}
	}
	class Service extends BaseService {
		#value = 20;

		run(value) {
			executions += 1;
			return this.inner(value) + this.#value;
		}

		inner(value) {
			return this.increment(value);
		}
	}
	const { service, getSpans, run } = tracedService(Service);
	const method = service.run;
	assert.equal(
		run(() => service.run(21)),
		42,
	);
	assert.equal(service.run, method);
	assert.equal(executions, 1);
	const spans = getSpans();
	assert.deepEqual(
		spans.map((span) => span.methodName),
		["run", "inner", "increment"],
	);
	assert.equal(spans[1].parentId, spans[0].id);
	assert.equal(spans[2].parentId, spans[1].id);
});

test("traces async internal calls without retrying #private access", async () => {
	let executions = 0;
	class Service {
		#value = 42;

		async run() {
			executions += 1;
			await Promise.resolve();
			return this.inner();
		}

		async inner() {
			await Promise.resolve();
			return this.#value;
		}
	}
	const { service, getSpans, run } = tracedService(Service);
	assert.equal(await run(() => service.run()), 42);
	assert.equal(executions, 1);
	assert.deepEqual(
		getSpans().map((span) => span.methodName),
		["run", "inner"],
	);
});

for (const asyncMethod of [false, true]) {
	test(`does not retry application TypeErrors, async=${asyncMethod}`, async () => {
		let executions = 0;
		const error = new TypeError(
			"Cannot read private member from an object whose class did not declare it",
		);
		class Service {
			run() {
				executions += 1;
				if (asyncMethod) return Promise.reject(error);
				throw error;
			}
		}
		const { service, getSpans, run } = tracedService(Service);
		if (asyncMethod) {
			await assert.rejects(
				run(() => service.run()),
				(caught) => caught === error,
			);
		} else {
			assert.throws(
				() => run(() => service.run()),
				(caught) => caught === error,
			);
		}
		assert.equal(executions, 1);
		assert.equal(getSpans().length, 1);
	});
}

test("prehandler execute is not double-traced and its internal calls are traced", () => {
	let executions = 0;
	class PreHandler {
		#value = 42;

		execute() {
			executions += 1;
			return this.inner();
		}

		inner() {
			return this.#value;
		}
	}
	const { service, getSpans, run } = tracedService(PreHandler, {
		kind: "prehandler",
	});
	assert.equal(
		run(() => service.execute()),
		42,
	);
	assert.equal(executions, 1);
	assert.deepEqual(
		getSpans().map((span) => span.methodName),
		["inner"],
	);
});

test("factory instances preserve private access and class-valued properties", () => {
	class Child {}
	class Service {
		#value = 42;
		Child = Child;

		run() {
			return this.#value;
		}
	}
	const { service, run } = tracedService(Service, { isFactory: true });
	assert.equal(
		run(() => service.run()),
		42,
	);
	assert.equal(service.constructor, Service);
	assert.equal(service.Child, Child);
	assert.ok(new service.Child() instanceof Child);
});
