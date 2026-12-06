import { vi } from "vitest";
import type { LockStore } from "../../index.js";

export function createStore() {
	return {
		acquire: vi.fn<LockStore["acquire"]>().mockResolvedValue({
			acquired: true,
			fencingToken: 42,
		}),
		renew: vi.fn<LockStore["renew"]>().mockResolvedValue(true),
		release: vi.fn<LockStore["release"]>().mockResolvedValue(true),
	};
}
