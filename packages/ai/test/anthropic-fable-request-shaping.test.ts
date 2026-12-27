import { assistant as replayedAssistant } from "./helpers/tai7";
import { withEnv } from "./helpers";
import { testModel } from "./helpers/uai2";
import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { parseRequest } from "@oh-my-pi/pi-ai/providers/anthropic-messages-server";
import { carriesToolChanges } from "@oh-my-pi/pi-ai/utils/tool-carry";
import { simplePayload } from "./helpers/uai4";
import type {
	AnthropicCompat,
	AnthropicToolChange,
	AssistantMessage,
	Context,
	Model,
	ModelSpec,
} from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

const adaptiveThinking = {
	mode: "anthropic-adaptive",
	efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High, Effort.XHigh],
} satisfies ModelSpec<"anthropic-messages">["thinking"];

function makeAnthropicModel(id: string, overrides: Partial<ModelSpec<"anthropic-messages">> = {}) {
	return testModel("anthropic-messages", "anthropic", id, {
		baseUrl: "https://api.anthropic.com",
		input: ["text", "image"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		...overrides,
	});
}

function makeMiniMaxAnthropicModel(id: string, provider = "minimax") {
	return makeAnthropicModel(id, { provider, baseUrl: "https://api.minimax.io/anthropic" });
}

function adaptiveModel(id: string) {
	return makeAnthropicModel(id, { thinking: adaptiveThinking });
}

function customAdaptiveModel() {
	// This custom ladder exposes `minimal`, which the Messages wire rejects.
	return makeAnthropicModel("claude-opus-5", {
		provider: "ccs",
		baseUrl: "https://ccs.example/anthropic",
		thinking: adaptiveThinking,
	});
}

function vertexAdaptiveModel(compat?: AnthropicCompat) {
	return testModel("anthropic-messages", "anthropic", "claude-opus-4-7", {
		baseUrl:
			"https://us-east5-aiplatform.googleapis.com/v1/projects/example/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict",
		thinking: adaptiveThinking,
		compat,
	});
}

const CONTEXT: Context = {
	systemPrompt: ["Stay concise."],
	messages: [{ role: "user", content: "weather in paris?", timestamp: 0 }],
};

type CapturedPayload = {
	thinking?: {
		type: string;
		budget_tokens?: number;
		block_binding?: { prefix_mismatch_behavior: "drop_block" | "error" };
	};
	context_management?: unknown;
	tool_choice?: { type: string };
	temperature?: number;
	top_p?: number;
	top_k?: number;
	output_config?: { effort?: string };
	system?: Array<{ cache_control?: { type: "ephemeral"; ttl?: "1h" | "5m" } }>;
	messages?: Array<{
		role: string;
		clear_at?: "next_user_message";
		content:
			| string
			| Array<{
					type?: string;
					cache_control?: { type: "ephemeral"; ttl?: "1h" | "5m" };
					tool?: { type: string; name: string };
			  }>;
		output_config?: { effort?: string };
	}>;
	tools?: Array<{ name: string; description?: string; defer_loading?: boolean }>;
	anthropic_beta?: string[];
};

type CapturedTurn = { payload: CapturedPayload; message: AssistantMessage };

/** Builds one request through the real param path; `message` is the terminal message carrying its controls. */
async function captureTurn(
	model: Model<"anthropic-messages">,
	opts: Parameters<typeof streamAnthropic>[2],
	context: Context = CONTEXT,
): Promise<CapturedTurn> {
	let payload: CapturedPayload | undefined;
	const message = await streamAnthropic(model, context, {
		apiKey: "sk-ant-oat-test",
		isOAuth: true,
		signal: AbortSignal.abort(),
		onPayload: captured => {
			payload = captured as CapturedPayload;
		},
		...opts,
	}).result();
	if (!payload) throw new Error("expected a built payload");
	return { payload, message };
}

async function capturePayload(
	model: Model<"anthropic-messages">,
	opts: Parameters<typeof streamAnthropic>[2],
	context: Context = CONTEXT,
): Promise<CapturedPayload> {
	return (await captureTurn(model, opts, context)).payload;
}

function continuation(turn: CapturedTurn, extra?: Partial<Context>): Context {
	return {
		...CONTEXT,
		messages: [
			...CONTEXT.messages,
			replayedAssistant([{ type: "text", text: "sunny" }], {
				model: "claude-fable-5-1",
				requestControls: turn.message.requestControls,
				timestamp: 1,
			}),
			{ role: "user", content: "continue", timestamp: 2 },
		],
		...extra,
	};
}

const READ_TOOL = { name: "read", description: "Read a file.", parameters: { type: "object", properties: {} } };

/** Runs `run` with no reroute in the environment. */
async function withOfficialEndpoint<T>(run: () => Promise<T>): Promise<T> {
	let result: T | undefined;
	await withEnv({ ANTHROPIC_BASE_URL: undefined, CLAUDE_CODE_USE_FOUNDRY: undefined }, async () => {
		result = await run();
	});
	return result as T;
}

describe("Anthropic preserved-thinking request shaping", () => {
	it.each(["claude-fable-5-1", "claude-opus-5-5"])("opts %s into dropping prefix-mismatched thinking", async id => {
		const payload = await capturePayload(makeAnthropicModel(id), {
			thinkingEnabled: true,
			reasoning: Effort.High,
		});

		expect(payload.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "drop_block" });
	});

	it("allows callers to make prefix mismatches fail loudly", async () => {
		const payload = await capturePayload(makeAnthropicModel("claude-fable-5-1"), {
			thinkingEnabled: true,
			reasoning: Effort.High,
			anthropicPrefixMismatchBehavior: "error",
		});

		expect(payload.thinking?.block_binding).toEqual({ prefix_mismatch_behavior: "error" });
	});

	it("keeps OAuth cache breakpoint TTLs monotonic", async () => {
		const payload = await capturePayload(makeAnthropicModel("claude-fable-5-1"), {
			thinkingEnabled: true,
			reasoning: Effort.High,
			cacheRetention: "long",
		});

		expect(payload.system?.at(-1)?.cache_control?.ttl).toBe("1h");
		const messageContent = payload.messages?.[0]?.content;
		if (!Array.isArray(messageContent)) throw new Error("expected block message content");
		expect(messageContent.at(-1)?.cache_control?.ttl).toBe("1h");
	});

	it("keeps declared tools stable and appends a removal control", async () => {
		const model = makeAnthropicModel("claude-fable-5-1");
		const first = await captureTurn(
			model,
			{ thinkingEnabled: true, reasoning: Effort.High },
			{ ...CONTEXT, tools: [READ_TOOL] },
		);
		const payload = await capturePayload(
			model,
			{ thinkingEnabled: true, reasoning: Effort.High },
			continuation(first, { tools: [], inactiveTools: [READ_TOOL] }),
		);

		const wireToolName = payload.tools?.[0]?.name;
		if (!wireToolName) throw new Error("expected stable declared tool");
		const lastContent = payload.messages?.at(-1)?.content;
		if (!Array.isArray(lastContent)) throw new Error("expected system control blocks");
		expect(lastContent).toContainEqual({
			type: "tool_removal",
			tool: { type: "tool_reference", name: wireToolName },
		});
	});

	it.each<[string, Partial<ModelSpec<"anthropic-messages">>, string | undefined, boolean]>([
		["the official endpoint", {}, undefined, true],
		["a custom baseUrl", { baseUrl: "https://proxy.example/anthropic" }, undefined, false],
		["an ANTHROPIC_BASE_URL reroute", {}, "https://proxy.example/anthropic", false],
		[
			"a custom baseUrl configured to take them",
			{ baseUrl: "https://proxy.example/anthropic", compat: { supportsMidConversationToolChanges: true } },
			undefined,
			true,
		],
		[
			"a custom provider id configured to take them",
			{
				provider: "corp-proxy",
				baseUrl: "https://proxy.example/anthropic",
				compat: { supportsMidConversationToolChanges: true },
			},
			undefined,
			true,
		],
		[
			"a configured endpoint serving a model line that predates them",
			{
				id: "claude-haiku-4-5",
				baseUrl: "https://proxy.example/anthropic",
				compat: { supportsMidConversationToolChanges: true },
			},
			undefined,
			false,
		],
		[
			"Cloudflare AI Gateway",
			{ provider: "cloudflare-ai-gateway", baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic" },
			undefined,
			true,
		],
		[
			"a pi-native gateway, which checks its own upstream",
			{ baseUrl: "https://gateway.example", transport: "pi-native" },
			undefined,
			true,
		],
	])(
		"sends tool changes as message blocks only where they are known to work: %s",
		async (_, spec, reroute, carried) => {
			await withEnv({ ANTHROPIC_BASE_URL: reroute }, async () => {
				const model = makeAnthropicModel("claude-opus-5-6", spec);
				const options = { thinkingEnabled: true, reasoning: Effort.High };
				const first = await captureTurn(model, options, { ...CONTEXT, tools: [READ_TOOL] });
				const payload = await capturePayload(
					model,
					options,
					continuation(first, { tools: [READ_TOOL, { ...READ_TOOL, name: "lookup" }] }),
				);

				expect(carriesToolChanges(model)).toBe(carried);
				expect(JSON.stringify(payload.messages).includes("tool_addition")).toBe(carried);
				expect(payload.tools?.map(tool => tool.defer_loading === true)).toEqual([false, carried]);
			});
		},
	);

	it.each<[string, Partial<ModelSpec<"anthropic-messages">>, string | undefined, boolean]>([
		["a custom baseUrl", { baseUrl: "https://proxy.example/anthropic" }, undefined, false],
		[
			"a custom baseUrl configured to take tool changes",
			{ baseUrl: "https://proxy.example/anthropic", compat: { supportsMidConversationToolChanges: true } },
			undefined,
			true,
		],
		[
			"an ANTHROPIC_BASE_URL reroute configured to take tool changes",
			{ compat: { supportsMidConversationToolChanges: true } },
			"https://proxy.example/anthropic",
			true,
		],
	])(
		"declares a tool redefined on the official endpoint in the tool list after a switch to %s",
		async (_, spec, reroute, references) => {
			const official = makeAnthropicModel("claude-opus-5-6");
			const options = { thinkingEnabled: true, reasoning: Effort.High };
			const redefined = { ...READ_TOOL, description: "Read a file, reloaded." };
			const changed = { tools: [redefined], supersededTools: [READ_TOOL] };
			const history = await withOfficialEndpoint(async () => {
				const first = await captureTurn(official, options, { ...CONTEXT, tools: [READ_TOOL] });
				const context = continuation(first, changed);
				const second = await captureTurn(official, options, context);
				expect(JSON.stringify(second.payload.messages)).toContain("tool_definition");
				expect(second.message.requestControls?.tools?.redefined).toHaveLength(1);
				return [...context.messages, ...continuation(second).messages.slice(1)];
			});

			await withEnv({ ANTHROPIC_BASE_URL: reroute, CLAUDE_CODE_USE_FOUNDRY: undefined }, async () => {
				const payload = await capturePayload(makeAnthropicModel("claude-opus-5-6", spec), options, {
					...CONTEXT,
					messages: history,
					tools: [redefined, { ...READ_TOOL, name: "lookup" }],
					supersededTools: [READ_TOOL],
				});

				const messages = JSON.stringify(payload.messages);
				expect(messages).not.toContain("tool_definition");
				expect(messages.includes("tool_reference")).toBe(references);
				expect(payload.tools).toMatchObject([{ description: "Read a file, reloaded." }, {}]);
				expect(payload.tools?.map(tool => tool.defer_loading === true)).toEqual([false, references]);
			});
		},
	);

	describe("a caller's own inline tool definitions", () => {
		const defined = (name: string, description: string) => ({
			type: "tool_addition" as const,
			name,
			definition: { ...READ_TOOL, name, description },
		});
		const send = async (
			toolChanges: AnthropicToolChange[],
			tools: Context["tools"],
			compat?: AnthropicCompat,
			baseUrl = "https://proxy.example",
		) => {
			const context: Context = {
				messages: [
					...CONTEXT.messages,
					{
						role: "developer",
						content: [],
						providerPayload: { type: "anthropicMessage", toolChanges },
						timestamp: 1,
					},
				],
				tools,
			};
			return await withOfficialEndpoint(() =>
				capturePayload(makeAnthropicModel("claude-opus-5-6", { baseUrl, compat }), { isOAuth: false }, context),
			);
		};
		const listed = (payload: CapturedPayload) =>
			payload.tools?.map(tool => [tool.name, tool.description, tool.defer_loading === true]);

		it.each<[string, AnthropicToolChange[], Context["tools"], Array<Array<string | boolean | undefined>>]>([
			[
				"the latest replaces the declared one, and a new tool is added",
				[defined("read", "older"), defined("read", "newer"), defined("lookup", "Look up.")],
				[READ_TOOL],
				[
					["read", "newer", false],
					["lookup", "Look up.", false],
				],
			],
			[
				"it outlives a removal and an addition by name",
				[defined("read", "newer"), { type: "tool_removal", name: "read" }, { type: "tool_addition", name: "read" }],
				[READ_TOOL],
				[["read", "newer", false]],
			],
			[
				"a tool removed afterwards stays out",
				[defined("lookup", "Look up."), { type: "tool_removal", name: "lookup" }],
				[READ_TOOL],
				[["read", READ_TOOL.description, false]],
			],
			["without any declared tools", [defined("lookup", "Look up.")], undefined, [["lookup", "Look up.", false]]],
		])("fold into the plain list of a custom endpoint: %s", async (_, changes, tools, expected) => {
			const payload = await send(changes, tools);

			expect(listed(payload)).toEqual(expected);
			expect(JSON.stringify(payload.messages)).not.toContain("tool_addition");
		});

		it("are declared and referenced by name on a custom endpoint configured to take tool changes", async () => {
			const payload = await send([defined("read", "newer"), defined("lookup", "Look up.")], [READ_TOOL], {
				supportsMidConversationToolChanges: true,
			});

			expect(listed(payload)).toEqual([
				["read", "newer", false],
				["lookup", "Look up.", true],
			]);
			expect(payload.messages?.at(-1)?.content).toMatchObject([
				{ type: "tool_addition", tool: { type: "tool_reference", name: "read" } },
				{ type: "tool_addition", tool: { type: "tool_reference", name: "lookup" } },
			]);
		});

		it("stay in the conversation on the official endpoint", async () => {
			const payload = await send([defined("read", "newer")], [READ_TOOL], undefined, "https://api.anthropic.com");

			expect(listed(payload)).toEqual([["read", READ_TOOL.description, false]]);
			expect(payload.messages?.at(-1)?.content).toMatchObject([
				{ type: "tool_addition", tool: { type: "tool_definition", definition: { description: "newer" } } },
			]);
		});
	});

	describe("a caller's tool definition with a parameter name Claude refuses", () => {
		const schema = { type: "object", properties: {} };
		const refusedSchema = { type: "object", properties: { $filter: { type: "string" } } };
		const lookup = { name: "lookup", input_schema: schema, defer_loading: true };
		const refused = (name: string): AnthropicToolChange => ({
			type: "tool_addition",
			name,
			definition: { name, description: name, parameters: refusedSchema },
		});
		const searched = [
			{
				role: "assistant",
				content: [
					{
						type: "server_tool_use",
						id: "srvtoolu_1",
						name: "tool_search_tool_regex",
						input: { pattern: "lookup" },
					},
					{
						type: "tool_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: {
							type: "tool_search_tool_search_result",
							tool_references: [{ type: "tool_reference", tool_name: "lookup" }],
						},
					},
					{ type: "text", text: "ok" },
				],
			},
			{ role: "user", content: "b" },
		];
		const endpoints: Array<[string, Partial<ModelSpec<"anthropic-messages">>, boolean]> = [
			["the official endpoint", { baseUrl: "https://api.anthropic.com" }, true],
			["a custom endpoint", { baseUrl: "https://proxy.example" }, false],
			[
				"a custom endpoint that takes tool changes",
				{ baseUrl: "https://proxy.example", compat: { supportsMidConversationToolChanges: true } },
				true,
			],
			[
				"Cloudflare AI Gateway",
				{ provider: "cloudflare-ai-gateway", baseUrl: "https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic" },
				true,
			],
		];
		const send = async (
			spec: Partial<ModelSpec<"anthropic-messages">>,
			tools: Array<Record<string, unknown>>,
			toolChanges: AnthropicToolChange[],
			history: Array<Record<string, unknown>> = [],
		) => {
			const { context } = parseRequest({
				model: "claude-opus-5-6",
				max_tokens: 1024,
				tools,
				messages: [{ role: "user", content: "a" }, ...history],
			});
			context.messages.push({
				role: "developer",
				content: [],
				providerPayload: { type: "anthropicMessage", toolChanges },
				timestamp: 1,
			});
			const payload = await withOfficialEndpoint(() =>
				capturePayload(
					makeAnthropicModel("claude-opus-5-6", spec),
					{ isOAuth: false, toolChoice: "auto" },
					context,
				),
			);
			expect(JSON.stringify(payload)).not.toContain("$filter");
			return {
				tools: payload.tools?.map(tool => [tool.name, tool.defer_loading === true]),
				last: payload.messages?.at(-1),
				toolChoice: payload.tool_choice?.type,
			};
		};

		it.each(endpoints)("leaves a declared, searched tool as declared on %s", async (_, spec, carried) => {
			const { tools, last } = await send(
				spec,
				[{ name: "read", input_schema: schema }, lookup],
				[refused("lookup")],
				searched,
			);

			// Without the block, the plain list itself makes the tool active.
			expect(tools).toEqual([
				["read", false],
				["lookup", carried],
			]);
			expect(last).toMatchObject(
				carried
					? {
							role: "system",
							content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "lookup" } }],
						}
					: { role: "user" },
			);
		});

		it.each(endpoints)("is left out with its change when nothing else defines the tool on %s", async (_, spec) => {
			const { tools, last, toolChoice } = await send(
				spec,
				[{ name: "read", input_schema: schema }],
				[refused("odata"), { type: "tool_removal", name: "odata" }],
			);

			expect(tools).toEqual([["read", false]]);
			expect(last?.role).toBe("user");
			expect(toolChoice).toBe("auto");
		});

		it.each(endpoints)("leaves no list of only deferred tools on %s", async (_, spec) => {
			const odata = { name: "odata", input_schema: refusedSchema };

			expect((await send(spec, [odata, lookup], [{ type: "tool_addition", name: "odata" }])).tools).toEqual([
				["lookup", false],
			]);
		});

		it.each(endpoints)("sends no tool_choice when no tool is left on %s", async (_, spec) => {
			const { tools, last, toolChoice } = await send(spec, [], [refused("odata")]);

			expect(tools ?? []).toEqual([]);
			expect(last?.role).toBe("user");
			expect(toolChoice).toBeUndefined();
		});

		it("declares a tool with its corrected definition, not the refused one it supersedes", async () => {
			const model = makeAnthropicModel("claude-opus-5-6");
			const options = { isOAuth: false };
			const odata = { name: "odata", description: "Query.", parameters: refusedSchema };
			const corrected = {
				...odata,
				parameters: { type: "object", properties: { filter: { type: "string" } } },
			};
			await withOfficialEndpoint(async () => {
				const first = await captureTurn(model, options, { ...CONTEXT, tools: [READ_TOOL, odata] });
				expect(first.payload.tools?.map(tool => tool.name)).toEqual(["read"]);

				const payload = await capturePayload(
					model,
					options,
					continuation(first, { tools: [READ_TOOL, corrected], supersededTools: [odata] }),
				);

				expect(payload.tools).toMatchObject([
					{ name: "read" },
					{ name: "odata", defer_loading: true, input_schema: { properties: { filter: { type: "string" } } } },
				]);
				expect(JSON.stringify(payload)).not.toContain("$filter");
				expect(payload.messages?.at(-1)?.content).toMatchObject([
					{ type: "tool_addition", tool: { type: "tool_reference", name: "odata" } },
				]);
			});
		});
	});

	describe("an Anthropic Messages client's own tool changes through a custom endpoint", () => {
		const schema = { type: "object", properties: {} };
		const change = (type: "tool_addition" | "tool_removal", name: string) => ({
			type,
			tool: { type: "tool_reference", name },
		});
		const request = async (
			system: Record<string, unknown>,
			extra: Record<string, unknown> = {},
			spec: Partial<ModelSpec<"anthropic-messages">> = {},
		) => {
			const { context, options } = parseRequest({
				model: "claude-opus-5-6",
				max_tokens: 1024,
				tools: [
					{ name: "read", input_schema: schema },
					{ name: "lookup", input_schema: schema, defer_loading: true },
					{ name: "search", input_schema: schema, defer_loading: true },
				],
				messages: [
					{ role: "user", content: "a" },
					{ role: "assistant", content: "ok" },
					{ role: "user", content: "b" },
					{ role: "system", ...system },
				],
				...extra,
			});
			const toolChoice = options.toolChoice === "auto" ? "auto" : undefined;
			const model = makeAnthropicModel("claude-opus-5-6", { baseUrl: "https://proxy.example", ...spec });
			let payload: CapturedPayload = {};
			await withEnv({ ANTHROPIC_BASE_URL: undefined }, async () => {
				payload = await capturePayload(model, { isOAuth: false, toolChoice }, context);
			});
			return payload;
		};
		const swap = [change("tool_addition", "lookup"), change("tool_removal", "read")];

		it.each<[string, Record<string, unknown>]>([
			["alone", { content: swap }],
			["turn-scoped", { content: swap, clear_at: "next_user_message" }],
		])("declares the active tools and drops the emptied message: %s", async (_, system) => {
			const payload = await request(system);

			expect(payload.tools?.map(tool => tool.name)).toEqual(["lookup"]);
			expect(JSON.stringify(payload)).not.toContain("defer_loading");
			expect(payload.messages?.map(message => message.role)).toEqual(["user", "assistant", "user"]);
		});

		it("keeps the text and effort sent beside the changes", async () => {
			const payload = await request({
				content: [{ type: "text", text: "Be brief." }, ...swap],
				output_config: { effort: "low" },
			});

			expect(payload.messages?.at(-1)).toMatchObject({ role: "system", output_config: { effort: "low" } });
			const content = payload.messages?.at(-1)?.content;
			if (!Array.isArray(content)) throw new Error("expected block message content");
			expect(content.map(block => block.type)).toEqual(["text"]);
		});

		it("sends no tool_choice once every tool is removed", async () => {
			const payload = await request(
				{ content: [change("tool_removal", "read")] },
				{ tool_choice: { type: "auto" } },
			);

			expect(payload.tools ?? []).toEqual([]);
			expect(payload.tool_choice).toBeUndefined();
		});

		it.each<[string, Array<Record<string, unknown>>]>([
			["alone", swap],
			["beside text", [{ type: "text", text: "Be brief." }, ...swap]],
		])("go out in a system message for a custom provider id configured to take them: %s", async (_, content) => {
			const payload = await request(
				{ content },
				{},
				{ provider: "corp-proxy", compat: { supportsMidConversationToolChanges: true } },
			);

			expect(payload.messages?.map(message => message.role)).toEqual(["user", "assistant", "user", "system"]);
			expect(payload.messages?.at(-1)?.content).toMatchObject(content);
			expect(payload.tools?.map(tool => tool.defer_loading === true)).toEqual([false, true, true]);
		});
	});

	describe("a tool that a replayed tool search references, on a request without tool-change blocks", () => {
		const official = { id: "claude-sonnet-5", baseUrl: "https://api.anthropic.com" };
		const custom = { id: "claude-opus-5-6", baseUrl: "https://proxy.example" };
		const removal = (name: string) => ({ type: "tool_removal", tool: { type: "tool_reference", name } });
		const captureTools = async (
			spec: { id: string; baseUrl: string },
			{
				isOAuth = false,
				reference = "lookup",
				removed = [] as string[],
				killSwitch = false,
				bareList = false,
				deferred = true,
			} = {},
		) => {
			const schema = { type: "object", properties: {} };
			const references = [{ type: "tool_reference", tool_name: reference }];
			const { context } = parseRequest({
				model: spec.id,
				max_tokens: 1024,
				tools: [
					{ name: "read", input_schema: schema },
					{ name: "lookup", input_schema: schema, defer_loading: deferred },
					{ name: "search", input_schema: schema, defer_loading: deferred },
				],
				messages: [
					{ role: "user", content: "a" },
					{
						role: "assistant",
						content: [
							{
								type: "server_tool_use",
								id: "srvtoolu_1",
								name: "tool_search_tool_regex",
								input: { pattern: "lookup" },
							},
							{
								type: "tool_search_tool_result",
								tool_use_id: "srvtoolu_1",
								content: bareList
									? references
									: { type: "tool_search_tool_search_result", tool_references: references },
							},
							{ type: "text", text: "ok" },
						],
					},
					{ role: "user", content: "b" },
					...(removed.length > 0 ? [{ role: "system", content: removed.map(removal) }] : []),
				],
			});
			const env = {
				ANTHROPIC_BASE_URL: undefined,
				CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: killSwitch ? "1" : undefined,
			};
			let payload: CapturedPayload = {};
			await withEnv(env, async () => {
				payload = await capturePayload(makeAnthropicModel(spec.id, spec), { isOAuth }, context);
			});
			expect(JSON.stringify(payload.messages)).toContain(`"tool_name":"${reference}"`);
			return payload.tools?.map(tool => [tool.name, tool.defer_loading === true]);
		};

		it.each([
			["the official endpoint with a model that predates the blocks", official],
			["a custom endpoint", custom],
		])("leaves unreferenced deferred tools declared when the caller changes none on %s", async (_, spec) => {
			expect(await captureTools(spec)).toEqual([
				["read", false],
				["lookup", true],
				["search", true],
			]);
		});

		it.each([
			["the official endpoint with a model that predates the blocks", official],
			["a custom endpoint", custom],
		])("stays declared and deferred on %s", async (_, spec) => {
			expect(await captureTools(spec, { removed: ["search"] })).toEqual([
				["read", false],
				["lookup", true],
			]);
		});

		it("is matched by the name sent on the wire", async () => {
			expect(await captureTools(official, { isOAuth: true, reference: "_lookup", removed: ["search"] })).toEqual([
				["_read", false],
				["_lookup", true],
			]);
		});

		it("is found in a result that is a bare list of references", async () => {
			expect(await captureTools(custom, { bareList: true, removed: ["search"] })).toEqual([
				["read", false],
				["lookup", true],
			]);
		});

		it("stays declared after the caller removes it", async () => {
			expect(await captureTools(custom, { removed: ["lookup"] })).toEqual([
				["read", false],
				["lookup", true],
			]);
		});

		it("stays declared after the caller removes it when no tool is deferred", async () => {
			expect(await captureTools(custom, { removed: ["lookup", "search"], deferred: false })).toEqual([
				["read", false],
				["lookup", false],
			]);
		});

		it("is sent as an ordinary tool when no other tool is left", async () => {
			expect(await captureTools(custom, { removed: ["read"] })).toEqual([["lookup", false]]);
		});

		it("is sent as an ordinary tool under the beta kill switch, even once removed", async () => {
			expect(await captureTools(custom, { removed: ["lookup"], killSwitch: true })).toEqual([
				["read", false],
				["lookup", false],
				["search", false],
			]);
		});
	});

	it("never caches a turn-scoped system message", async () => {
		const payload = await capturePayload(
			makeAnthropicModel("claude-fable-5-1"),
			{ thinkingEnabled: true, cacheRetention: "short" },
			{
				systemPrompt: ["Stable prompt."],
				messages: [
					{ role: "user", content: "hello", timestamp: 1 },
					{
						role: "developer",
						content: "Keep this turn brief.",
						providerPayload: { type: "anthropicMessage", clearAt: "next_user_message" },
						timestamp: 2,
					},
				],
			},
		);

		const scoped = payload.messages?.find(message => message.clear_at === "next_user_message");
		if (!scoped) throw new Error("expected a turn-scoped system message");
		if (Array.isArray(scoped.content)) {
			expect(scoped.content.some(block => block.cache_control !== undefined)).toBe(false);
		} else {
			expect(scoped.content).toBe("Keep this turn brief.");
		}
	});

	it("splits string-content turn-scoped developer guidance from effort controls", async () => {
		const payload = await capturePayload(
			makeAnthropicModel("claude-fable-5-1"),
			{ thinkingEnabled: true, reasoning: Effort.High },
			{
				...CONTEXT,
				messages: [
					{ role: "user", content: "first", timestamp: 1 },
					{
						role: "developer",
						content: "Keep this turn brief.",
						timestamp: 2,
						providerPayload: {
							type: "anthropicMessage",
							clearAt: "next_user_message",
							effort: "low",
						},
					},
				],
			},
		);
		const scoped = payload.messages?.find(m => JSON.stringify(m.content).includes("Keep this turn brief."));
		expect(scoped?.role).toBe("system");
		expect(scoped?.clear_at).toBe("next_user_message");
		expect(scoped?.output_config).toBeUndefined();
		const effortMsg = payload.messages?.find(m => m.output_config?.effort === "low");
		expect(effortMsg?.role).toBe("system");
		expect(effortMsg?.clear_at).toBeUndefined();
	});

	it.each([
		["claude-fable-5-1", Effort.High, Effort.Low],
		["claude-opus-5-5", undefined, Effort.High],
	] as const)(
		"keeps the initial effort on %s and inserts a new effort before the latest user turn",
		async (id, previous, next) => {
			const model = makeAnthropicModel(id);
			const first = await captureTurn(model, { thinkingEnabled: true, reasoning: previous });
			const payload = await capturePayload(model, { thinkingEnabled: true, reasoning: next }, continuation(first));
			expect(first.payload.output_config?.effort).toBe(previous);
			expect(payload.output_config?.effort).toBe(previous);
			expect(payload.messages?.at(-2)).toMatchObject({ role: "system", output_config: { effort: next } });
			expect(payload.messages?.at(-1)?.role).toBe("user");
		},
	);
});

describe("Anthropic forced tool_choice", () => {
	const named = { type: "tool", name: "get_weather" } as const;
	it.each([
		["claude-fable-5", named, "auto"],
		["claude-mythos-5", "any", "auto"],
		["claude-opus-5-5", named, "auto"],
		["claude-opus-5-6", named, "auto"],
		["claude-sonnet-5-6", "any", "auto"],
		["claude-opus-5", named, "tool"],
	] as const)("maps %s forced choice (%j) to %s", async (id, toolChoice, wire) => {
		const payload = await capturePayload(adaptiveModel(id), { toolChoice });
		expect(payload.tool_choice?.type).toBe(wire);
	});

	// `clear_thinking_20251015` requires thinking enabled or adaptive, so a
	// forced tool_choice that strips thinking must strip context_management too.
	it.each([
		["named", { type: "tool", name: "read" }],
		["`any`", "any"],
	] as const)(
		"strips context_management when a forced %s tool_choice deletes adaptive thinking",
		async (_label, toolChoice) => {
			const payload = await capturePayload(
				adaptiveModel("claude-opus-4-6"),
				{ thinkingEnabled: true, reasoning: Effort.High, toolChoice },
				{ ...CONTEXT, tools: [READ_TOOL] },
			);
			expect(payload.thinking).toBeUndefined();
			expect(payload.context_management).toBeUndefined();
		},
	);
});

describe("Anthropic adaptive minimal effort clamp", () => {
	it("never serializes output_config.effort=minimal", async () => {
		const payload = await capturePayload(customAdaptiveModel(), {
			thinkingEnabled: true,
			reasoning: Effort.Minimal,
		});
		expect(payload.output_config?.effort).toBe("low");
	});
});

describe("Anthropic adaptive thinking compat opt-out", () => {
	const apiKeyOptions = { apiKey: "sk-ant-api-test", isOAuth: false, thinkingEnabled: true };

	it.each([false, true])(
		"changes the thinking format when disableAdaptiveThinking=%s",
		async disableAdaptiveThinking => {
			const model = vertexAdaptiveModel(disableAdaptiveThinking ? { disableAdaptiveThinking } : undefined);
			const payload = await capturePayload(model, apiKeyOptions, { ...CONTEXT, tools: [READ_TOOL] });
			expect(payload.thinking?.type).toBe(disableAdaptiveThinking ? "enabled" : "adaptive");
			if (disableAdaptiveThinking) expect(payload.thinking?.budget_tokens).toBeGreaterThan(0);
		},
	);
});

describe("Anthropic adaptive-only thinking disable", () => {
	it.each([
		[adaptiveModel("claude-fable-5"), undefined, "low"],
		[makeAnthropicModel("claude-sonnet-5-5"), "between_tools", undefined],
		[makeAnthropicModel("claude-sonnet-5-6"), "adaptive", "low"],
		[makeAnthropicModel("claude-opus-5-6"), "adaptive", "low"],
		[
			makeAnthropicModel("anthropic/claude-sonnet-5-6", {
				provider: "stencil",
				baseUrl: "https://cloud.stencil.so",
			}),
			undefined,
			"low",
		],
		[makeAnthropicModel("claude-3-7-sonnet-20250219"), "disabled", undefined],
	] as const)("uses the model-specific thinking-off wire shape for %j", async (model, mode, effort) => {
		const payload = await capturePayload(model, { thinkingEnabled: false });
		expect(payload.thinking?.type).toBe(mode);
		if (mode !== "disabled") expect(payload.output_config?.effort).toBe(effort);
	});

	it("never sends the newer between_tools control to Sonnet 5", async () => {
		const payload = await capturePayload(makeAnthropicModel("claude-sonnet-5"), { thinkingEnabled: false });
		expect(payload.thinking?.type).not.toBe("between_tools");
	});

	it("falls back to default adaptive when Sonnet 5.5 has xhigh effort in force (between_tools 400s above high)", async () => {
		const model = makeAnthropicModel("claude-sonnet-5-5");
		const first = await captureTurn(model, { thinkingEnabled: true, reasoning: Effort.XHigh });
		const payload = await capturePayload(model, { thinkingEnabled: false }, continuation(first));
		expect(first.payload.output_config?.effort).toBe("xhigh");
		expect(payload.thinking).toBeUndefined();
	});
});

describe("MiniMax Anthropic adaptive thinking", () => {
	it.each([
		["MiniMax-M3", "minimax", { reasoning: Effort.High, thinkingEnabled: true }, "adaptive"],
		["MiniMax-M3", "minimax", { effort: "low", thinkingEnabled: true }, "adaptive"],
		["MiniMax-M3", "minimax", { thinkingEnabled: false }, "disabled"],
		["MiniMax-M2.7", "minimax", { reasoning: Effort.Low, thinkingEnabled: true }, "adaptive"],
		["MiniMax-M3", "minimax-code", { reasoning: Effort.High, thinkingEnabled: true }, "adaptive"],
	] as const)("uses a thinking tag without effort for %s on %s (%j)", async (id, provider, options, wire) => {
		const payload = await capturePayload(makeMiniMaxAnthropicModel(id, provider), options);
		expect(payload.thinking).toEqual({ type: wire });
		expect(payload.output_config?.effort).toBeUndefined();
	});

	// `high` must beat the M3 family's adaptive-tag map; `max` sits past the
	// M3 family ladder.
	it.each([
		[Effort.High, "high"],
		[Effort.Max, "max"],
	] as const)("sends MiniMax-M3.1-Flash %s effort as output_config.effort", async (effort, wire) => {
		const payload = await capturePayload(makeMiniMaxAnthropicModel("MiniMax-M3.1-Flash", "minimax-code"), {
			reasoning: effort,
			thinkingEnabled: true,
		});

		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config?.effort).toBe(wire);
	});

	// The model 400s on `thinking.type: "disabled"` (error 2013), so the row is
	// mandatory-reasoning: no off level, and forced-off or effort-less requests
	// clamp to the lowest effort before reaching the transport.
	it.each([
		["an effort-less request", {}],
		["a forced-off request", { forceReasoningOff: true }],
		["a disabled-reasoning request", { disableReasoning: true }],
	] as const)("clamps MiniMax-M3.1-Flash %s to low effort with thinking on", async (_label, opts) => {
		const model = makeMiniMaxAnthropicModel("MiniMax-M3.1-Flash", "minimax-code");

		const payload = await simplePayload<CapturedPayload>(model, CONTEXT, opts);

		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config?.effort).toBe("low");
	});
	it.each([
		[Effort.Low, "low"],
		[Effort.High, "high"],
		[Effort.XHigh, "xhigh"],
		[Effort.Max, "max"],
	] as const)("sends MiniMax-M4 %s effort as output_config.effort", async (effort, wire) => {
		const payload = await capturePayload(makeMiniMaxAnthropicModel("MiniMax-M4", "minimax-code"), {
			reasoning: effort,
			thinkingEnabled: true,
		});

		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config?.effort).toBe(wire);
	});

	it.each([
		["an effort-less request", {}],
		["a forced-off request", { forceReasoningOff: true }],
		["a disabled-reasoning request", { disableReasoning: true }],
	] as const)("clamps MiniMax-M4 %s to low effort with thinking on", async (_label, opts) => {
		const model = makeMiniMaxAnthropicModel("MiniMax-M4", "minimax-code");

		const payload = await simplePayload<CapturedPayload>(model, CONTEXT, opts);

		expect(payload.thinking).toEqual({ type: "adaptive" });
		expect(payload.output_config?.effort).toBe("low");
	});

	it("strips sampling params and context_management and demotes forced tool_choice on MiniMax-M4", async () => {
		const payload = await capturePayload(makeMiniMaxAnthropicModel("MiniMax-M4", "minimax"), {
			thinkingEnabled: true,
			reasoning: Effort.High,
			temperature: 0.7,
			topP: 0.9,
			topK: 40,
			toolChoice: { type: "tool", name: "get_weather" },
		});

		expect(payload.temperature).toBeUndefined();
		expect(payload.top_p).toBeUndefined();
		expect(payload.top_k).toBeUndefined();
		expect(payload.context_management).toBeUndefined();
		expect(payload.tool_choice?.type).toBe("auto");
	});

	it("omits tools and tool_choice when toolChoice is none on MiniMax-M4, while Claude Fable keeps none", async () => {
		const m4WithTools = await capturePayload(
			makeMiniMaxAnthropicModel("MiniMax-M4", "minimax"),
			{ thinkingEnabled: true, reasoning: Effort.Low, toolChoice: "none" },
			{ ...CONTEXT, tools: [READ_TOOL] },
		);
		expect(m4WithTools.tools).toBeUndefined();
		expect(m4WithTools.tool_choice).toBeUndefined();

		const m4Ephemeral = await capturePayload(
			makeMiniMaxAnthropicModel("MiniMax-M4", "minimax-code"),
			{ thinkingEnabled: true, reasoning: Effort.Low, toolChoice: "none" },
			{ ...CONTEXT, tools: [] },
		);
		expect(m4Ephemeral.tools).toBeUndefined();
		expect(m4Ephemeral.tool_choice).toBeUndefined();

		const fable = await capturePayload(
			makeAnthropicModel("claude-fable-5"),
			{ thinkingEnabled: true, reasoning: Effort.High, toolChoice: "none" },
			{ ...CONTEXT, tools: [READ_TOOL] },
		);
		expect(fable.tools).toHaveLength(1);
		expect(fable.tool_choice).toEqual({ type: "none" });

		const gatewayWithToolChanges = makeAnthropicModel("claude-fable-5-1", {
			compat: { supportsNoneToolChoice: false },
		});
		const stripped = await capturePayload(
			gatewayWithToolChanges,
			{ thinkingEnabled: true, reasoning: Effort.High, toolChoice: "none" },
			{
				...CONTEXT,
				tools: [READ_TOOL],
				messages: [
					{ role: "user", content: "first", timestamp: 1 },
					{
						role: "developer",
						content: "",
						timestamp: 2,
						providerPayload: {
							type: "anthropicMessage",
							toolChanges: [{ type: "tool_addition", name: READ_TOOL.name }],
						},
					},
					replayedAssistant(
						[{ type: "toolCall", id: "toolu_1", name: READ_TOOL.name, arguments: { path: "a.ts" } }],
						{ model: gatewayWithToolChanges.id, timestamp: 2 },
					),
					{
						role: "toolResult",
						toolCallId: "toolu_1",
						toolName: READ_TOOL.name,
						content: [{ type: "text", text: "file body" }],
						isError: false,
						timestamp: 3,
					},
					{ role: "user", content: "follow-up", timestamp: 4 },
					{
						role: "developer",
						content: "keep this guidance",
						timestamp: 5,
						providerPayload: {
							type: "anthropicMessage",
							clearAt: "next_user_message",
							effort: "low",
							toolChanges: [{ type: "tool_addition", name: READ_TOOL.name }],
						},
					},
				],
			},
		);
		expect(stripped.tools).toBeUndefined();
		expect(stripped.tool_choice).toBeUndefined();
		const serialized = JSON.stringify(stripped.messages);
		expect(serialized).not.toContain("tool_addition");
		expect(serialized).not.toContain("tool_reference");
		expect(serialized).toContain("tool_use");
		expect(serialized).toContain("tool_result");
		const scopedMsg = stripped.messages?.find(m => JSON.stringify(m.content).includes("keep this guidance"));
		expect(scopedMsg?.clear_at).toBe("next_user_message");
		expect(scopedMsg?.output_config).toBeUndefined();
		const effortMsg = stripped.messages?.find(m => m.output_config?.effort === "low");
		expect(effortMsg).toBeDefined();
		expect(effortMsg?.clear_at).toBeUndefined();
	});

	it("omits tools and tool_choice while preserving tool_use/tool_result history on MiniMax-M4 handoff turns", async () => {
		const model = makeMiniMaxAnthropicModel("MiniMax-M4", "minimax-code");
		const payload = await capturePayload(
			model,
			{ thinkingEnabled: true, reasoning: Effort.Low, toolChoice: "none" },
			{
				...CONTEXT,
				tools: [READ_TOOL],
				messages: [
					{ role: "user", content: "Read a.ts", timestamp: 1 },
					replayedAssistant(
						[{ type: "toolCall", id: "toolu_1", name: READ_TOOL.name, arguments: { path: "a.ts" } }],
						{ model: model.id, provider: model.provider, timestamp: 2 },
					),
					{
						role: "developer",
						content: "",
						timestamp: 3,
						providerPayload: {
							type: "anthropicMessage",
							toolChanges: [{ type: "tool_addition", name: READ_TOOL.name }],
						},
					},
					{
						role: "toolResult",
						toolCallId: "toolu_1",
						toolName: READ_TOOL.name,
						content: [{ type: "text", text: "real file output" }],
						isError: false,
						timestamp: 4,
					},
					{ role: "user", content: "Summarize without calling tools.", timestamp: 5 },
				],
			},
		);
		expect(payload.tools).toBeUndefined();
		expect(payload.tool_choice).toBeUndefined();
		const serialized = JSON.stringify(payload.messages);
		expect(serialized).toContain("tool_use");
		expect(serialized).toContain("real file output");
		expect(serialized).not.toContain("No result provided");
		expect(serialized).not.toContain("tool_addition");
	});
});
