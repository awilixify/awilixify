import { defineConfig, mergeConfig } from "vitest/config";
import sharedConfig from "../../vitest.shared.mjs";

export default mergeConfig(
	sharedConfig,
	defineConfig({
		test: {
			coverage: {
				exclude: ["test/http/http-test-module.ts"],
			},
		},
	}),
);
