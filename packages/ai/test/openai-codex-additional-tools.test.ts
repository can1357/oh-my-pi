import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import {
	buildTransformedCodexRequestBody,
	type OpenAICodexResponsesOptions,
	streamOpenAICodexResponses,
} from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { AssistantMessage, Context, Message, Model, ProviderSessionState, Tool } from "@oh-my-pi/pi-ai/types";
import { createCodexModel, withEnv } from "./helpers";
import {
	CHATGPT_BACKEND,
	captureFetch,
	createCodexTestToken,
	createCompletedCodexSse,
	installCodexTestHooks,
	sseResponse,
	toSse,
} from "./helpers/tai5";

installCodexTestHooks();

const base = createCodexModel("gpt-5.4", { preferWebsockets: false, baseUrl: CHATGPT_BACKEND });
const model: Model<"openai-codex-responses"> = {
	...base,
	compat: { ...base.compat, supportsAdditionalTools: true } as typeof base.compat,
};

const tool = (name: string): Tool => ({ name, description: `${name} tool`, parameters: type({ value: "string" }) });
const read = tool("read");
const bash = tool("bash");
const grep = tool("grep");

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });

type Item = Record<string, unknown>;
const inputOf = (body: Record<string, unknown>) => body.input as Item[];
const isCarry = (item: Item) => item.type === "additional_tools";
const toolNames = (tools: unknown) => (tools as Array<{ name: string }>).map(spec => spec.name);

/** Sends one turn and returns the wire body and the reply carrying the request's record. */
async function turn(
	messages: Message[],
	tools: Tool[],
	options: Partial<OpenAICodexResponsesOptions> = {},
): Promise<{ body: Record<string, unknown>; reply: AssistantMessage }> {
	const fetch = captureFetch();
	const reply = await streamOpenAICodexResponses(
		model,
		{ systemPrompt: ["sys"], messages, tools },
		{
			apiKey: createCodexTestToken(),
			fetch,
			...options,
		},
	).result();
	expect(reply.stopReason).toBe("stop");
	return { body: fetch.requests[0]!.body, reply };
}

/** Carried items after the Lite leading declaration item, with their input positions. */
function carried(body: Record<string, unknown>, lite: boolean) {
	return inputOf(body)
		.map((item, position) => ({ item, position }))
		.filter(({ item, position }) => isCarry(item) && !(lite && position === 0))
		.map(({ item, position }) => ({ position, names: toolNames(item.tools) }));
}

/** The top-level declaration: `tools`, or the Lite leading `additional_tools` item. */
function declaration(body: Record<string, unknown>, lite: boolean): string {
	if (!lite) return JSON.stringify(body.tools);
	expect(body.tools).toBeUndefined();
	const leading = inputOf(body)[0]!;
	expect(leading.type).toBe("additional_tools");
	return JSON.stringify(leading.tools);
}

describe("openai-codex additional_tools carry", () => {
	it.each([false, true])(
		"keeps the declaration byte-stable and carries a tool where first sent (Lite %p)",
		async lite => {
			const options = { responsesLite: lite };
			const first = await turn([user("one")], [read, bash], options);
			expect(carried(first.body, lite)).toEqual([]);
			expect(first.reply.responsesToolControls).toEqual({ messageIndex: 1, declared: ["read", "bash"], added: [] });

			const history = [user("one"), first.reply, user("two")];
			const second = await turn(history, [read, bash, grep], options);
			expect(declaration(second.body, lite)).toBe(declaration(first.body, lite));
			const secondInput = inputOf(second.body);
			expect(carried(second.body, lite)).toEqual([{ position: secondInput.length - 1, names: ["grep"] }]);
			expect(second.reply.responsesToolControls).toEqual({
				messageIndex: 3,
				declared: ["read", "bash"],
				added: ["grep"],
			});

			// The next request replays the item in place: its input extends the previous one.
			const third = await turn([...history, second.reply, user("three")], [read, bash, grep], options);
			expect(declaration(third.body, lite)).toBe(declaration(first.body, lite));
			expect(JSON.stringify(inputOf(third.body).slice(0, secondInput.length))).toBe(JSON.stringify(secondInput));
			expect(carried(third.body, lite).map(entry => entry.names)).toEqual([["grep"]]);
			expect(third.reply.responsesToolControls?.added).toEqual([]);
		},
	);

	it.each([
		[false, ["read", "bash", "grep"], { type: "function", name: "grep" }],
		[true, ["grep"], "required"],
	])("declares as-is when a forced choice names a carried tool (Lite %p)", async (lite, declared, choice) => {
		const first = await turn([user("one")], [read, bash], { responsesLite: lite });
		const forced = await turn([user("one"), first.reply, user("two")], [read, bash, grep], {
			responsesLite: lite,
			toolChoice: { type: "function", name: "grep" },
		});
		expect(carried(forced.body, lite)).toEqual([]);
		expect(toolNames(lite ? inputOf(forced.body)[0]!.tools : forced.body.tools)).toEqual(declared);
		expect(forced.body.tool_choice).toEqual(choice);
		expect(forced.reply.responsesToolControls).toBeUndefined();
	});

	it.each([false, true])("serializes V2 compaction with the turn's prefix (Lite %p)", async lite => {
		const first = await turn([user("one")], [read, bash], { responsesLite: lite });
		const context: Context = {
			systemPrompt: ["sys"],
			messages: [user("one"), first.reply, user("two")],
			tools: [read, bash, grep],
		};
		const turnBody = (await turn(context.messages, context.tools!, { responsesLite: lite })).body;
		const compactionBody = await buildTransformedCodexRequestBody(model, context, {
			responsesLite: lite,
			codexCompaction: {
				trigger: "auto",
				reason: "context_limit",
				implementation: "responses_compaction_v2",
				phase: "pre_turn",
				strategy: "memento",
				operationId: "compaction-operation",
			},
		});
		expect(carried(turnBody, lite).map(entry => entry.names)).toEqual([["grep"]]);
		expect(JSON.stringify(compactionBody.tools)).toBe(JSON.stringify(turnBody.tools));
		expect(JSON.stringify(compactionBody.input)).toBe(JSON.stringify(turnBody.input));
	});

	it("keeps a turn's record out of a compaction response", async () => {
		const first = await turn([user("one")], [read, bash]);
		const compaction = await turn([user("one"), first.reply, user("two")], [read, bash, grep], {
			codexCompaction: {
				trigger: "auto",
				reason: "context_limit",
				implementation: "responses",
				phase: "pre_turn",
				strategy: "memento",
				operationId: "compaction-operation",
			},
		});
		expect(carried(compaction.body, false).map(entry => entry.names)).toEqual([["grep"]]);
		expect(compaction.reply.responsesToolControls).toBeUndefined();
	});
});

describe("openai-codex additional_tools rejection", () => {
	const httpRejection = (message: string) =>
		new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
			status: 400,
			headers: { "content-type": "application/json" },
		});
	const streamRejection = (message: string) =>
		sseResponse(toSse([{ type: "error", error: { type: "invalid_request_error", message } }]));

	/** Sends a turn adding `grep`, then a follow-up; the first attempt fails with `reject(sent body)`. */
	async function run(lite: boolean, reject: (body: Record<string, unknown>) => Response) {
		const latches: string[] = [];
		const options = {
			responsesLite: lite,
			providerSessionState: new Map<string, ProviderSessionState>(),
			onProviderLatch: (latch: { name: string }) => latches.push(latch.name),
		};
		const first = await turn([user("one")], [read, bash], options);
		const history = [user("one"), first.reply, user("two")];
		const fetch = captureFetch((request, index) =>
			index === 0 ? reject(request.body) : sseResponse(createCompletedCodexSse("Hello")),
		);
		const send = (messages: Message[]) =>
			streamOpenAICodexResponses(
				model,
				{ systemPrompt: ["sys"], messages, tools: [read, bash, grep] },
				{ apiKey: createCodexTestToken(), fetch, ...options },
			).result();
		// Compression resends a 400 uncompressed, which would consume the scripted rejection.
		const replies: AssistantMessage[] = [];
		await withEnv({ PI_REQUEST_COMPRESSION: "0" }, async () => {
			replies.push(await send(history));
			await send([...history, replies[0]!, user("three")]);
		});
		return { reply: replies[0]!, bodies: fetch.requests.map(request => request.body), latches };
	}

	it.each([
		["an HTTP 400", false, httpRejection],
		["a stream error event", false, streamRejection],
		["an HTTP 400 in Lite", true, httpRejection],
	])(
		"retries %s naming a carried item with tools declared as-is, and stops carrying",
		async (_label, lite, rejection) => {
			// The validator names only the input position, not the item type.
			const { reply, bodies, latches } = await run(lite, body =>
				rejection(`Invalid value at 'input[${inputOf(body).findLastIndex(isCarry)}].tools[0]'`),
			);
			expect(reply.stopReason).toBe("stop");
			expect(reply.responsesToolControls).toBeUndefined();
			expect(bodies).toHaveLength(3);
			expect(carried(bodies[0]!, lite).map(entry => entry.names)).toEqual([["grep"]]);
			for (const body of bodies.slice(1)) {
				expect(carried(body, lite)).toEqual([]);
				expect(toolNames(lite ? inputOf(body)[0]!.tools : body.tools)).toEqual(["read", "bash", "grep"]);
			}
			expect(latches).toEqual(["additional-tools"]);
		},
	);

	it("retries a stream error whose param names a carried item under a specific code", async () => {
		const { reply, bodies, latches } = await run(false, body =>
			sseResponse(
				toSse([
					{
						type: "error",
						error: {
							type: "invalid_request_error",
							code: "invalid_value",
							message: "Invalid value.",
							param: `input[${inputOf(body).findLastIndex(isCarry)}].tools[0]`,
						},
					},
				]),
			),
		);
		expect(reply.stopReason).toBe("stop");
		expect(bodies).toHaveLength(3);
		expect(carried(bodies[0]!, false).map(entry => entry.names)).toEqual([["grep"]]);
		for (const body of bodies.slice(1)) expect(carried(body, false)).toEqual([]);
		expect(latches).toEqual(["additional-tools"]);
	});

	it.each([
		["a user message", false],
		["the Lite leading item", true],
	])("does not treat a 400 naming %s as a carry rejection", async (_label, lite) => {
		const { reply, bodies, latches } = await run(lite, () => httpRejection("Invalid value at 'input[0].content[0]'"));
		expect(reply.stopReason).toBe("error");
		expect(bodies).toHaveLength(2);
		for (const body of bodies) expect(carried(body, lite).map(entry => entry.names)).toEqual([["grep"]]);
		expect(latches).toEqual([]);
	});
});

describe("openai-codex forced tool_choice over carried tools", () => {
	it("declares as-is for the forced request and returns to the recorded declaration after it", async () => {
		const tools = [read, bash, grep];
		const first = await turn([user("one")], [read, bash], {});
		const history = [user("one"), first.reply, user("two")];
		const second = await turn(history, tools, {});
		const before = [...history, second.reply, user("three")];
		const forced = await turn(before, tools, { toolChoice: { type: "function", name: "grep" } });
		expect(carried(forced.body, false)).toEqual([]);

		const after = await turn([...before, forced.reply, user("four")], tools, {});
		expect(JSON.stringify(after.body.tools)).toBe(JSON.stringify(second.body.tools));
		expect(carried(after.body, false).map(entry => entry.names)).toEqual([["grep"]]);
	});
});
