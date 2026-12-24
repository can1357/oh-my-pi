/** Child side of `pi.onIsolated`: imports one handler module and answers events with it. */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import { installLegacyPiSpecifierShim, loadLegacyPiModule } from "../plugins/legacy-pi-compat";
import { withHostGuard } from "../utils";
import type { IsolatedHandlerRequest, IsolatedHandlerResponse } from "./isolated-handler-protocol";
import type { ToolCallEventResult } from "./types";

installLegacyPiSpecifierShim();

/** `ToolCallEventResult`. Unknown keys are errors: a gate that returns `{ blocked: true }` must not allow the call. */
const toolCallResult = type({
	"+": "reject",
	"block?": "boolean | undefined",
	"reason?": "string | undefined",
	"input?": type({ "[string]": "unknown" }).narrow(isRecord).or("undefined"),
	"additionalContext?": "string | undefined",
});

interface IsolatedHandlerTransport {
	send(message: IsolatedHandlerResponse): void;
	onMessage(handler: (message: IsolatedHandlerRequest) => void): () => void;
}

async function importHandler(module: string): Promise<Function> {
	const loaded = await withHostGuard(() => loadLegacyPiModule(module));
	const handler = isRecord(loaded) ? loaded.default : undefined;
	if (typeof handler !== "function") throw new Error(`${module} does not export a default handler function`);
	return handler;
}

function parseResult(module: string, value: unknown): ToolCallEventResult | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) throw new Error(`${module} must return an object or nothing`);
	const result = toolCallResult(value);
	if (result instanceof type.errors) throw new Error(`${module} returned an invalid result: ${result.summary}`);
	return result;
}

/** Answer requests over `transport` until the parent kills this process. */
export function startIsolatedHandlerWorker(transport: IsolatedHandlerTransport): void {
	let handler: Promise<Function> | undefined;
	transport.onMessage(async ({ id, module, event, cwd }) => {
		try {
			handler ??= importHandler(module);
			const value: unknown = await (await handler)(event, { cwd });
			transport.send({ id, ok: true, result: parseResult(module, value) });
		} catch (error) {
			transport.send({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
}
