import { GET, httpException } from "awilixify/http";
import type { Deps } from "./asyncapi.module.js";

export class AsyncApiController {
	constructor(
		private readonly asyncApiDocumentService: Deps["asyncApiDocumentService"],
	) {}

	@GET("/asyncapi.json")
	async getAsyncApiDocument() {
		const result = await this.asyncApiDocumentService.buildValidatedDocument();

		if (result.ok) return result.value;

		const error = httpException.internalServerError(
			"AsyncAPI document validation failed",
		);
		error.cause = new Error(
			result.error
				.map(({ path, message }) => `${path.join(".")}: ${message}`)
				.join("\n"),
		);

		throw error;
	}
}
