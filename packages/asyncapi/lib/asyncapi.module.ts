import { type InfoV3, Parser } from "@asyncapi/parser";
import { createModule, type ModuleDef } from "awilixify";

import { AsyncApiController } from "./asyncapi.controller.js";
import { AsyncApiDocumentService } from "./asyncapi-document.service.js";
import { AsyncApiUiController } from "./asyncapi-ui.controller.js";
import type { AsyncApiUiConfig } from "./asyncapi-ui-config.types.js";
import { AsyncApiCatalogModule } from "./catalog.module.js";

export type AsyncApiOptions<TReply = unknown> = {
	info: ConstructorParameters<typeof InfoV3>[0];
	ui?: {
		config?: AsyncApiUiConfig;
		send: (
			reply: TReply,
			response: { contentType: string; body: string },
		) => unknown;
	};
};

type AsyncApiModuleDef<TReply> = ModuleDef<{
	imports: [typeof AsyncApiCatalogModule];
	providers: {
		options: AsyncApiOptions<TReply>;
		asyncApiParser: Parser;
		asyncApiDocumentService: AsyncApiDocumentService;
	};
}>;

export type Deps<TReply = unknown> = AsyncApiModuleDef<TReply>["deps"];

export function AsyncApiModule<TReply = unknown>(
	options: AsyncApiOptions<TReply>,
) {
	return createModule<AsyncApiModuleDef<TReply>>({
		name: "AsyncApiModule",
		imports: [AsyncApiCatalogModule],
		providers: {
			options,
			asyncApiParser: { useFactory: () => new Parser(), lifetime: "SINGLETON" },
			asyncApiDocumentService: {
				useClass: AsyncApiDocumentService,
				lifetime: "SINGLETON",
			},
		},
		controllers: [
			AsyncApiController,
			...(options.ui
				? [
						{
							useClass: AsyncApiUiController<TReply>,
							lifetime: "SINGLETON" as const,
						},
					]
				: []),
		],
	});
}
