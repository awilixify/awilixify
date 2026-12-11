import * as ERRORS from "../errors.js";
import { isConfiguredModule } from "../modules/configure-module.js";
import type { InternalModuleLike as M } from "../modules/runtime-module.types.js";
import type { DiContextOptions } from "./di-context-base.js";
import { DIContextBase } from "./di-context-base.js";

export class DIContext extends DIContextBase {
	private constructor(options: DiContextOptions) {
		super(options);
	}

	static create(module: M, options?: DiContextOptions) {
		if (isConfiguredModule(module)) {
			throw new ERRORS.ConfiguredModuleAsRootError(module.name);
		}

		return new DIContext(options ?? {}).bootstrapModule(module);
	}
}
