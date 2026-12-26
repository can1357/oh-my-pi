import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

interface Definition {
	name: string;
	description: string;
	input_schema: { properties: Record<string, unknown> };
}

interface MessagesRequest {
	model: string;
	system: unknown;
	tools: Definition[];
	messages: { role: string; content: unknown }[];
}

const A = getBundledModel("anthropic", "claude-opus-5-5");
const B = getBundledModel("anthropic", "claude-sonnet-5-5");
const TOOL = "mcp__tracker_lookup";

const V1 = { description: "Looks up a ticket", properties: { id: { type: "string" } } };

function mcpTool({ description, properties }: { description: string; properties: Record<string, unknown> }) {
	return {
		name: TOOL,
		label: TOOL,
		description,
		parameters: { type: "object", properties },
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	} as unknown as CustomTool;
}

/** A Messages API reply that reports a prompt-cache write, so the model's cache counts as warm. */
function reply(model: string): Response {
	const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 5000 };
	const events = [
		{
			type: "message_start",
			message: { id: "msg", type: "message", role: "assistant", content: [], model, usage, stop_reason: null },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Every definition of the tool a request carries, oldest first: the declaration, then those in messages. */
function definitions(request: MessagesRequest): Definition[] {
	const inline = request.messages.flatMap(({ content }) =>
		Array.isArray(content)
			? content.flatMap(block => (block.tool?.type === "tool_definition" ? [block.tool.definition] : []))
			: [],
	);
	return [...request.tools, ...inline].filter(definition => definition.name === TOOL);
}

/** What a request caches, without the breakpoints, which move with every request. */
function sent({ tools, system, messages }: MessagesRequest): Pick<MessagesRequest, "tools" | "system" | "messages"> {
	return JSON.parse(JSON.stringify({ tools, system, messages }), (key, value) =>
		key === "cache_control" ? undefined : value,
	);
}

describe("tool definitions on the wire across model switches", () => {
	const sessions: AgentSession[] = [];
	const stores: AuthStorage[] = [];
	let tempDir: TempDir;
	const threads = Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;

	beforeEach(() => {
		tempDir = TempDir.createSync("tool-redefinition-model-switch-");
		// A message-thread turn sends only its new messages; these read full replays.
		Bun.env.PI_ANTHROPIC_MESSAGE_THREADS = "0";
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const store of stores.splice(0)) store.close();
		tempDir.removeSync();
		if (threads === undefined) delete Bun.env.PI_ANTHROPIC_MESSAGE_THREADS;
		else Bun.env.PI_ANTHROPIC_MESSAGE_THREADS = threads;
	});

	async function open({
		sessionManager = SessionManager.inMemory(),
		tools = [],
	}: { sessionManager?: SessionManager; tools?: CustomTool[] } = {}) {
		const authStorage = await AuthStorage.create(tempDir.join(`auth-${stores.length}.db`));
		stores.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		const startupTools = tools as unknown as AgentTool[];
		const requests: MessagesRequest[] = [];
		const fetch = asGlobalFetch(async (_input, init) => {
			const request: MessagesRequest = JSON.parse(requestBodyText(init) ?? "{}");
			requests.push(request);
			return reply(request.model);
		});
		const agent = new Agent({
			getApiKey: () => "sk-ant-test",
			initialState: {
				model: A,
				systemPrompt: ["Stable system prompt."],
				tools: startupTools,
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			streamFn: (model, context, options) => streamSimple(model, context, { ...options, fetch }),
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			toolRegistry: new Map(startupTools.map(tool => [tool.name, tool])),
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Stable system prompt."] }),
		});
		sessions.push(session);
		return { session, requests };
	}

	it.each([
		["parameters", { ...V1, properties: { key: { type: "string" } } }],
		["description", { ...V1, description: "Looks up a ticket or an epic" }],
	])("keeps the newest %s after a switch back to a model with a warm cache", async (_label, v2) => {
		const { session, requests } = await open();
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.prompt("on A");
		session.agent.setModel(B);
		await session.prompt("on B");
		await session.refreshMCPTools([mcpTool(v2)]);
		await session.prompt("changed on B");
		session.agent.setModel(A);
		await session.prompt("back on A");
		await session.prompt("still on A");

		expect(requests.map(request => request.model)).toEqual([A.id, B.id, B.id, A.id, A.id]);
		// The cached prefix still declares the first definition; the last one sent is the live one.
		expect(requests[3].tools).toEqual(requests[0].tools);
		expect(requests[3].system).toEqual(requests[0].system);
		for (const request of requests.slice(2)) {
			expect(definitions(request)).toMatchObject([
				{ description: V1.description, input_schema: { properties: V1.properties } },
				{ description: v2.description, input_schema: { properties: v2.properties } },
			]);
		}
		// The next request only appends to what the switch back sent.
		const [back, still] = requests.slice(3).map(sent);
		expect({ ...still, messages: still.messages.slice(0, back.messages.length) }).toEqual(back);
		expect(JSON.stringify(requests[4].messages)).not.toContain("Tool availability changed.");
	});

	it("only appends to the cached request when a tool changes on the one model in use", async () => {
		const { session, requests } = await open();
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.prompt("first");
		await session.refreshMCPTools([mcpTool({ ...V1, properties: { key: { type: "string" } } })]);
		await session.prompt("second");

		const [first, second] = requests.map(sent);
		expect(definitions(requests[1])).toHaveLength(2);
		expect({ ...second, messages: second.messages.slice(0, first.messages.length) }).toEqual(first);
	});

	it("sends a description that changed while the session was closed", async () => {
		const v2 = { ...V1, description: "Looks up a ticket or an epic" };
		const sessionManager = SessionManager.inMemory();
		const live = await open({ sessionManager });
		await live.session.refreshMCPTools([mcpTool(V1)]);
		await live.session.prompt("first");

		// The server is up before the session opens, so no tool refresh follows.
		const resumed = await open({ sessionManager, tools: [mcpTool(v2)] });
		await resumed.session.prompt("second");

		expect(resumed.requests[0].tools).toEqual(live.requests[0].tools);
		expect(definitions(resumed.requests[0]).map(({ description }) => description)).toEqual([
			V1.description,
			v2.description,
		]);
	});

	it("sends the live description after a move to a branch that was given the old one", async () => {
		const v2 = { ...V1, description: "Looks up a ticket or an epic" };
		const { session, requests } = await open();
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.prompt("first");
		const branchPoint = session.sessionManager.getEntries().findLast(entry => entry.type === "message")!;
		await session.refreshMCPTools([mcpTool(v2)]);
		await session.prompt("second");
		await session.navigateTree(branchPoint.id);
		await session.prompt("other second");

		expect(requests[2].tools).toEqual(requests[0].tools);
		expect(definitions(requests[2]).map(({ description }) => description)).toEqual([V1.description, v2.description]);
	});

	it("does not define a tool again when a server lists the same schema in another key order", async () => {
		const v2 = { ...V1, properties: { id: { type: "string" }, limit: { type: "integer" } } };
		const reordered = { ...V1, properties: { limit: { type: "integer" }, id: { type: "string" } } };
		const { session, requests } = await open();
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.prompt("on A");
		session.agent.setModel(B);
		await session.prompt("on B");
		await session.refreshMCPTools([mcpTool(v2)]);
		await session.prompt("changed on B");
		await session.refreshMCPTools([mcpTool(reordered)]);
		await session.prompt("reordered on B");
		session.agent.setModel(A);
		await session.prompt("back on A");

		expect(definitions(requests[3])).toHaveLength(2);
		expect(definitions(requests[4])).toHaveLength(2);
	});
});
