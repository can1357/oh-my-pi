import { vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, FetchImpl, ModelSpec, Provider } from "@oh-my-pi/pi-catalog/types";

/** A zero-cost spec with neutral limits; `overrides` supply what the test is about. */
export function modelSpec<TApi extends Api>(
	id: string,
	api: TApi,
	provider: Provider,
	overrides: Partial<ModelSpec<TApi>> = {},
): ModelSpec<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.com",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	} as ModelSpec<TApi>;
}

/** A per-1M-token rate card. */
export const card = (input: number, output: number, cacheRead: number, cacheWrite = 0) => ({
	input,
	output,
	cacheRead,
	cacheWrite,
});

/** Runs `body` with a fresh temp directory removed afterwards. */
export async function withTempDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-test-"));
	try {
		return await body(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

export type ShowReply = Record<string, unknown> | Response;

/**
 * Fake Ollama host. `/api/tags` (cloud) and `/v1/models` (local OpenAI-compatible) list `models`;
 * `/api/show` answers `show(model)`. Records the models shown and each request's Authorization header.
 */
export function ollamaHost(
	models: readonly (string | { name?: string; model?: string })[],
	show: (model: string) => ShowReply = () => ({ capabilities: ["completion"] }),
) {
	const showCalls: string[] = [];
	const authorizations: (string | null)[] = [];
	const fetch: FetchImpl = vi.fn(async (input, init) => {
		const url = String(input);
		authorizations.push(new Headers(init?.headers).get("Authorization"));
		if (url.endsWith("/api/tags")) {
			return Response.json({ models: models.map(entry => (typeof entry === "string" ? { name: entry } : entry)) });
		}
		if (url.endsWith("/v1/models")) {
			return Response.json({ object: "list", data: models.map(id => ({ id, object: "model" })) });
		}
		if (url.endsWith("/api/show")) {
			const model = (JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "";
			showCalls.push(model);
			const reply = show(model);
			return reply instanceof Response ? reply : Response.json(reply);
		}
		throw new Error(`Unexpected URL: ${url}`);
	});
	return { fetch, showCalls, authorizations };
}

export function ndjsonResponse(lines: unknown[]): Response {
	return new Response(`${lines.map(line => JSON.stringify(line)).join("\n")}\n`, {
		headers: { "content-type": "application/x-ndjson" },
	});
}

const OK_CHAT = [
	{ message: { role: "assistant", content: "ok" }, done: false },
	{ done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 },
];

/** Ollama `/api/chat` stub: records each request (url, headers, JSON body) and streams `lines`. */
export function ollamaChat(lines: unknown[] = OK_CHAT) {
	const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	const fetch: FetchImpl = vi.fn(async (input, init) => {
		requests.push({
			url: String(input),
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
		});
		return ndjsonResponse(lines);
	});
	return { fetch, requests, body: () => requests.at(-1)?.body };
}
