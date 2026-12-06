import { DIContext } from "awilixify";

export function createAppFixture(): {
	app: typeof DIContext.create;
	closeApps: () => Promise<void>;
} {
	const apps: ReturnType<typeof DIContext.create>[] = [];

	function app(
		config: Parameters<typeof DIContext.create>[0],
		options?: Parameters<typeof DIContext.create>[1],
	) {
		const application = DIContext.create(config, options);
		apps.push(application);
		return application;
	}

	async function closeApps() {
		await Promise.all(apps.splice(0).map((application) => application.close()));
	}

	return { app, closeApps };
}
