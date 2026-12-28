import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai/types";

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

export function assistant(
	content: AssistantMessage["content"],
	overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: 0,
		...overrides,
	};
}

export function sseResponse(
	events: readonly unknown[],
	options: { done?: boolean; headers?: Record<string, string>; status?: number } = {},
): Response {
	const frames = events.map(event => `data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`);
	if (options.done) frames.push("data: [DONE]\n\n");
	const headers = new Headers(options.headers);
	headers.set("content-type", "text/event-stream");
	return new Response(frames.join(""), { status: options.status ?? 200, headers });
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}
