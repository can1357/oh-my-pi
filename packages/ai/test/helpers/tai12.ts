import type { Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageFetchContext, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";

export const CANONICAL_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

/** Fetch that records every requested URL and answers through `handler`. */
export function recordingFetch(handler: (url: string, init?: RequestInit) => Response): {
	fetch: FetchImpl;
	urls: string[];
	inits: (RequestInit | undefined)[];
} {
	const urls: string[] = [];
	const inits: (RequestInit | undefined)[] = [];
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		urls.push(url);
		inits.push(init);
		return handler(url, init);
	}) as FetchImpl;
	return { fetch, urls, inits };
}

/** Only the `/usage` poll requests, without the profile/fast-mode side probes. */
export function plainUsageUrls(urls: readonly string[]): string[] {
	return urls.filter(url => {
		const parsed = new URL(url);
		return parsed.pathname.endsWith("/usage") && parsed.search === "";
	});
}

export function claudeParams(baseUrl?: string) {
	return {
		provider: "anthropic" as const,
		credential: {
			type: "oauth" as const,
			accessToken: "oat-test",
			refreshToken: "refresh-test",
			accountId: "account_test",
			email: "user@example.com",
			expiresAt: Date.now() + 60_000,
		},
		...(baseUrl === undefined ? {} : { baseUrl }),
	};
}

/** Run one Claude usage poll with instant retries. */
export function claudeUsage(
	fetch: FetchImpl,
	options: { baseUrl?: string; signal?: AbortSignal } & Partial<UsageFetchContext> = {},
): Promise<UsageReport | null> {
	const { baseUrl, signal, ...ctx } = options;
	return claudeUsageProvider.fetchUsage(
		{ ...claudeParams(baseUrl), ...(signal ? { signal } : {}) },
		{ fetch, retryWait: async () => {}, ...ctx },
	);
}

export function previousClaudeReport(metadata: Record<string, unknown>): UsageReport {
	return { provider: "anthropic", fetchedAt: Date.now() - 60_000, limits: [], metadata };
}

export type Body = Record<string, unknown>;

/** Fetch that records each parsed JSON request body and answers via `respond(body, attempt)` (1-based). */
export function bodyFetch(respond: (body: Body, attempt: number) => Response): { fetch: FetchImpl; bodies: Body[] } {
	const bodies: Body[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Body;
		bodies.push(body);
		return respond(body, bodies.length);
	};
	return { fetch, bodies };
}

export function sseResponse(events: unknown[]): Response {
	const data = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}`);
	return new Response(`${data.join("\n\n")}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

/** A Chat Completions stream that answers `text` and stops. */
export function chatSse(text = "ok"): Response {
	const chunk = (delta: unknown, finish_reason?: string) => ({
		id: "chatcmpl-test",
		object: "chat.completion.chunk",
		created: 0,
		model: "test",
		choices: [{ index: 0, delta, ...(finish_reason ? { finish_reason } : {}) }],
	});
	return sseResponse([chunk({ content: text }), chunk({}, "stop"), "[DONE]"]);
}

/** A Responses API stream that answers `text` and completes. */
export function responsesSse(text = "ok", serviceTier?: string): Response {
	const message = (status: string, content: unknown[]) => ({
		type: "message",
		id: "msg_1",
		role: "assistant",
		status,
		content,
	});
	const part = { item_id: "msg_1", output_index: 0, content_index: 0 };
	return sseResponse([
		{ type: "response.output_item.added", output_index: 0, item: message("in_progress", []) },
		{ type: "response.content_part.added", ...part, part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", ...part, delta: text },
		{ type: "response.output_text.done", ...part, text },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: message("completed", [{ type: "output_text", text }]),
		},
		{
			type: "response.completed",
			response: {
				id: "resp_1",
				status: "completed",
				service_tier: serviceTier,
				usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	]);
}

/** Start a stream with an already-aborted signal and resolve with the payload it would have sent. */
export function capturePayload<M, O extends { signal?: AbortSignal; onPayload?: (payload: unknown) => unknown }>(
	stream: (model: M, context: Context, options: O) => unknown,
	model: M,
	context: Context,
	options: O,
): Promise<Body> {
	const { promise, resolve } = Promise.withResolvers<Body>();
	stream(model, context, {
		apiKey: "test-key",
		...options,
		signal: AbortSignal.abort(),
		onPayload: payload => resolve(payload as Body),
	});
	return promise;
}
