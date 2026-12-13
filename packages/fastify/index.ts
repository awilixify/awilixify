export {
	createErrorMapper,
	defineErrorMappings,
	type ErrorMapping,
	type ErrorMappings,
} from "./lib/error-mapper.js";
export { FastifyInitializer } from "./lib/fastify.initializer.js";
export {
	type FastifyHandler,
	type FastifyHandlerContext,
	FastifyModule,
	type FastifyModuleDef,
	type FastifyModuleOptions,
} from "./lib/fastify.module.js";
export {
	routeConfig,
	routeConstraints,
} from "./lib/fastify-route.decorators.js";
export { createResultHandler } from "./lib/result-handler.js";
