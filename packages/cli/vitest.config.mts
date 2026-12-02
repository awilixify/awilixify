import { defineConfig, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mjs";

export default mergeConfig(
	shared,
	defineConfig({
		test: {
			coverage: {
				exclude: ["test/http/http-test-module.ts"],
			},
		},
	}),
);
