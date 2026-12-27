import { DIContext } from "awilixify";

export function createAppFixture() {
	const apps: ReturnType<typeof DIContext.create>[] = [];

	function app(
		config: Omit<Parameters<typeof DIContext.create>[0], "name">,
	): ReturnType<typeof DIContext.create> {
		const application = DIContext.create({ name: "Test", ...config });
		apps.push(application);

		return application;
	}

	async function closeApps() {
		await Promise.allSettled(
			apps.splice(0).map((application) => application.close()),
		);
	}

	return { app, closeApps };
}
