import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, Context, Message } from "@oh-my-pi/pi-ai/types";
import { applyGlyphCodec } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const MODEL = testModel("anthropic-messages", "anthropic", "claude-fable-5-1", {
	baseUrl: "https://api.anthropic.com",
	input: ["text", "image"],
	contextWindow: 1_000_000,
	maxTokens: 128_000,
});

type WireMessage = { role: string; content: unknown; output_config?: { effort?: string }; clear_at?: string };
type Payload = {
	output_config?: { effort?: string };
	messages: WireMessage[];
	tools?: { name: string; defer_loading?: boolean }[];
};

let clock = 1;
function user(text: string, steering?: boolean): Message {
	return { role: "user", content: [{ type: "text", text }], attribution: "user", steering, timestamp: clock++ };
}
function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return assistantMessage(content, { model: MODEL.id, stopReason, timestamp: clock++ });
}
function reply(text: string): AssistantMessage {
	return assistant(
		[
			{ type: "thinking", thinking: `thinking about ${text}`, thinkingSignature: `sig-${text}` },
			{ type: "text", text },
		],
		"stop",
	);
}
function tool(name: string): NonNullable<Context["tools"]>[number] {
	return { name, description: `${name} tool`, parameters: { type: "object", properties: {} } };
}

type Turn = { payload: Payload; message: AssistantMessage };

/**
 * Builds one request through the real param path. `message` is the terminal
 * message; its `requestControls` go on the reply appended for the next turn.
 */
async function capture(
	messages: Message[],
	reasoning: Effort,
	options: {
		sessionId?: string;
		tools?: Context["tools"];
		inactiveTools?: Context["tools"];
		supersededTools?: Context["tools"];
	} = {},
): Promise<Turn> {
	let payload: Payload | undefined;
	const controller = new AbortController();
	controller.abort();
	const message = await streamAnthropic(
		MODEL,
		applyGlyphCodec({
			systemPrompt: ["Stable system prompt."],
			messages,
			tools: options.tools ?? [tool("read")],
			inactiveTools: options.inactiveTools,
			supersededTools: options.supersededTools,
		}).context,
		{
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			signal: controller.signal,
			thinkingEnabled: true,
			reasoning,
			sessionId: options.sessionId ?? "session",
			onPayload: captured => {
				payload = captured as Payload;
			},
		},
	).result();
	if (!payload) throw new Error("expected a built payload");
	return { payload, message };
}

/** `message` as the response to `turn`'s request. */
function answering<T extends AssistantMessage>(message: T, turn: Turn): T {
	return { ...message, requestControls: turn.message.requestControls };
}

/** Wire tool name `turn` declared for `name` (OAuth prefixes tool names). */
function wireName(turn: Turn, index: number): string {
	const name = turn.payload.tools?.[index]?.name;
	if (!name) throw new Error(`expected declared tool ${index}`);
	return name;
}

/** Tool definitions the payload's system messages carry by value, in order. */
function inlineDefinitions(payload: Payload): { name: string; description: string; input_schema: object }[] {
	return payload.messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content.flatMap(block => (block.tool?.type === "tool_definition" ? [block.tool.definition] : []))
			: [],
	);
}

function referencesTool(payload: Payload, name: string): boolean {
	return payload.messages.some(
		message =>
			Array.isArray(message.content) &&
			message.content.some(
				(block: { tool?: { type?: string; name?: string } }) =>
					block.tool?.type === "tool_reference" && block.tool.name === name,
			),
	);
}

/** Cache breakpoints move with the request; everything else must be byte-identical. */
function withoutCacheControl(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutCacheControl);
	if (value && typeof value === "object") {
		const source = value as Record<string, unknown>;
		const out: Record<string, unknown> = {};
		for (const key in source) {
			if (key !== "cache_control") out[key] = withoutCacheControl(source[key]);
		}
		return out;
	}
	return value;
}

/**
 * A continuation must keep the top-level effort and replay every wire message
 * the earlier request already sent (materialized `role: "system"` controls
 * included) byte for byte; cache breakpoints may move.
 */
function expectCacheStableContinuation(earlier: Payload, later: Payload): void {
	expect(later.output_config?.effort).toBe(earlier.output_config?.effort);
	const serialize = (message: WireMessage) => JSON.stringify(withoutCacheControl(message));
	expect(later.messages.slice(0, earlier.messages.length).map(serialize)).toEqual(earlier.messages.map(serialize));
}

/** Anthropic rejects a `system` message with content unless an assistant turn (or the end) follows. */
function expectValidSystemPlacement(payload: Payload): void {
	payload.messages.forEach((message, index) => {
		if (message.role !== "system" || !Array.isArray(message.content) || message.content.length === 0) return;
		const next = payload.messages.slice(index + 1).find(later => later.role !== "system");
		expect(next?.role ?? "end").not.toBe("user");
	});
}

/** First turn declares read+grep at high effort; the second withdraws grep and lowers effort. */
async function removeGrepAndLowerEffort() {
	const turn0 = [user("start")];
	const first = await capture(turn0, Effort.High, { tools: [tool("read"), tool("grep")] });
	const turn1 = [...turn0, answering(reply("ready"), first), user("continue")];
	const changed = await capture(turn1, Effort.Low, { tools: [tool("read")], inactiveTools: [tool("grep")] });
	return { first, turn1, changed };
}

describe("Anthropic controls derived from the transcript", () => {
	it("replays a tool removal and an effort change from records so the next turn is a cache-stable continuation", async () => {
		const { first, turn1, changed } = await removeGrepAndLowerEffort();

		expect(changed.payload.tools?.map(declared => declared.name)).toEqual([wireName(first, 0), wireName(first, 1)]);
		expect(changed.payload.output_config?.effort).toBe("high");
		expect(referencesTool(changed.payload, wireName(first, 1))).toBe(true);
		expect(changed.payload.messages.flatMap(message => message.output_config?.effort ?? [])).toEqual(["low"]);

		const next = await capture([...turn1, answering(reply("done"), changed), user("again")], Effort.Low, {
			tools: [tool("read")],
			inactiveTools: [tool("grep")],
		});
		expectCacheStableContinuation(changed.payload, next.payload);
	});

	it("gives a side request the main request's messages as a byte-identical prefix", async () => {
		const { first, turn1, changed } = await removeGrepAndLowerEffort();
		const history = [...turn1, answering(reply("done"), changed), user("again")];
		const options = { tools: [tool("read")], inactiveTools: [tool("grep")] };

		// Same tools and effort as the latest record: no tail control.
		const main = await capture(history, Effort.Low, options);
		const side = await capture([...history, user("side question")], Effort.Low, {
			...options,
			sessionId: "session:side:1",
		});

		expect(referencesTool(main.payload, wireName(first, 1))).toBe(true);
		expect(main.payload.messages.at(-1)?.role).toBe("user");
		expect(withoutCacheControl(side.payload.tools)).toEqual(withoutCacheControl(main.payload.tools));
		expectCacheStableContinuation(main.payload, side.payload);
	});

	it("declares an inactive tool deferred from the first request, so activating it leaves the declaration unchanged", async () => {
		const turn0 = [user("start")];
		const first = await capture(turn0, Effort.Low, { tools: [tool("read")], inactiveTools: [tool("goal")] });
		expect(first.payload.tools?.map(declared => declared.defer_loading)).toEqual([undefined, true]);

		const turn1 = [...turn0, answering(reply("ready"), first), user("/goal ship it")];
		const activated = await capture(turn1, Effort.Low, { tools: [tool("read"), tool("goal")] });
		// Anthropic re-writes the system and message caches when the tool declaration changes.
		expect(withoutCacheControl(activated.payload.tools)).toEqual(withoutCacheControl(first.payload.tools));
		expect(referencesTool(activated.payload, wireName(first, 1))).toBe(true);
		expectCacheStableContinuation(first.payload, activated.payload);
	});

	it("drops a declared tool whose definition is no longer available", async () => {
		const turn0 = [user("start")];
		const first = await capture(turn0, Effort.High, { tools: [tool("read"), tool("grep")] });
		const grep = wireName(first, 1);
		const next = await capture([...turn0, answering(reply("ready"), first), user("continue")], Effort.High, {
			tools: [tool("read")],
		});

		expect(next.payload.tools?.map(declared => declared.name)).toEqual([wireName(first, 0)]);
		expect(referencesTool(next.payload, grep)).toBe(false);
	});

	it("sends a redefined tool by value after the history, once, and keeps the declaration byte-stable", async () => {
		const read = tool("read");
		const redefined = {
			...read,
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		};
		const turn0 = [user("start")];
		const first = await capture(turn0, Effort.Low, { tools: [read, tool("grep")] });
		const turn1 = [...turn0, answering(reply("ready"), first), user("continue")];
		const changed = await capture(turn1, Effort.Low, {
			tools: [redefined, tool("grep")],
			supersededTools: [read],
		});

		expect(withoutCacheControl(changed.payload.tools)).toEqual(withoutCacheControl(first.payload.tools));
		expectCacheStableContinuation(first.payload, changed.payload);
		expectValidSystemPlacement(changed.payload);
		expect(inlineDefinitions(changed.payload)).toMatchObject([
			{ name: wireName(first, 0), input_schema: { required: ["path"] } },
		]);

		// The records come back from the session file on a resume.
		const turn2: Message[] = [
			...turn1,
			...(JSON.parse(JSON.stringify([answering(reply("done"), changed)])) as Message[]),
			user("again"),
		];
		const next = await capture(turn2, Effort.Low, { tools: [redefined, tool("grep")], supersededTools: [read] });
		expect(withoutCacheControl(next.payload.tools)).toEqual(withoutCacheControl(first.payload.tools));
		expectCacheStableContinuation(changed.payload, next.payload);
		expect(inlineDefinitions(next.payload)).toHaveLength(1);

		// Changed back: the declaration is no longer what the model was last told.
		const reverted = await capture(turn2, Effort.Low, { tools: [read, tool("grep")], supersededTools: [read] });
		expectCacheStableContinuation(changed.payload, reverted.payload);
		expect(inlineDefinitions(reverted.payload).at(-1)).toMatchObject({ input_schema: { properties: {} } });
		expect(inlineDefinitions(reverted.payload)).toHaveLength(2);
	});

	it.each([true, false])("advertises inline tools only on requests that define one (OAuth: %s)", async isOAuth => {
		const read = tool("read");
		const redefined = { ...read, description: "read, reloaded" };
		const first = await capture([user("start")], Effort.Low, { tools: [read] });
		const messages = [user("start"), answering(reply("ready"), first), user("continue")];
		const betas: string[] = [];
		const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
			betas.push(new Headers(init?.headers).get("anthropic-beta") ?? "");
			return Response.json(
				{ type: "error", error: { type: "invalid_request_error", message: "x" } },
				{ status: 400 },
			);
		}) as typeof fetch;
		const apiKey = isOAuth ? "sk-ant-oat-test" : "sk-ant-api-test";
		for (const context of [
			{ messages, tools: [read] },
			{ messages, tools: [redefined], supersededTools: [read] },
		]) {
			await streamAnthropic(MODEL, context, { apiKey, isOAuth, fetch: fetchMock }).result();
		}
		expect(betas.map(beta => beta.includes("inline-tools-2026-09-15"))).toEqual([false, true]);
	});

	it.each([
		["the block", "messages.2.content.0.tool_addition.tool: Input tag 'tool_definition' found"],
		["the beta", "Unexpected value(s) `inline-tools-2026-09-15` for the `anthropic-beta` header"],
		["its position", "messages.3: invalid content"],
	])("redeclares its tools for the session when the API refuses %s", async (_label, refusal) => {
		const read = tool("read");
		const redefined = { ...read, description: "read, reloaded" };
		const first = await capture([user("start")], Effort.Low, { tools: [read] });
		const messages = [user("start"), answering(reply("ready"), first), user("continue")];
		const bodies: Payload[] = [];
		const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
			bodies.push(JSON.parse(requestBodyText(init) ?? "{}"));
			// The redeclared request is refused for something else, which ends the attempt.
			const message = inlineDefinitions(bodies.at(-1)!).length > 0 ? refusal : "stop here";
			return Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 });
		}) as typeof fetch;
		const latches: string[] = [];
		const options = {
			apiKey: "sk-ant-api-test",
			isOAuth: false,
			fetch: fetchMock,
			providerSessionState: new Map(),
			onProviderLatch: (latch: { name: string }) => void latches.push(latch.name),
		};
		const context = { messages, tools: [redefined], supersededTools: [read] };
		await streamAnthropic(MODEL, context, options).result();
		await streamAnthropic(MODEL, context, options).result();

		// Refused once, redeclared at the top level, and never sent inline again.
		expect(bodies.map(body => inlineDefinitions(body).length)).toEqual([1, 0, 0]);
		expect(bodies[1]!.tools).toMatchObject([{ description: "read, reloaded" }]);
		expect(latches).toEqual(["inline-tools"]);
	});

	it("offers a redefined tool by value again after it was withdrawn", async () => {
		const read = tool("read");
		const grep = tool("grep");
		const redefined = { ...grep, description: "grep, reloaded" };
		const history: Message[] = [user("start")];
		const send = async (text: string, options: Parameters<typeof capture>[2]) => {
			const turn = await capture(history, Effort.Low, options);
			history.push(answering(reply(text), turn), user(`after ${text}`));
			return turn;
		};
		await send("one", { tools: [read, grep] });
		await send("two", { tools: [read, redefined], supersededTools: [grep] });
		const withdrawn = await send("three", { tools: [read], inactiveTools: [redefined], supersededTools: [grep] });
		expect(withdrawn.payload.tools?.[1]).toMatchObject({ description: "grep tool" });
		const restored = await send("four", { tools: [read, redefined], supersededTools: [grep] });

		expectCacheStableContinuation(withdrawn.payload, restored.payload);
		expect(inlineDefinitions(restored.payload).map(definition => definition.description)).toEqual([
			"grep, reloaded",
			"grep, reloaded",
		]);
	});

	const ICON = "\ue0a0";
	const iconTool = (name: string) => ({ ...tool(name), description: `${name} ${ICON}` });
	const reloaded = (name: string, description: string) => ({ ...tool(name), description });
	type ToolLists = Pick<Context, "tools" | "inactiveTools" | "supersededTools">;
	it.each<{ change: string; before: ToolLists; after: ToolLists; definitions: number }>([
		{
			change: "an icon description redefined without one",
			before: { tools: [iconTool("read"), tool("grep")] },
			after: { tools: [reloaded("read", "reloaded"), tool("grep")], supersededTools: [iconTool("read")] },
			definitions: 1,
		},
		{
			change: "a plain description redefined with an icon",
			before: { tools: [tool("read"), tool("grep")] },
			after: { tools: [reloaded("read", `reloaded ${ICON}`), tool("grep")], supersededTools: [tool("read")] },
			definitions: 1,
		},
		{
			change: "the later of two icon descriptions redefined",
			before: { tools: [iconTool("read"), iconTool("grep")] },
			after: { tools: [iconTool("read"), reloaded("grep", "reloaded")], supersededTools: [iconTool("grep")] },
			definitions: 1,
		},
		{
			change: "the first of two icon tools withdrawn",
			before: { tools: [iconTool("read"), iconTool("grep")] },
			after: { tools: [iconTool("grep")], inactiveTools: [iconTool("read")] },
			definitions: 0,
		},
	])("keeps the cached prefix when icons are encoded: $change", async ({ before, after, definitions }) => {
		const turn0 = [user(`start ${ICON}`)];
		const first = await capture(turn0, Effort.Low, before);
		const turn1 = [...turn0, answering(reply("ready"), first), user("continue")];
		const changed = await capture(turn1, Effort.Low, after);
		const turn2 = [...turn1, answering(reply("done"), changed), user(`again ${ICON}`)];
		const next = await capture(turn2, Effort.Low, after);

		expect(JSON.stringify(first.payload)).not.toContain(ICON);
		for (const [earlier, later] of [
			[first, changed],
			[changed, next],
		] as const) {
			expect(withoutCacheControl(later.payload.tools)).toEqual(withoutCacheControl(earlier.payload.tools));
			expectCacheStableContinuation(earlier.payload, later.payload);
		}
		// The recorded definition matches the live one, so it is replayed and not sent again.
		expect(inlineDefinitions(next.payload)).toHaveLength(definitions);
	});

	it.each<{ text: string; history: () => Message[] }>([
		{
			text: "a tool result dropped with its call",
			history: () => [
				user("which icon?"),
				assistant(
					[
						{ type: "text", text: `it is ${ICON}` },
						{ type: "toolCall", id: "toolu_1", name: "bad name!", arguments: {} },
					],
					"toolUse",
				),
				toolResultMessage("toolu_1", "Tool bad name! not found", { toolName: "bad name!", isError: true }),
			],
		},
		{
			text: "a message cleared at the next user message",
			history: () => [
				user("show the icon"),
				assistant([{ type: "toolCall", id: "toolu_1", name: "read", arguments: { path: ICON } }], "toolUse"),
				toolResultMessage("toolu_1", "", { content: [] }),
				{
					role: "developer",
					content: [{ type: "text", text: "brief" }],
					providerPayload: { type: "anthropicMessage", clearAt: "next_user_message" },
					timestamp: clock++,
				},
			],
		},
		{
			text: "a summary replaced by its compaction block",
			history: () => [
				{
					role: "user",
					content: `summary ${ICON}`,
					providerPayload: {
						type: "anthropicCompaction",
						provider: MODEL.provider,
						content: "summary",
						signature: "sig-summary",
					},
					timestamp: clock++,
				},
			],
		},
	])("explains icon tokens in text Claude keeps, not only in $text", async ({ history }) => {
		const messages = [...history(), reply("ok"), user(`again ${ICON}`)];
		const first = await capture(messages, Effort.Low);
		const next = await capture([...messages, answering(reply("done"), first), user(`more ${ICON}`)], Effort.Low);

		const explained = next.payload.messages.filter(
			message => message.clear_at === undefined && JSON.stringify(message).includes("<glyph-tokens>"),
		);
		expect(explained.map(message => JSON.stringify(message.content))).toEqual([expect.stringContaining("again ")]);
		expectCacheStableContinuation(first.payload, next.payload);
	});

	it("keeps a redefined tool's declaration when the transcript holds no record of it", async () => {
		const read = tool("read");
		const options = { tools: [{ ...read, description: "read, reloaded" }], supersededTools: [read] };
		const first = await capture([user("start")], Effort.Low, options);
		expect(inlineDefinitions(first.payload)).toMatchObject([{ description: "read, reloaded" }]);
		const next = await capture(
			[user("start"), answering(reply("ready"), first), user("continue")],
			Effort.Low,
			options,
		);

		expect(withoutCacheControl(next.payload.tools)).toEqual(withoutCacheControl(first.payload.tools));
		expect(next.payload.tools).toMatchObject([{ description: "read tool" }]);
		expect(inlineDefinitions(next.payload)).toHaveLength(1);
	});

	it("defines a tool again after a compaction block that restores an older definition", async () => {
		const read = tool("read");
		const turn0 = [user("start")];
		const first = await capture(turn0, Effort.Low, { tools: [read, tool("grep")] });
		const summary: Message = {
			role: "user",
			content: "summary",
			timestamp: clock++,
			providerPayload: {
				type: "anthropicCompaction",
				provider: MODEL.provider,
				content: "summary",
				signature: "sig-summary",
				toolChanges: [
					{
						type: "tool_addition",
						tool: {
							type: "tool_definition",
							definition: { name: wireName(first, 0), description: "old", input_schema: { type: "object" } },
						},
					},
				],
			},
		};
		const compacted = [summary, answering(reply("ready"), first), user("continue")];
		const next = await capture(compacted, Effort.Low, { tools: [read, tool("grep")] });

		expect(inlineDefinitions(next.payload)).toMatchObject([{ description: "read tool" }]);
	});

	it("loads the tools a tool-less conversation gains instead of deferring all of them", async () => {
		const turn0 = [user("start")];
		const first = await capture(turn0, Effort.Low, { tools: [] });
		const turn1 = [...turn0, answering(reply("ready"), first), user("continue")];
		const gained = await capture(turn1, Effort.Low, { tools: [tool("read"), tool("grep")] });

		expect(gained.payload.tools?.map(declared => declared.defer_loading)).toEqual([undefined, undefined]);
		expectValidSystemPlacement(gained.payload);
		const next = await capture([...turn1, answering(reply("done"), gained), user("again")], Effort.Low, {
			tools: [tool("read"), tool("grep")],
		});
		expectCacheStableContinuation(gained.payload, next.payload);
	});

	it("moves an interrupted request's tool control past the steer and keeps it there once answered", async () => {
		const turn0 = [user("start")];
		const first = await capture(turn0, Effort.Low, { tools: [tool("read"), tool("grep")] });
		const loop = [
			...turn0,
			answering(
				assistant(
					[
						{ type: "thinking", thinking: "reading", thinkingSignature: "sig-read" },
						{ type: "toolCall", id: "call_1", name: "read", arguments: {} },
					],
					"toolUse",
				),
				first,
			),
			toolResultMessage("call_1", "file contents", { timestamp: clock++ }),
		];
		const withdrawn = { tools: [tool("read")], inactiveTools: [tool("grep")] };
		// `grep` leaves the roster: a `tool_removal` control is sent after the tool result.
		const toolChange = await capture(loop, Effort.Low, withdrawn);
		// The user interrupts that request before any output and steers with a different effort.
		const steeredHistory = [
			...loop,
			answering(assistant([], "aborted"), toolChange),
			user("stop, do it differently", true),
		];
		const steered = await capture(steeredHistory, Effort.Medium, withdrawn);

		// The empty interrupted reply is not replayed, so the removal moves to the
		// steer's reply; everything the interrupted request sent before it stays.
		const sent = toolChange.payload.messages;
		expectCacheStableContinuation({ ...toolChange.payload, messages: sent.slice(0, -1) }, steered.payload);
		expect(withoutCacheControl(steered.payload.messages.at(-1))).toEqual(withoutCacheControl(sent.at(-1)));
		expectValidSystemPlacement(steered.payload);
		// The steer's effort goes out exactly once, as its own control message.
		expect(steered.payload.messages.flatMap(message => message.output_config?.effort ?? [])).toEqual(["medium"]);

		const next = await capture(
			[...steeredHistory, answering(reply("redone"), steered), user("thanks")],
			Effort.Medium,
			withdrawn,
		);
		expectCacheStableContinuation(steered.payload, next.payload);
		expectValidSystemPlacement(next.payload);
	});
});
