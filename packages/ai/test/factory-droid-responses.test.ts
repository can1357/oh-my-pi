import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { FactoryDroidOptions } from "../src/providers/factory-droid";
import type { Context, ProviderSessionState } from "../src/types";
import { factoryModel, responsesChunks, workosJwt } from "./helpers/factory-droid";
import { factoryTurn } from "./helpers/tai6";

/** Responses-wire request facts the native parity projection cannot see: OpenAI-Platform, session ids, overrides. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PLATFORM_ORG = "org-bHuLtG1fGmYk5YaOihAAXFBw";

const context = (): Context => ({
	systemPrompt: ["OMP prompt"],
	messages: [{ role: "user", content: "hello", timestamp: 1 }],
	tools: [{ name: "Read", description: "Read a file", parameters: type({ path: "string" }) }],
});

/** Session-scoped options, with a credential carrying the WorkOS user id (`sub`) and org claims. */
const sessionOptions = (options: FactoryDroidOptions = {}): FactoryDroidOptions => ({
	apiKey: workosJwt({ sub: "user_123", external_org_id: "org-1" }),
	sessionId: "sess-1",
	reasoning: Effort.Medium,
	...options,
});

async function capture(id: string, options: FactoryDroidOptions = {}, upstream?: string) {
	const model = factoryModel(id, upstream ? [upstream] : undefined);
	return (await factoryTurn(model, responsesChunks("GPT_OK"), sessionOptions(options), context())).request;
}

describe("Factory Droid responses wire", () => {
	it.each([
		["gpt-5.2", "openai", PLATFORM_ORG],
		["gpt-5.6-sol", "azure_openai", PLATFORM_ORG],
		["gpt-5.6-terra", "bedrock_openai", undefined],
		["grok-4.7", "xai", undefined],
	] as const)("%s via %s sends OpenAI-Platform %s", async (id, upstream, platform) => {
		const request = await capture(id, {}, upstream);
		expect(request.headers["x-api-provider"]).toBe(upstream);
		expect(request.headers["openai-platform"] as string | undefined).toBe(platform);
	});

	it("derives safety_identifier from the session, never the token's user or org claims", async () => {
		const request = await capture("gpt-5.6-sol", {}, "openai");
		// Native computes userId ?? sessionId but never passes userId: the wire value is the session id
		// mapped to a v4-shaped uuid (shape pinned; exact bytes are algorithm-internal).
		expect(request.body.safety_identifier).toMatch(UUID);
		expect(request.body.safety_identifier).toBe(request.body.prompt_cache_key);
	});

	it("forwards an explicit caller toolChoice as-is but never the caller temperature", async () => {
		const request = await capture("gpt-5.2", { toolChoice: "none", temperature: 0.3 });
		expect(request.body.tool_choice).toBe("none");
		expect(request.body.temperature).toBeUndefined();
	});

	it.each([
		["gpt-5.2", "openai"],
		["gpt-5.2", "azure_openai"],
		["gpt-5.6-sol", "azure_openai"],
		["gpt-6-luna", "openai"],
	] as const)("%s via %s sends the literal none tier when reasoning is off", async (id, upstream) => {
		const request = await capture(id, { reasoning: undefined, disableReasoning: true }, upstream);
		expect(request.body.reasoning).toEqual({ effort: "none" });
		expect(request.body.include).toBeUndefined();
	});

	it.each([
		["gpt-6-luna", "openai", true],
		["gpt-6-luna", "bedrock_openai", false],
		["gpt-6-astra", "snowflake", false],
	] as const)(
		"%s via %s carries a mid-session effort change as configuration_update: %p",
		async (id, upstream, carried) => {
			const model = factoryModel(id, [upstream]);
			const ctx = context();
			const providerSessionState = new Map<string, ProviderSessionState>();
			const turn = (reasoning: Effort) =>
				factoryTurn(model, responsesChunks("GPT_OK"), sessionOptions({ providerSessionState, reasoning }), ctx);
			ctx.messages.push((await turn(Effort.Low)).result, { role: "user", content: "again", timestamp: 2 });
			const second = (await turn(Effort.High)).request.body;
			const items = (second.input as Record<string, unknown>[]).filter(item => item.type === "configuration_update");
			expect(second.reasoning).toMatchObject({ effort: carried ? "low" : "high" });
			expect(items).toEqual(carried ? [{ type: "configuration_update", reasoning: { effort: "high" } }] : []);
		},
	);
});

describe("Factory Droid Muse Spark 1.3 on Vertex Responses", () => {
	it("sends native's Responses body to the google upstream", async () => {
		const request = await capture("muse-spark-1.3", { reasoning: Effort.XHigh });
		expect(request.url).toEndWith("/api/llm/o/v1/responses");
		expect(request.headers["x-api-provider"]).toBe("google");
		expect(request.headers["openai-platform"] as string | undefined).toBeUndefined();
		expect(request.body).toMatchObject({
			model: "muse-spark-1.3",
			store: false,
			stream: true,
			reasoning: { effort: "xhigh", summary: "auto" },
			include: ["reasoning.encrypted_content"],
			parallel_tool_calls: true,
			max_output_tokens: 131072,
			prompt_cache_key: expect.any(String),
		});
		// Native configures none of the OpenAI-family request extras for this model.
		for (const field of ["text", "tool_choice", "safety_identifier", "service_tier", "prompt_cache_retention"]) {
			expect(request.body[field]).toBeUndefined();
		}
		// Vertex rejects `custom` tools; every tool is a non-strict function.
		expect(request.body.tools).toEqual([expect.objectContaining({ type: "function", name: "Read", strict: false })]);
	});

	it("drops its encrypted reasoning from the replayed tool turn, as native does", async () => {
		const model = factoryModel("muse-spark-1.3");
		const reasoning = { type: "reasoning", id: "rs_1", summary: [] };
		const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "Read" };
		const usage = { input_tokens: 9, output_tokens: 4, total_tokens: 13 };
		// The turn reasons (with encrypted content) and then calls Read.
		const chunks = [
			{ type: "response.created", response: { id: "resp_1", status: "in_progress" } },
			{ type: "response.output_item.added", output_index: 0, item: reasoning },
			{ type: "response.output_item.done", output_index: 0, item: { ...reasoning, encrypted_content: "ENCRYPTED" } },
			{ type: "response.output_item.added", output_index: 1, item: { ...call, arguments: "" } },
			{
				type: "response.function_call_arguments.delta",
				output_index: 1,
				item_id: "fc_1",
				delta: '{"path":"a.txt"}',
			},
			{
				type: "response.output_item.done",
				output_index: 1,
				item: { ...call, arguments: '{"path":"a.txt"}', status: "completed" },
			},
			{ type: "response.completed", response: { id: "resp_1", status: "completed", usage } },
		].map(chunk => JSON.stringify(chunk));
		const options = sessionOptions({ reasoning: Effort.High });
		const { result: first } = await factoryTurn(model, chunks, options, context());
		expect(first.content.some(block => block.type === "thinking")).toBe(true);
		const [toolCall] = first.content.filter(block => block.type === "toolCall");
		const followUp = { ...context() };
		followUp.messages.push(first, {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: "Read",
			content: [{ type: "text", text: "amber=1729" }],
			isError: false,
			timestamp: 3,
		});
		const input = (await factoryTurn(model, responsesChunks("SUM=1729"), options, followUp)).request.body.input as {
			type?: string;
		}[];
		expect(input.map(item => item.type)).toEqual(expect.arrayContaining(["function_call", "function_call_output"]));
		expect(input.filter(item => item.type === "reasoning")).toEqual([]);
		expect(JSON.stringify(input)).not.toContain("ENCRYPTED");
	});
});
