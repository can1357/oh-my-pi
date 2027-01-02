import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildParams,
	getOpenAIResponsesProviderSessionState,
	streamOpenAIResponses,
} from "@oh-my-pi/pi-ai/providers/openai-responses";
import { getOpenAIStrictToolsScope } from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	ResponsesWebSocketConnection,
	type ResponsesWebSocketExchange,
} from "@oh-my-pi/pi-ai/providers/responses-websocket-connection";
import type { AssistantMessage, Context, Message, ProviderSessionState, Tool } from "@oh-my-pi/pi-ai/types";
import { sse, textEvents } from "./fixtures/openai-responses-server";
import { assistantMessage, responsesModel, scriptedFetch } from "./helpers/tai4";

afterEach(() => {
	mock.restore();
});

const gpt54 = responsesModel({ id: "gpt-5.4" });
const proxied = responsesModel({ id: "gpt-5.4", provider: "proxy", baseUrl: "https://proxy.example/v1" });
const older = responsesModel({ id: "gpt-5.2" });

const tool = (name: string): Tool => ({ name, description: `${name} tool`, parameters: type({ value: "string" }) });
const read = tool("read");
const bash = tool("bash");
const grep = tool("grep");

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });

/** Builds one request and returns its wire tools, input and the reply carrying the request's record. */
function request(messages: Message[], tools: Tool[], model = gpt54, inactiveTools?: Tool[], supersededTools?: Tool[]) {
	const context = { systemPrompt: [], messages, tools, inactiveTools, supersededTools } as Context;
	const built = buildParams(model, context, undefined, undefined);
	const reply: AssistantMessage = assistantMessage(model, [{ type: "text", text: "ok" }], {
		responsesToolControls: built.responsesToolControls,
	});
	const input = built.params.input as unknown as Array<Record<string, unknown>>;
	return {
		tools: (built.params.tools ?? []).map(spec => (spec as { name: string }).name),
		input,
		additional: input
			.map((item, position) => ({ item, position }))
			.filter(({ item }) => item.type === "additional_tools")
			.map(({ item, position }) => ({
				position,
				names: (item.tools as Array<{ name: string }>).map(spec => spec.name),
			})),
		reply,
		built,
	};
}

describe("OpenAI Responses append-only tool declaration (additional_tools)", () => {
	it("keeps top-level tools byte-stable and adds a tool enabled mid-conversation in place", () => {
		const first = request([user("one")], [read, bash]);
		expect(first.tools).toEqual(["read", "bash"]);
		expect(first.additional).toEqual([]);

		const history: Message[] = [user("one"), first.reply, user("two")];
		const second = request(history, [read, bash, grep]);
		expect(JSON.stringify(second.built.params.tools)).toBe(JSON.stringify(first.built.params.tools));
		// The new tool rides an item at the end of the input, after the new user message.
		expect(second.additional).toEqual([{ position: second.input.length - 1, names: ["grep"] }]);
		expect(second.built.responsesToolControls).toEqual({
			messageIndex: 3,
			declared: ["read", "bash"],
			added: ["grep"],
		});

		// The next request replays the item where it was first sent: its input extends the previous one.
		const third = request([...history, second.reply, user("three")], [read, bash, grep]);
		expect(JSON.stringify(third.built.params.tools)).toBe(JSON.stringify(first.built.params.tools));
		expect(JSON.stringify(third.input.slice(0, second.input.length))).toBe(JSON.stringify(second.input));
		expect(third.additional.map(entry => entry.names)).toEqual([["grep"]]);
		expect(third.built.responsesToolControls?.added).toEqual([]);
	});

	it("defines a changed tool again after the history when an item added it, keeping the prefix byte-stable", () => {
		const reshaped: Tool = { ...bash, parameters: type({ command: "string" }) };
		const first = request([user("one")], [read]);
		const added = [user("one"), first.reply, user("two")];
		const second = request(added, [read, bash]);
		const history: Message[] = [...added, second.reply, user("three")];
		const third = request(history, [read, reshaped], gpt54, undefined, [bash]);
		expect(JSON.stringify(third.built.params.tools)).toBe(JSON.stringify(first.built.params.tools));
		expect(JSON.stringify(third.input.slice(0, second.input.length))).toBe(JSON.stringify(second.input));
		expect(third.additional.map(entry => entry.names)).toEqual([["bash"], ["bash"]]);
		expect(JSON.stringify(third.input.at(-1))).toContain("command");

		const fourth = request([...history, third.reply, user("four")], [read, reshaped], gpt54, undefined, [bash]);
		expect(JSON.stringify(fourth.input.slice(0, third.input.length))).toBe(JSON.stringify(third.input));
		expect(fourth.additional).toHaveLength(2);
	});

	it("replays in place a tool that changed again before a request first sent it", () => {
		const reshaped: Tool = { ...bash, parameters: type({ command: "string" }) };
		const first = request([user("one")], [read]);
		const history: Message[] = [user("one"), first.reply, user("two")];
		const second = request(history, [read, reshaped], gpt54, undefined, [bash]);
		history.push(second.reply, user("three"));
		const third = request(history, [read, reshaped], gpt54, undefined, [bash]);

		expect(third.additional).toEqual(second.additional);
		expect(JSON.stringify(third.input.slice(0, second.input.length))).toBe(JSON.stringify(second.input));
	});

	it("moves a changed top-level tool in the declaration, as the API ignores an item redefining it", () => {
		const reshaped: Tool = { ...bash, parameters: type({ command: "string" }) };
		const first = request([user("one")], [read, bash]);
		const second = request([user("one"), first.reply, user("two")], [read, reshaped], gpt54, undefined, [bash]);
		expect(second.additional).toEqual([]);
		expect(JSON.stringify(second.built.params.tools)).toContain("command");
	});

	it("keeps a withdrawn tool declared so the prefix does not move", () => {
		const first = request([user("one")], [read, bash]);
		const second = request([user("one"), first.reply, user("two")], [read], gpt54, [bash]);
		expect(JSON.stringify(second.built.params.tools)).toBe(JSON.stringify(first.built.params.tools));
		expect(second.additional).toEqual([]);
	});

	it("declares afresh when the recorded history was rewritten", () => {
		const first = request([user("one")], [read, bash]);
		// Compaction dropped the message before the reply: the record no longer sits at its own index.
		const rewritten = request([first.reply, user("two")], [read, grep]);
		expect(rewritten.tools).toEqual(["read", "grep"]);
		expect(rewritten.additional).toEqual([]);
	});

	it.each([
		["a proxy endpoint", proxied],
		["a model before GPT-5.4", older],
	])("changes top-level tools on %s, which do not take additional_tools", (_label, model) => {
		const first = request([user("one")], [read, bash], model);
		expect(first.built.responsesToolControls).toBeUndefined();
		const second = request([user("one"), first.reply, user("two")], [read, bash, grep], model);
		expect(second.tools).toEqual(["read", "bash", "grep"]);
		expect(second.additional).toEqual([]);
	});
});

describe("OpenAI Responses additional_tools rejection", () => {
	it("retries a rejected request redeclaring its tools, and keeps redeclaring for the session", async () => {
		const first = request([user("one")], [read, bash]);
		const history: Message[] = [user("one"), first.reply, user("two")];
		// The validator names only the input position, not the item type.
		const rejection = () =>
			Response.json(
				{ error: { message: "Invalid value at 'input[3].tools[0]'", type: "invalid_request_error" } },
				{
					status: 400,
				},
			);
		const { fetch, bodies } = scriptedFetch(
			rejection,
			() => sse(textEvents("ok", "resp_retry")),
			() => sse(textEvents("ok", "resp_next")),
		);
		const latches: string[] = [];
		const options = {
			fetch,
			apiKey: "test-key",
			providerRetryWait: async () => {},
			providerSessionState: new Map(),
			onProviderLatch: (latch: { name: string }) => latches.push(latch.name),
		};
		const carried = (body: Record<string, unknown>) =>
			(body.input as Array<{ type?: string }>).some(item => item.type === "additional_tools");
		const toolNames = (body: Record<string, unknown>) =>
			(body.tools as Array<{ name: string }>).map(spec => spec.name);

		const reply = await streamOpenAIResponses(
			gpt54,
			{ systemPrompt: [], messages: history, tools: [read, bash, grep] },
			options,
		).result();
		expect(reply.stopReason).toBe("stop");
		await streamOpenAIResponses(
			gpt54,
			{ systemPrompt: [], messages: [...history, reply, user("three")], tools: [read, bash, grep] },
			options,
		).result();

		expect(bodies).toHaveLength(3);
		expect(carried(bodies[0]!)).toBe(true);
		for (const body of bodies.slice(1)) {
			expect(carried(body)).toBe(false);
			expect(toolNames(body)).toEqual(["read", "bash", "grep"]);
		}
		expect(latches).toEqual(["additional-tools"]);

		// Every later build honors the session latch on its own (stale-anchor recovery, compaction).
		const rebuilt = buildParams(
			gpt54,
			{ systemPrompt: [], messages: history, tools: [read, bash, grep] },
			undefined,
			getOpenAIResponsesProviderSessionState(gpt54, options.providerSessionState),
			getOpenAIStrictToolsScope(gpt54, gpt54.baseUrl),
		);
		expect(rebuilt.params.input?.some(item => item.type === "additional_tools")).toBe(false);
		expect((rebuilt.params.tools ?? []).map(spec => (spec as { name: string }).name)).toEqual([
			"read",
			"bash",
			"grep",
		]);
	});

	it("resolves a WebSocket rejection against the delta the chained frame sent", async () => {
		type Item = { type?: string };
		// The socket itself is stubbed: the frames it sends and the events each answers with.
		const requests: Array<Record<string, unknown>> = [];
		spyOn(ResponsesWebSocketConnection.prototype, "connect").mockResolvedValue(undefined);
		spyOn(ResponsesWebSocketConnection.prototype, "isOpen").mockReturnValue(true);
		spyOn(ResponsesWebSocketConnection.prototype, "isHealthyForReuse").mockReturnValue(true);
		spyOn(ResponsesWebSocketConnection.prototype, "close").mockReturnValue(undefined);
		spyOn(ResponsesWebSocketConnection.prototype, "streamRequest").mockImplementation(async function* (
			exchange: ResponsesWebSocketExchange,
		) {
			if (!("send" in exchange)) return;
			const index = requests.push(exchange.send) - 1;
			const carriedAt = (exchange.send.input as Item[]).findIndex(item => item.type === "additional_tools");
			const events =
				index === 1
					? [
							{
								type: "error",
								error: {
									type: "invalid_request_error",
									message: `Invalid value at 'input[${carriedAt}].tools[0]'`,
								},
							},
						]
					: textEvents("ok", `resp_${index}`);
			yield* events;
		});
		const latches: string[] = [];
		const options = {
			apiKey: "test-key",
			sessionId: "ws-session",
			preferWebsockets: true,
			providerSessionState: new Map<string, ProviderSessionState>(),
			onProviderLatch: (latch: { name: string }) => latches.push(latch.name),
		};
		const first = await streamOpenAIResponses(
			gpt54,
			{ systemPrompt: [], messages: [user("one")], tools: [read, bash] },
			options,
		).result();
		expect(first.stopReason).toBe("stop");
		const reply = await streamOpenAIResponses(
			gpt54,
			{ systemPrompt: [], messages: [user("one"), first, user("two")], tools: [read, bash, grep] },
			options,
		).result();

		expect(reply.stopReason).toBe("stop");
		expect(requests).toHaveLength(3);
		const rejected = requests[1]!;
		// The chained frame sends only its delta, so the carried item's position differs from the full input.
		expect(rejected.previous_response_id).toBe("resp_0");
		expect((rejected.input as Item[]).map(item => item.type ?? "message")).toEqual(["message", "additional_tools"]);
		const retry = requests[2]!;
		expect((retry.input as Item[]).some(item => item.type === "additional_tools")).toBe(false);
		expect((retry.tools as Array<{ name: string }>).map(spec => spec.name)).toEqual(["read", "bash", "grep"]);
		expect(latches).toEqual(["additional-tools"]);
	});
});

describe("OpenAI Responses carried declarations", () => {
	it.each(["none", "required"] as const)(
		"keeps tool_choice %p when the tools ride only in additional_tools",
		toolChoice => {
			const first = request([user("one")], []);
			expect(first.built.responsesToolControls?.declared).toEqual([]);
			const built = buildParams(
				gpt54,
				{ systemPrompt: [], messages: [user("one"), first.reply, user("two")], tools: [grep] },
				{ toolChoice },
				undefined,
			);
			expect(built.params.tools).toEqual([]);
			expect(built.params.input?.some(item => item.type === "additional_tools")).toBe(true);
			expect(built.params.tool_choice).toBe(toolChoice);
		},
	);

	it("declares a carried video_read when the request holds video", () => {
		const astra = responsesModel({ id: "gpt-6.3-astra" });
		const videoRead: Tool = {
			name: "video_read",
			description: "Inspect attached videos",
			parameters: type({}),
			native: { type: "video_read", execution: "client" },
		};
		const first = request([user("one")], [read], astra);
		const video: Message = {
			role: "user",
			content: [
				{ type: "text", text: "What happens?" },
				{ type: "video", videoId: "vid_1", sourcePath: "/tmp/demo.mp4", mimeType: "video/mp4" },
			],
			timestamp: 2,
		};
		const second = request([user("one"), first.reply, video], [read, videoRead], astra);
		expect(second.tools).toEqual(["read"]);
		const carriedTools = second.input.filter(item => item.type === "additional_tools").flatMap(item => item.tools);
		expect(carriedTools).toContainEqual({ type: "video_read", execution: "client" });
	});
});

describe("OpenAI Responses forced tool_choice over carried tools", () => {
	it("declares as-is for a forced carried tool and returns to the recorded declaration after it", () => {
		const tools = [read, bash, grep];
		const first = request([user("one")], [read, bash]);
		const history: Message[] = [user("one"), first.reply, user("two")];
		const second = request(history, tools);
		const before: Message[] = [...history, second.reply, user("three")];
		const forced = buildParams(
			gpt54,
			{ systemPrompt: [], messages: before, tools },
			{ toolChoice: { type: "function", name: "grep" } },
			undefined,
		);
		expect(forced.responsesToolControls).toBeUndefined();
		expect(forced.params.tool_choice).toMatchObject({ name: "grep" });
		expect((forced.params.tools ?? []).map(spec => (spec as { name: string }).name)).toEqual([
			"read",
			"bash",
			"grep",
		]);

		const forcedReply = assistantMessage(gpt54, [{ type: "text", text: "ok" }]);
		const after = buildParams(
			gpt54,
			{ systemPrompt: [], messages: [...before, forcedReply, user("four")], tools },
			undefined,
			undefined,
		);
		expect(JSON.stringify(after.params.tools)).toBe(JSON.stringify(second.built.params.tools));
	});
});
