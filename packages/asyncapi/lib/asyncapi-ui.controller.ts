import { readFile } from "node:fs/promises";
import { GET } from "awilixify/http";
import type { Deps } from "./asyncapi.module.js";

export class AsyncApiUiController<TReply> {
	private readonly rendererUrl = resolveAsset(
		"@asyncapi/react-component/browser/standalone/index.js",
	);
	private readonly stylesUrl = resolveAsset(
		"@asyncapi/react-component/styles/default.min.css",
	);
	private renderer?: Promise<string>;
	private styles?: Promise<string>;

	constructor(
		private readonly options: Required<Pick<Deps<TReply>["options"], "ui">>,
	) {}

	@GET("/asyncapi-docs")
	getAsyncApiUi(_request: unknown, reply: TReply) {
		// Prevent a config string from closing the script element.
		const config = JSON.stringify(
			JSON.stringify(this.options.ui.config ?? null),
		).replaceAll("<", "\\u003c");

		return this.options.ui.send(reply, {
			contentType: "text/html",
			body: `
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>AsyncAPI documentation</title>
          <link rel="stylesheet" href="/asyncapi-docs/styles.css">
        </head>
        <body>
          <div id="asyncapi">Loading AsyncAPI document…</div>

          <script src="/asyncapi-docs/renderer.js"></script>
          <script>
            const root = document.getElementById('asyncapi');
            const config = JSON.parse(${config}) ?? undefined;

            fetch('/asyncapi.json').then(response => {
              if (!response.ok) throw new Error('Could not load AsyncAPI document');
              return response.json();
            }).then(schema => AsyncApiStandalone.render({ schema, config }, root)).catch(() => {
              root.textContent = 'Could not load the AsyncAPI document.';
            });
          </script>
        </body>
        </html>
      `,
		});
	}

	@GET("/asyncapi-docs/renderer.js")
	async getAsyncApiRenderer(_request: unknown, reply: TReply) {
		this.renderer ??= readFile(this.rendererUrl, "utf8");
		return this.options.ui.send(reply, {
			contentType: "application/javascript",
			body: await this.renderer,
		});
	}

	@GET("/asyncapi-docs/styles.css")
	async getAsyncApiStyles(_request: unknown, reply: TReply) {
		this.styles ??= readFile(this.stylesUrl, "utf8");
		return this.options.ui.send(reply, {
			contentType: "text/css",
			body: await this.styles,
		});
	}
}

function resolveAsset(specifier: string) {
	try {
		return new URL(import.meta.resolve(specifier));
	} catch (cause) {
		throw new Error("The AsyncAPI UI requires @asyncapi/react-component", {
			cause,
		});
	}
}
