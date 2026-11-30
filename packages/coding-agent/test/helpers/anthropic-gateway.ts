import { vi } from "bun:test";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./fetch-mock";

/** An Anthropic gateway reached on a `.local` host, configured as a deployment's `models.yml` declares it. */
export const GATEWAY = "http://gateway.test.local:4000";

/** The gateway's `models.yml`: claude-opus-5-5 behind an API key. */
export function gatewayModelsYml(): string {
	return `providers:
  anthropic:
    baseUrl: ${GATEWAY}
    api: anthropic-messages
    auth: apiKey
    apiKey: gateway-test-key
    models:
      - {id: claude-opus-5-5, name: Claude Opus 5.5, reasoning: true, input: [text, image], contextWindow: 1000000, maxTokens: 128000, cost: {input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5}}
`;
}

/** A `/v1/messages` request body, as far as the tests read it. */
export interface MessagesRequest {
	system?: unknown;
	tools?: unknown[];
	messages: unknown[];
}

/** A streamed text reply, `seen <turn>`, that wrote 100 tokens to the prompt cache. */
export function answer(turn: number): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: `msg_${turn}`,
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-opus-5-5",
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 100 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `seen ${turn}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Cache breakpoints follow the end of each request, so they are left out of the comparison. */
export function withoutCacheControl(value: unknown): string {
	return JSON.stringify(value, (key, inner) => (key === "cache_control" ? undefined : inner));
}

/** How many times `value`, without its cache breakpoints, carries `text`. */
export function copiesIn(value: unknown, text: string): number {
	return withoutCacheControl(value).split(text).length - 1;
}

/**
 * Whether `later` sends `earlier`'s prompt in cache order, tools, then system, then every message, with the same
 * bytes, so its cache lookup reads all of `earlier`'s prompt.
 */
export function continuesCachedPrompt(earlier: MessagesRequest, later: MessagesRequest): boolean {
	return (
		withoutCacheControl(later.tools) === withoutCacheControl(earlier.tools) &&
		withoutCacheControl(later.system) === withoutCacheControl(earlier.system) &&
		withoutCacheControl(later.messages.slice(0, earlier.messages.length)) === withoutCacheControl(earlier.messages)
	);
}

/** The parts of a request in the order a prompt cache reads them. */
const CACHE_ORDER = ["tools", "system", "messages"] as const;

const utf8 = new TextEncoder();

/**
 * Where `later` stops sending `earlier`'s prompt in the order {@link continuesCachedPrompt} reads it, each tool, system
 * block and message without its cache breakpoints, as `first difference at byte <n> in <part> block <i>`: the UTF-8
 * offset into that serialization, and the item there (of the part that comes first where the two have items of different
 * parts). Undefined when `later` sends all of it. A row that asserts {@link continuesCachedPrompt} prints it on failure.
 */
export function firstPromptDifference(earlier: MessagesRequest, later: MessagesRequest): string | undefined {
	const items = (request: MessagesRequest) =>
		CACHE_ORDER.flatMap(part => {
			const value: unknown = request[part] ?? [];
			return (Array.isArray(value) ? value : [value]).map((item: unknown, block) => ({
				part,
				block,
				bytes: utf8.encode(withoutCacheControl(item)),
			}));
		});
	const after = items(later);
	let offset = 0;
	for (const [index, was] of items(earlier).entries()) {
		const now = after[index] ?? { part: was.part, block: was.block, bytes: new Uint8Array() };
		let shared = 0;
		while (shared < was.bytes.length && was.bytes[shared] === now.bytes[shared]) shared++;
		if (now.part !== was.part || shared !== was.bytes.length || now.bytes.length !== was.bytes.length) {
			const named = CACHE_ORDER.indexOf(now.part) < CACHE_ORDER.indexOf(was.part) ? now : was;
			return `first difference at byte ${offset + shared} in ${named.part} block ${named.block}`;
		}
		offset += was.bytes.length;
	}
	return undefined;
}

/** The requests a {@link mockGatewayFetch} gateway received. */
export interface GatewayFetch {
	/** Each request body, oldest first. */
	requests: MessagesRequest[];
	/** Puts the real `fetch` back. */
	restore(): void;
}

/**
 * Spies on `fetch` as the gateway: each `/v1/messages` request is recorded and answered with `reply` of its 1-based
 * number; a request to any other URL throws.
 */
export function mockGatewayFetch(reply: (turn: number) => Response): GatewayFetch {
	const requests: MessagesRequest[] = [];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (input, init) => {
			if (String(input) !== `${GATEWAY}/v1/messages`) throw new Error(`Unexpected request to ${String(input)}`);
			requests.push(JSON.parse(requestBodyText(init) ?? "{}"));
			return reply(requests.length);
		}),
	);
	return { requests, restore: () => spy.mockRestore() };
}

/**
 * The `createAgentSession` options every gateway test passes: `tempDir` as its working and agent directory, and no
 * extension discovery, prompt templates, slash commands, MCP, LSP or Python preflight.
 */
export function gatewaySessionOptions(tempDir: Pick<TempDir, "path">): CreateAgentSessionOptions {
	return {
		cwd: tempDir.path(),
		agentDir: tempDir.path(),
		disableExtensionDiscovery: true,
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	};
}
