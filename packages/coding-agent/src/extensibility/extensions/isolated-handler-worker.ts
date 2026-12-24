/** Child side of `pi.onIsolated`: imports one handler module and answers events with it. */
import { installLegacyPiSpecifierShim, loadLegacyPiModule } from "../plugins/legacy-pi-compat";
import { withHostGuard } from "../utils";
import type { IsolatedHandlerRequest, IsolatedHandlerResponse } from "./isolated-handler-protocol";
import type { IsolatedToolCallHandler } from "./types";

installLegacyPiSpecifierShim();

interface IsolatedHandlerTransport {
	send(message: IsolatedHandlerResponse): void;
	onMessage(handler: (message: IsolatedHandlerRequest) => void): () => void;
}

async function importHandler(module: string): Promise<IsolatedToolCallHandler> {
	const { default: handler } = (await withHostGuard(() => loadLegacyPiModule(module))) as { default?: unknown };
	if (typeof handler !== "function") throw new Error(`${module} does not export a default handler function`);
	return handler as IsolatedToolCallHandler;
}

/** Answer requests over `transport` until the parent kills this process. */
export function startIsolatedHandlerWorker(transport: IsolatedHandlerTransport): void {
	let handler: Promise<IsolatedToolCallHandler> | undefined;
	transport.onMessage(async ({ id, module, event, cwd }) => {
		try {
			handler ??= importHandler(module);
			const result = (await (await handler)(event, { cwd })) ?? undefined;
			transport.send({ id, ok: true, result });
		} catch (error) {
			transport.send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
}
