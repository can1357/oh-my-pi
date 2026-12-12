import type { Api, AssistantMessage, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { COPILOT_API_HEADERS } from "@oh-my-pi/pi-catalog/wire/github-copilot";

/** One request seen by {@link captureFetch}. */
export interface WireRequest {
	url: string;
	headers: Headers;
	init: RequestInit | undefined;
	body: Record<string, unknown> | undefined;
}

export function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export const unauthorized = (): Response => jsonResponse(401, { error: { message: "Unauthorized" } });

/** Fetch recording every request and answering with `respond` (HTTP 401 by default). */
export function captureFetch(respond: (request: WireRequest, call: number) => Response = unauthorized): {
	fetch: FetchImpl;
	requests: WireRequest[];
} {
	const requests: WireRequest[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const request: WireRequest =
			input instanceof Request
				? {
						url: input.url,
						headers: input.headers,
						init,
						body: input.body ? await input.clone().json() : undefined,
					}
				: {
						url: String(input),
						headers: new Headers(init?.headers),
						init,
						body: init?.body ? JSON.parse(String(init.body)) : undefined,
					};
		requests.push(request);
		return respond(request, requests.length);
	};
	return { fetch, requests };
}

/** Runs one request against a 401 stub and returns the first serialized body. */
export async function wireBody(
	start: (fetch: FetchImpl) => { result(): Promise<AssistantMessage> },
): Promise<Record<string, unknown> | undefined> {
	const { fetch, requests } = captureFetch();
	await start(fetch).result();
	return requests[0]?.body;
}

/** SSE body; events with a `type` get an `event:` line, `done` appends `data: [DONE]`. */
export function sse(events: readonly Record<string, unknown>[], done = false): Response {
	const frames = events.map(
		event => `${typeof event.type === "string" ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
	);
	return new Response(frames.join("") + (done ? "data: [DONE]\n\n" : ""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

/** A github-copilot model on the default Copilot host; `spec` overrides any field. */
export function copilotModel<TApi extends Api>(spec: Partial<ModelSpec<TApi>> & { api: TApi }): Model<TApi> {
	return buildModel({
		id: "gpt-test",
		name: "Test",
		provider: "github-copilot",
		baseUrl: "https://api.githubcopilot.com",
		headers: { ...COPILOT_API_HEADERS },
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_000,
		...spec,
	} as ModelSpec<TApi>);
}
