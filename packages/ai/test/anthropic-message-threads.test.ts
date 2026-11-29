import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ContentBlockParam, MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { AnthropicOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import type {
	AssistantMessage,
	Context,
	FetchImpl,
	Message,
	ProviderSessionState,
	TextContent,
} from "@oh-my-pi/pi-ai/types";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withOfficialAnthropicEndpoint } from "./helpers";
import { nestedChain } from "./helpers/deep-nesting";

const THREADS_BETA = "message-threads-2026-08-12";

const MODEL = buildModel({
	id: "claude-sonnet-4-6",
	name: "Claude Sonnet 4.6",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
});

const COMPACTION_MODEL = buildModel({
	id: "claude-fable-5",
	name: "Claude Fable 5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});

const TOOLS: Context["tools"] = [
	{
		name: "lookup",
		description: "Lookup a value",
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
];

interface SentRequest {
	body: MessageCreateParams;
	betas: string[];
}

type Reply = Response | ((body: MessageCreateParams) => Response);

function sseResponse(id: string, blocks: Array<Record<string, unknown>>, stopReason: string): Response {
	const events: Array<Record<string, unknown>> = [
		{ type: "message_start", message: { id, usage: { input_tokens: 10, output_tokens: 0 } } },
	];
	blocks.forEach((block, index) => {
		if (block.type === "text") {
			events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
			events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
		} else {
			events.push({ type: "content_block_start", index, content_block: { ...block, input: {} } });
			events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{}" } });
		}
		events.push({ type: "content_block_stop", index });
	});
	events.push(
		{ type: "message_delta", delta: { stop_reason: stopReason }, usage: { input_tokens: 10, output_tokens: 1 } },
		{ type: "message_stop" },
	);
	const body = `${events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}`).join("\n\n")}\n\n`;
	return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function textResponse(id: string, text: string): Response {
	return sseResponse(id, [{ type: "text", text }], "end_turn");
}

function errorResponse(status: number, message: string, errorCode?: string): Response {
	return new Response(
		JSON.stringify({
			type: "error",
			error: {
				type: status === 404 ? "not_found_error" : "invalid_request_error",
				message,
				...(errorCode ? { details: { error_code: errorCode } } : {}),
			},
		}),
		{ status, headers: { "Content-Type": "application/json" } },
	);
}

/** Fake Messages endpoint: answers each request with the next scripted reply (default: a text reply). */
function endpoint(script: Reply[] = []) {
	const sent: SentRequest[] = [];
	let replies = 0;
	const fetch: FetchImpl = async (_input, init) => {
		const body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
		const betas = (new Headers(init?.headers).get("anthropic-beta") ?? "").split(",").filter(Boolean);
		sent.push({ body, betas });
		const reply = script.shift() ?? textResponse(`msg_${++replies}`, `reply ${replies}`);
		return typeof reply === "function" ? reply(body) : reply;
	};
	return { fetch, sent };
}

/** One agent session: carries the transcript and the provider session state across turns. */
function session(fetch: FetchImpl, overrides: Partial<AnthropicOptions> = {}, model = MODEL) {
	const providerSessionState = new Map<string, ProviderSessionState>();
	const messages: Message[] = [];
	let systemPrompt = ["You are a precise assistant."];
	let tools = TOOLS;
	let timestamp = 0;
	return {
		messages,
		setSystemPrompt(prompt: string[]) {
			systemPrompt = prompt;
		},
		setTools(next: Context["tools"]) {
			tools = next;
		},
		async turn(content: string | TextContent[], extra: Message[] = []): Promise<AssistantMessage> {
			messages.push({ role: "user", content, timestamp: ++timestamp });
			const reply = await streamAnthropic(
				model,
				{ systemPrompt, messages: [...messages, ...extra], tools },
				{ apiKey: "sk-ant-api03-test", sessionId: "session-1", providerSessionState, fetch, ...overrides },
			).result();
			if (reply.stopReason !== "error") messages.push(reply);
			return reply;
		},
	};
}

function userTexts(body: MessageCreateParams): string[] {
	return body.messages.map(message =>
		typeof message.content === "string"
			? message.content
			: message.content.map(block => (block.type === "text" ? block.text : block.type)).join(""),
	);
}

withOfficialAnthropicEndpoint();

afterEach(() => {
	setSystemTime();
});

describe("anthropic message threads", () => {
	it.each(["sk-ant-api-test", "sk-ant-oat01-test"])("continues with only new messages for %s", async apiKey => {
		const { fetch, sent } = endpoint();
		const chat = session(fetch, { apiKey });
		await chat.turn("first");
		await chat.turn("second");

		const [create, next] = sent;
		expect(create.body.thread).toEqual({ type: "create" });
		expect(userTexts(create.body)).toEqual(["first"]);
		expect(create.betas).toContain(THREADS_BETA);
		expect([...next.betas].sort()).toEqual([...create.betas].sort());
		expect(next.body.thread).toEqual({ type: "continue", previous_message_id: "msg_1" });
		expect(userTexts(next.body)).toEqual(["second"]);
		if (apiKey.includes("oat01")) {
			// Billing attestation rehashes each body; the remaining system content is fixed.
			const system = (body: MessageCreateParams) => JSON.stringify(body.system).replace(/cch=[0-9a-f]{5}/g, "cch");
			expect(system(next.body)).toBe(system(create.body));
			expect(next.body.tools).toEqual(create.body.tools);
		} else {
			expect(next.body.system).toBeUndefined();
			expect(next.body.tools).toBeUndefined();
		}
	});

	it("starts a new thread when earlier history or a fixed field changed", async () => {
		const { fetch, sent } = endpoint();
		const chat = session(fetch);

		await chat.turn("first");
		chat.messages[0] = { role: "user", content: "first, edited", timestamp: 1 };
		await chat.turn("second");
		chat.setTools([...(TOOLS ?? []), { ...TOOLS![0], name: "lookup_more" }]);
		await chat.turn("third");
		await chat.turn("fourth");

		expect(sent.map(request => request.body.thread?.type)).toEqual(["create", "create", "create", "continue"]);
		expect(userTexts(sent[1].body)).toEqual(["first, edited", "reply 1", "second"]);
		expect(sent[3].body.thread).toEqual({ type: "continue", previous_message_id: "msg_3" });
	});

	it("starts a new thread once the server has dropped the previous one", async () => {
		const { fetch, sent } = endpoint();
		const chat = session(fetch);

		setSystemTime(new Date("2026-11-03T10:00:00Z"));
		await chat.turn("first");
		setSystemTime(new Date("2026-11-03T10:04:00Z"));
		await chat.turn("second");
		setSystemTime(new Date("2026-11-03T10:09:00Z"));
		await chat.turn("third");

		expect(sent.map(request => request.body.thread?.type)).toEqual(["create", "continue", "create"]);
		expect(userTexts(sent[2].body)).toEqual(["first", "reply 1", "second", "reply 2", "third"]);
	});

	it.each(["continue", "expire", "refuse"] as const)(
		"keeps cache breakpoints reachable after fan-out: %s",
		async mode => {
			// A 12-call fan-out passes the newest breakpoint's lookback limit.
			const calls = Array.from({ length: 12 }, (_, n) => ({ type: "tool_use", id: `toolu_${n}`, name: "lookup" }));
			const replies = [textResponse("msg_1", "one"), sseResponse("msg_2", calls, "tool_use")];
			if (mode === "refuse") replies.push(errorResponse(404, "thread not found", "thread_not_found"));
			const { fetch, sent } = endpoint(replies);
			const chat = session(fetch);
			setSystemTime(new Date("2026-11-03T10:00:00Z"));
			await chat.turn("first");
			setSystemTime(new Date("2026-11-03T10:01:00Z"));
			await chat.turn("fan out");
			for (const call of calls) {
				chat.messages.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: `result ${call.id}` }],
					isError: false,
					timestamp: 9,
				});
			}
			if (mode === "expire") setSystemTime(new Date("2026-11-03T10:09:00Z"));
			const reply = await chat.turn("third");
			expect(reply.stopReason).toBe("stop");

			const continued = mode === "continue";
			const bodies = sent.map(request => request.body);
			const expected: Array<"create" | "continue"> =
				mode === "refuse"
					? ["create", "continue", "continue", "create"]
					: ["create", "continue", continued ? "continue" : "create"];
			expect(bodies.map(body => body.thread?.type)).toEqual(expected);
			const blocks = (body: MessageCreateParams): ContentBlockParam[] =>
				body.messages.flatMap(message =>
					typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content,
				);
			const marked = (body: MessageCreateParams) =>
				blocks(body).flatMap((block, i) => ("cache_control" in block && block.cache_control ? [i] : []));
			const last = bodies.at(-1)!;
			const content = blocks(last);
			const firstResult = content.findIndex(block => block.type === "tool_result");
			expect(marked(last)).toEqual(
				continued ? [0, content.length - 1] : expect.arrayContaining([firstResult, content.length - 1]),
			);
			if (continued) expect(marked(bodies[1])).toEqual([0]);
			else expect(userTexts(last)).toEqual(expect.arrayContaining(["first", "one", "fan out", "third"]));
			const fixed = continued ? bodies[0] : last;
			const breakpoints =
				JSON.stringify([fixed.system, fixed.tools, last.messages]).match(/"cache_control":\{/g) ?? [];
			expect(breakpoints.length).toBeLessThanOrEqual(4);
		},
	);

	it("stops threading the session after the server refuses threads", async () => {
		const { fetch, sent } = endpoint([
			errorResponse(400, "thread: unsupported for this organization", "thread_unsupported_request"),
		]);
		const chat = session(fetch);

		const reply = await chat.turn("first");
		await chat.turn("second");

		expect(reply.stopReason).toBe("stop");
		expect(sent.map(request => request.body.thread?.type)).toEqual(["create", undefined, undefined]);
		expect(sent[1].betas).not.toContain(THREADS_BETA);
		expect(userTexts(sent[2].body)).toEqual(["first", "reply 1", "second"]);
	});

	it("sends bodies that replay a signed compaction block without a thread", async () => {
		const { fetch, sent } = endpoint([
			textResponse("msg_before_compaction", "before compaction"),
			body =>
				body.thread
					? errorResponse(
							400,
							"thread: `thread` cannot be combined with a `compaction` block in `messages`",
							"thread_unsupported_request",
						)
					: textResponse("msg_after_compaction", "after compaction"),
		]);
		const chat = session(fetch, {}, COMPACTION_MODEL);
		const summary = "## Goal\nAudit the handlers.\n\n## Next Steps\nContinue with chunk 11.";

		await chat.turn("before compaction");
		chat.messages.push({
			role: "user",
			content: `<summary>${summary}</summary>`,
			providerPayload: {
				type: "anthropicCompaction",
				provider: "anthropic",
				content: summary,
				exactTail: true,
				signature: "sig_opaque_on_demand",
			},
			timestamp: 5,
		});
		const reply = await chat.turn("after compaction");
		await chat.turn("later");

		expect(reply.stopReason).toBe("stop");
		expect(sent[0].body.thread).toEqual({ type: "create" });
		expect(sent[0].betas).toContain(THREADS_BETA);
		const replays = sent.slice(1);
		expect(replays.map(request => request.body.thread)).toEqual([undefined, undefined]);
		expect(replays.every(request => !request.betas.includes(THREADS_BETA))).toBe(true);
		for (const { body } of replays) {
			expect(body.compaction).toBeUndefined();
			expect(body.context_management?.edits.some(edit => edit.type === "compact_20260112")).not.toBe(true);
			const blocks = body.messages.flatMap(message => (Array.isArray(message.content) ? message.content : []));
			expect(blocks.find(block => block.type === "compaction")).toMatchObject({
				type: "compaction",
				content: summary,
				signature: "sig_opaque_on_demand",
			});
		}
	});

	it("disables the thread only when the unthreaded resend after an unexplained 400 succeeds", async () => {
		const { fetch, sent } = endpoint([
			textResponse("msg_a", "one"),
			errorResponse(400, "messages: unexpected field"),
		]);
		const chat = session(fetch);

		await chat.turn("first");
		const reply = await chat.turn("second");
		await chat.turn("third");

		expect(reply.stopReason).toBe("stop");
		expect(sent.map(request => request.body.thread?.type)).toEqual(["create", "continue", undefined, undefined]);
	});

	it("sends per-call requests without a thread and continues the session thread after them", async () => {
		const { fetch, sent } = endpoint();
		const chat = session(fetch);

		await chat.turn("first");
		const reminder: Message = { role: "developer", content: "per-call reminder", timestamp: 99 };
		markPerCallContextMessage(reminder);
		await chat.turn("second", [reminder]);
		await chat.turn("third");

		expect(sent.map(request => request.body.thread?.type)).toEqual(["create", undefined, "continue"]);
		expect(sent[1].betas).not.toContain(THREADS_BETA);
		expect(sent[2].body.thread).toEqual({ type: "continue", previous_message_id: "msg_1" });
		expect(userTexts(sent[2].body)).toEqual(["second", "reply 2", "third"]);
	});

	it("honors statefulResponses: false", async () => {
		const { fetch, sent } = endpoint();
		const chat = session(fetch, { statefulResponses: false });

		await chat.turn("first");
		await chat.turn("second");

		expect(sent.map(request => request.body.thread)).toEqual([undefined, undefined]);
		expect(sent.every(request => !request.betas.includes(THREADS_BETA))).toBe(true);
	});

	// A tool call's arguments are any JSON, as deep as a transcript line holds. An extension `context` handler hands each
	// request a copy of the history, so the next request holds the call as new objects, past where `Bun.deepEquals`
	// runs out of stack.
	it("continues a thread whose history holds a tool call nested 50,000 levels", async () => {
		const { fetch, sent } = endpoint();
		const chat = session(fetch);
		const deepCall = (): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "toolCall", id: "toolu_deep", name: "lookup", arguments: nestedChain() }],
			api: MODEL.api,
			provider: MODEL.provider,
			model: MODEL.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 0,
		});
		chat.messages.push({ role: "user", content: "look it up", timestamp: 0 }, deepCall(), {
			role: "toolResult",
			toolCallId: "toolu_deep",
			toolName: "lookup",
			content: [{ type: "text", text: "found" }],
			isError: false,
			timestamp: 0,
		});
		await chat.turn("first");
		chat.messages[1] = deepCall();
		const reply = await chat.turn("second");

		expect(reply.stopReason).toBe("stop");
		expect(sent.map(request => request.body.thread?.type)).toEqual(["create", "continue"]);
	});
});
