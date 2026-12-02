import { defineConfig, mergeConfig } from "vitest/config";
import shared from "../../vitest.shared.mjs";

export default mergeConfig(
	shared,
	defineConfig({
		test: {
			// Isolate process.chdir() used to test native default .env loading.
			pool: "forks",
		},
	}),
);
