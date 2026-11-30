/**
 * The general (API-key, non-OAuth) Anthropic path anchors a cache breakpoint on the
 * stable request head (last system block, last tool) besides the moving message tail;
 * without it, tail churn re-writes the whole tools+system prefix uncached. Cache order
 * is tools -> system -> messages with at most 4 breakpoints, so every capture also
 * asserts the budget. No network: a capturing fetch answers 400.
 */
import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams, TextBlockParam } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { AssistantMessage, CacheRetention, Context, Message, Model, ModelSpec, Tool } from "@oh-my-pi/pi-ai/types";
import { markPerCallContextMessage, markRepeatedPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { assistantMessage, toolResult } from "./helpers/tai8";

const MODEL_SPEC: ModelSpec<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};
const MODEL = buildModel(MODEL_SPEC);
const oauthModel = (id: string) => buildModel({ ...MODEL_SPEC, id, name: id });

const tool = (name: string): Tool => ({
	name,
	description: name,
	parameters: { type: "object", properties: {}, additionalProperties: false },
});
const CONTEXT: Context = {
	systemPrompt: ["You are a precise assistant.", "Follow the house style guide."],
	messages: [{ role: "user", content: "Use the tools", timestamp: 1 }],
	tools: [tool("lookup"), tool("compute")],
};

const anthropic = { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5" } as const;
const reply = (text: string, extra?: Partial<AssistantMessage>) =>
	assistantMessage([{ type: "text", text }], { ...anthropic, ...extra });
const user = (content: string, extra?: object): Message => ({ role: "user", content, timestamp: 0, ...extra });
const perCall = (content = "per-call context"): Message => {
	const message: Message = { role: "developer", content, timestamp: 0 };
	markPerCallContextMessage(message);
	return message;
};
/** `user i` / `assistant i` pairs for turns `from..to`; `turn` overrides the per-turn messages. */
const turns = (to: number, turn = (i: number): Message[] => [user(`user ${i}`), reply(`assistant ${i}`)], from = 1) =>
	Array.from({ length: to - from + 1 }, (_, index) => turn(from + index)).flat();

const hasCache = (block: unknown) => (block as { cache_control?: unknown }).cache_control != null;
const countBreakpoints = (body: MessageCreateParams) =>
	[
		...textSystem(body),
		...(body.tools ?? []),
		...body.messages.flatMap(m => (Array.isArray(m.content) ? m.content : [])),
	].filter(hasCache).length;
const textSystem = (body: MessageCreateParams): TextBlockParam[] =>
	Array.isArray(body.system) ? body.system.filter((block): block is TextBlockParam => typeof block !== "string") : [];
const cachedSystem = (body: MessageCreateParams) =>
	textSystem(body).flatMap((block, index) => (hasCache(block) ? [index] : []));
const cachedMessages = (body: MessageCreateParams) =>
	body.messages.flatMap((message, index) =>
		Array.isArray(message.content) && message.content.some(hasCache) ? [index] : [],
	);

async function capture(
	context: Partial<Context> = {},
	model: Model<"anthropic-messages"> = MODEL,
	cacheRetention?: CacheRetention,
): Promise<MessageCreateParams> {
	let body: MessageCreateParams | undefined;
	const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
		body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
		return Response.json(
			{ type: "error", error: { type: "invalid_request_error", message: "captured" } },
			{ status: 400 },
		);
	}) as typeof fetch;
	await streamAnthropic(
		model,
		{ ...CONTEXT, ...context },
		{ apiKey: "sk-ant-api-test", cacheRetention, fetch: fetchMock },
	)
		.result()
		.catch(() => undefined);
	if (!body) throw new Error("wire body was not captured");
	expect(countBreakpoints(body)).toBeLessThanOrEqual(4);
	return body;
}

/** One OAuth request aborted once built; `message.requestControls` go on the next turn's reply. */
async function captureTurn(model: Model<"anthropic-messages">, context: Context, sessionId: string) {
	const controller = new AbortController();
	let body: MessageCreateParams | undefined;
	const message = await streamAnthropic(model, context, {
		apiKey: "sk-ant-api-test",
		signal: controller.signal,
		isOAuth: true,
		sessionId,
		onPayload: payload => {
			body = payload as unknown as MessageCreateParams;
			controller.abort();
		},
	}).result();
	if (!body) throw new Error("wire body was not captured");
	expect(countBreakpoints(body)).toBeLessThanOrEqual(4);
	return { body, message };
}

describe("anthropic head caching (general API-key path)", () => {
	it("anchors only the last system block, the last tool, and the message tail", async () => {
		const body = await capture();
		expect(cachedSystem(body)).toEqual([1]);
		expect((body.tools ?? []).map(hasCache)).toEqual([false, true]);
		const tail = body.messages.at(-1)?.content;
		expect(Array.isArray(tail) && hasCache(tail.at(-1))).toBe(true);
	});

	it("adds no breakpoints when caching is disabled", async () => {
		expect(countBreakpoints(await capture({}, MODEL, "none"))).toBe(0);
	});

	// The interior per-call mark truncates the reusable prefix but must not freeze the tail.
	it("keeps the rolling tail breakpoint advancing past interior per-call context", async () => {
		const tail = async (count: number) => {
			const messages = [user("stable user"), reply("stable assistant"), perCall(), ...turns(count)];
			return Math.max(...cachedMessages(await capture({ messages })));
		};
		expect(await tail(16)).toBeGreaterThan(await tail(15));
	});

	// The mark splits a stable prefix (turns 1-20) from a rebuilt tail: the decimation
	// checkpoint (user 15 = 28) and sub-prefix anchor (assistant 20 = 39) sit behind it,
	// the rolling tail (assistant 32 = 64) after it, and nothing lands on the mark at 40.
	it("pins checkpoints across an interior per-call mark in a long conversation", async () => {
		const messages = [...turns(20), perCall(), ...turns(32, undefined, 21)];
		const body = await capture({ tools: [], messages });
		// 65 conversation messages plus the `Continue.` pad behind the trailing assistant.
		expect(body.messages).toHaveLength(66);
		expect(cachedMessages(body)).toEqual([28, 39, 64]);
		// A tool definition takes one breakpoint, so the sub-prefix anchor runs out of budget.
		expect(cachedMessages(await capture({ messages }))).toEqual([28, 64]);
	});

	it("shares the cached reply prefix between a side request and the next user turn", async () => {
		const persisted = [user("Fix the issue"), reply("Fixed.")];
		const side = await capture({
			messages: [...persisted, perCall("No tools"), perCall("Predict the next user message")],
		});
		const next = await capture({ messages: [...persisted, user("Review the test")] });

		expect(cachedMessages(side).filter(index => index >= 1)).toEqual([1]);
		expect(cachedMessages(next)).toContain(1);
		expect(side.messages[1]?.content).toEqual(next.messages[1]?.content);
	});

	// Only the prefix before the OLDEST mark repeats next request: 28 / 58 decimation inside
	// turns 1-32, 63 = assistant 32 before the oldest mark, 81 = rolling tail.
	it("bounds the stable prefix at the oldest of several per-call marks", async () => {
		const messages = [...turns(32), perCall(), ...turns(36, undefined, 33), perCall(), ...turns(40, undefined, 37)];
		expect(cachedMessages(await capture({ systemPrompt: [], tools: [], messages }))).toEqual([28, 58, 63, 81]);
	});

	// A per-call message the previous request sent with the same bytes at the same place (the agent marks it
	// repeated) is cached history: it must not cut the prefix as a per-call message does, and since its next copy
	// may differ, no breakpoint may land on it either.
	it("reads a repeated per-call message as history but never puts a breakpoint on it", async () => {
		const repeatedNote = (): Message => {
			const message = user("repeated note");
			markPerCallContextMessage(message);
			markRepeatedPerCallContextMessage(message);
			return message;
		};
		const breakpoints = async (messages: Message[]) =>
			cachedMessages(await capture({ systemPrompt: [], tools: [], messages }));

		// Before user 30 (index 58): 32 turns stay countable, so the checkpoints are user 15 (28) and user 30 (59),
		// with the rolling anchors on user 32 (63) and assistant 32 (64). As a mark it would leave the checkpoint on
		// user 15 and anchor 57; counted as a turn, the newer checkpoint would land on the note itself.
		expect(await breakpoints([...turns(29), repeatedNote(), ...turns(32, undefined, 30)])).toEqual([28, 59, 63, 64]);
		// Right before a per-call message that changed (after assistant 20, index 39): the anchor behind the mark
		// goes back past the note to assistant 20.
		const changed = [repeatedNote(), perCall("changed note")];
		expect(await breakpoints([...turns(20), ...changed, ...turns(32, undefined, 21)])).toEqual([28, 39, 64, 65]);
		// The newest message: the rolling anchors go on the two messages before it.
		expect(await breakpoints([...turns(1), user("user 2"), repeatedNote()])).toEqual([1, 2]);
	});

	// Consecutive tool results go out as one parameter. One changed per-call result makes it volatile, in either
	// order, so it cuts the prefix as a per-call message does; only all-repeated results leave it history.
	it("cuts at tool results merged into one parameter unless every one of them repeated", async () => {
		const result = (id: string, repeated: boolean): Message => {
			const message = toolResult(id, `result ${id}`, { toolName: "lookup" });
			markPerCallContextMessage(message);
			if (repeated) markRepeatedPerCallContextMessage(message);
			return message;
		};
		const toolCalls = assistantMessage(
			[
				{ type: "toolCall", id: "a", name: "lookup", arguments: {} },
				{ type: "toolCall", id: "b", name: "lookup", arguments: {} },
			],
			anthropic,
		);
		// Between assistant 20 and user 21: the tool calls, their two results (one parameter on the wire) and an
		// answer.
		const breakpoints = async (a: boolean, b: boolean) => {
			const messages = [
				...turns(20),
				toolCalls,
				result("a", a),
				result("b", b),
				reply("answer"),
				...turns(32, undefined, 21),
			];
			return cachedMessages(await capture({ systemPrompt: [], tools: [], messages }));
		};

		// The tool-call message before the results takes the breakpoint behind the cut (41).
		expect(await breakpoints(true, false)).toEqual([28, 41, 66, 67]);
		expect(await breakpoints(false, true)).toEqual([28, 41, 66, 67]);
		// Both repeated: the parameter is history, nothing cuts, and the checkpoints count all 32 turns.
		expect(await breakpoints(true, true)).toEqual([28, 62, 66, 67]);
	});

	it.each<[string, Message[], Partial<Context>, number[]]>([
		// Checkpoints land every 15 user turns (user 15 = 28) beside the tail.
		["20 turns", turns(20), {}, [28, 39]],
		["16 turns", turns(16), {}, [28, 31]],
		// The decimation anchor stays put while the tail advances.
		["17 turns", turns(17), {}, [28, 33]],
		// With a budget of 2 the latest checkpoint (user 30) wins.
		["35 turns", turns(35), {}, [58, 69]],
		// Without head breakpoints the budget of 4 keeps both checkpoints and the last two messages.
		["35 turns without head", turns(35), { systemPrompt: [], tools: [] }, [28, 58, 68, 69]],
		// A trailing thinking-only assistant cannot take cache_control; user 16 (30) does.
		[
			"a thinking-only trailing assistant",
			[
				...turns(15),
				user("user 16"),
				assistantMessage([{ type: "thinking", thinking: "long", thinkingSignature: "sig-1" }], anthropic),
			],
			{},
			[28, 30],
		],
	])("places decimation checkpoints for %s", async (_name, messages, context, expected) => {
		expect(cachedMessages(await capture({ ...context, messages }))).toEqual(expected);
	});

	const toolTurn =
		(isError: boolean) =>
		(i: number): Message[] => [
			user(`user ${i}`),
			assistantMessage([{ type: "toolCall", id: `call-${i}`, name: "lookup", arguments: {} }], anthropic),
			toolResult(`call-${i}`, `result ${i}`, {
				toolName: "lookup",
				isError,
				content: isError
					? [
							{ type: "text", text: `failure ${i}` },
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
						]
					: [{ type: "text", text: `result ${i}` }],
			}),
		];

	// Only real conversational user turns count toward the 15-turn checkpoint; wire `user`
	// messages that are not turns would shift the anchor (to `excluded`) if counted.
	it.each<[string, Message[], number, number, Model<"anthropic-messages">, (body: MessageCreateParams) => void]>([
		// Each turn is user, toolCall, toolResult: user 15 sits at 42, wire-user ordinal 15 at 21.
		[
			"tool_result messages",
			turns(15, toolTurn(false)),
			42,
			21,
			MODEL,
			body => expect(cachedMessages(body)).toContain(44),
		],
		// Images in an error tool result are hoisted behind it ([tool_result, text, image]),
		// so detection by `content[0]` must keep the message out of the count.
		[
			"error tool results with hoisted images",
			turns(15, toolTurn(true)),
			42,
			21,
			buildModel({ ...MODEL_SPEC, input: ["text", "image"] }),
			body => {
				const blocks = body.messages[2]?.content;
				expect(Array.isArray(blocks) && blocks[0]?.type).toBe("tool_result");
				expect(Array.isArray(blocks) && blocks.some(block => block.type === "image")).toBe(true);
			},
		],
		// Serialized as wire `user` on models without mid-conversation system support.
		[
			"a developer message",
			[{ role: "developer", content: "Policy.", timestamp: 0 }, ...turns(15)],
			29,
			27,
			MODEL,
			body => expect(body.messages[0]?.role).toBe("user"),
		],
		// Adjacent assistants force interior pads at 2, 6, 10, …
		[
			"interior Continue. pads",
			turns(15, i => [user(`user ${i}`), reply(`assistant ${i}a`), reply(`assistant ${i}b`)]),
			56,
			28,
			MODEL,
			body => expect(body.messages[2]).toMatchObject({ role: "user", content: "Continue." }),
		],
		// An orphan toolResult (after compaction) becomes a `<stale-tool-result>` user note.
		[
			"synthesized stale-tool-result notes",
			[toolResult("orphan-1", "gone", { toolName: "lookup" }), ...turns(15)],
			29,
			27,
			MODEL,
			body => expect(String(body.messages[0]?.content)).toContain("<stale-tool-result"),
		],
		// Compaction summaries carry `attribution: "agent"`, auto-continue `synthetic: true`.
		[
			"agent-authored user messages",
			[
				user("<compaction-summary>earlier</compaction-summary>", { attribution: "agent" }),
				user("auto-continue", { synthetic: true }),
				...turns(15),
			],
			30,
			26,
			MODEL,
			body => expect(body.messages.slice(0, 2).map(message => message.role)).toEqual(["user", "user"]),
		],
	])("does not count %s as conversational turns", async (_name, messages, anchored, excluded, model, checkWire) => {
		const body = await capture({ messages }, model);
		checkWire(body);
		expect(cachedMessages(body)).toContain(anchored);
		expect(cachedMessages(body)).not.toContain(excluded);
	});

	it("skips undecoratable trailing messages so tool-control turns keep a rolling tail breakpoint", async () => {
		const model = oauthModel("claude-fable-5-1");
		const extra = tool("extra");
		// Withdrawn `extra` stays declared through `inactiveTools`, so every other turn sends a tool control.
		const history: Message[] = [user("hello"), { role: "developer", content: "Policy.", timestamp: 0 }];
		let body: MessageCreateParams | undefined;
		for (let turn = 1; turn <= 32; turn++) {
			const tools =
				turn % 2 === 0
					? { tools: [...(CONTEXT.tools ?? []), extra] }
					: { tools: CONTEXT.tools, inactiveTools: [extra] };
			const captured = await captureTurn(
				model,
				{ systemPrompt: ["You are helpful."], messages: [...history], ...tools },
				"sess-1",
			);
			body = captured.body;
			history.push(
				reply(`answer ${turn}`, { requestControls: captured.message.requestControls }),
				user(`question ${turn}`),
			);
		}
		if (!body) throw new Error("wire body was not captured");
		const last = body.messages.length - 1;
		expect(cachedMessages(body)).toContain(last - 1);
		expect(cachedMessages(body)).not.toContain(last);
	});

	// 2 OAuth identity blocks + 2 stable blocks + 1 recall suffix: the anchor is the last
	// stable block; the pre-decorated identity block loses its breakpoint so both rolling
	// message breakpoints survive.
	it("keeps the head breakpoint on the stable prefix when the recall suffix refreshes", async () => {
		const model = oauthModel("claude-opus-5");
		const send = (recall: string, messages: Message[]) =>
			captureTurn(
				model,
				{ systemPrompt: ["You are helpful.", "House style.", recall], messages, tools: CONTEXT.tools },
				"sess-recall",
			);
		const first = await send("<memories>\nv1\n</memories>", [user("hello")]);
		const { body: after } = await send("<memories>\nv2\n</memories>", [
			user("hello"),
			reply("hi there", { requestControls: first.message.requestControls }),
			user("again"),
		]);

		expect(cachedSystem(after)).toEqual([textSystem(after).length - 2]);
		expect(cachedMessages(after)).toHaveLength(2);
		const stable = (body: MessageCreateParams) =>
			textSystem(body).flatMap(block => (block.text.startsWith("<memories>") ? [] : [block.text]));
		expect(stable(after)).toEqual(stable(first.body));
	});

	// Coding-agent layout: static prompt, cwd-derived project context, per-spawn role, recall.
	it("anchors before the first volatile segment so blocks appended behind it stay out of the cached head", async () => {
		const system = async (cwd: string, role: string) =>
			textSystem(
				await capture({
					systemPrompt: [
						"Static agent prompt.",
						`<project-context>\n<file path="${cwd}/AGENTS.md">rules</file>\n</project-context>`,
						role,
						"<memories>\nrecall\n</memories>",
					],
				}),
			);
		const first = await system("/work/a", "Role: spawn 1");
		const second = await system("/work/b", "Role: spawn 2");
		expect(first.flatMap((block, index) => (hasCache(block) ? [index] : []))).toEqual([0]);
		expect(second.flatMap((block, index) => (hasCache(block) ? [index] : []))).toEqual([0]);
		expect(second[0]).toEqual(first[0]);
	});

	// A message-prefix miss still reads tools + the whole system prompt from cache.
	it("spends the OAuth system breakpoint on the last system block without taking one from the messages", async () => {
		const { body } = await captureTurn(
			oauthModel("claude-opus-5"),
			{
				systemPrompt: ["You are helpful.", "House style."],
				messages: [user("hello"), reply("hi there"), user("again")],
				tools: CONTEXT.tools,
			},
			"sess-oauth-anchor",
		);
		expect(cachedSystem(body)).toEqual([textSystem(body).length - 1]);
		expect(cachedMessages(body)).toEqual([1, 2]);
	});

	it("falls back to tail anchoring when every system block is volatile", async () => {
		const body = await capture({
			systemPrompt: ["<memories>\nonly recall\n</memories>"],
			tools: [],
			messages: [user("hello")],
		});
		expect(cachedSystem(body)).toContain(textSystem(body).length - 1);
	});
});
