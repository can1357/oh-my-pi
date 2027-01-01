import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgApplyToolChangesImmediately } from "@oh-my-pi/pi-coding-agent/session/context-settings";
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
	/** Responses API requests only. */
	input?: { type?: string; tools?: { name: string }[] }[];
}

const A = getBundledModel("anthropic", "claude-opus-5-5");
const B = getBundledModel("anthropic", "claude-sonnet-5-5");
const GPT = getBundledModel("openai", "gpt-5.4");
const GPT_NEXT = getBundledModel("openai", "gpt-5.5");
const TOOL = "mcp__tracker_lookup";

const V1 = { description: "Looks up a ticket", properties: { id: { type: "string" } } };

function mcpTool(
	{
		description,
		...schema
	}: {
		description: string;
		properties: Record<string, unknown>;
		required?: string[];
		$defs?: Record<string, unknown>;
	},
	name = TOOL,
): CustomTool {
	return {
		name,
		label: name,
		description,
		parameters: { type: "object", ...schema },
		execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
	} as unknown as CustomTool;
}

function sse(events: Record<string, unknown>[]): Response {
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A Responses API reply that reports a prompt-cache read, so the model's cache counts as warm. */
function responsesReply(): Response {
	const item = {
		type: "message",
		id: "msg",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "ok", annotations: [] }],
	};
	const usage = {
		input_tokens: 5010,
		input_tokens_details: { cached_tokens: 5000 },
		output_tokens: 1,
		total_tokens: 5011,
	};
	return sse([
		{ type: "response.created", response: { id: "resp" } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "resp", status: "completed", output: [item], usage } },
	]);
}

/** A Messages API reply that reports a prompt-cache write, so the model's cache counts as warm. */
function reply(model: string): Response {
	const usage = { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 5000 };
	return sse([
		{
			type: "message_start",
			message: { id: "msg", type: "message", role: "assistant", content: [], model, usage, stop_reason: null },
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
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

function notices(session: AgentSession) {
	return session.agent.state.messages.filter(
		message => message.role === "custom" && message.customType === "tool-roster-notice",
	);
}

describe("tool definitions on the wire across model switches", () => {
	const sessions: AgentSession[] = [];
	const stores: AuthStorage[] = [];
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("tool-redefinition-model-switch-");
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const store of stores.splice(0)) store.close();
		tempDir.removeSync();
		setSystemTime();
	});

	async function open({
		sessionManager = SessionManager.inMemory(),
		tools = [],
		model = A,
		beforeReply,
	}: {
		sessionManager?: SessionManager;
		tools?: CustomTool[];
		model?: Model;
		/** Runs after a request was sent, before its reply starts. */
		beforeReply?: (request: MessagesRequest) => Promise<void>;
	} = {}) {
		const authStorage = await AuthStorage.create(tempDir.join(`auth-${stores.length}.db`));
		stores.push(authStorage);
		authStorage.keys.setRuntime("anthropic", "sk-ant-test");
		authStorage.keys.setRuntime("openai", "sk-test");
		const startupTools = tools as unknown as AgentTool[];
		const requests: MessagesRequest[] = [];
		const fetch = asGlobalFetch(async (_input, init) => {
			const request: MessagesRequest = JSON.parse(requestBodyText(init) ?? "{}");
			requests.push(request);
			await beforeReply?.(request);
			return request.model.startsWith("gpt-") ? responsesReply() : reply(request.model);
		});
		const agent = new Agent({
			getApiKey: () => "sk-ant-test",
			initialState: {
				model,
				systemPrompt: ["Stable system prompt."],
				tools: startupTools,
				messages: sessionManager.buildSessionContext().messages,
			},
			convertToLlm,
			// A stateful turn sends only its new messages; these read full replays.
			streamFn: (model, context, options) =>
				streamSimple(model, context, { ...options, statefulResponses: false, fetch }),
		});
		const registry = new Map(startupTools.map(tool => [tool.name, tool]));
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			toolRegistry: registry,
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Stable system prompt."] }),
		});
		sessions.push(session);
		const roster = (names: string[]) => session.setActiveToolPresentation(names, []);
		return { session, requests, roster, registry };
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
		expect(notices(session)).toHaveLength(0);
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

	it.each([
		["by default", false],
		["when tool changes apply immediately", true],
	])(
		"only appends to Claude's request when parameters change during a transcript's first (%s)",
		async (_label, now) => {
			let changed = false;
			const { session, requests } = await open({
				beforeReply: async () => {
					if (changed) return;
					changed = true;
					await session.refreshMCPTools([mcpTool({ ...V1, properties: { key: { type: "string" } } })]);
				},
			});
			cfgApplyToolChangesImmediately.set(session.settings, now);
			await session.refreshMCPTools([mcpTool(V1)]);
			await session.prompt("changed during this request");
			await session.prompt("next");
			await session.prompt("after that");

			const [first, second, third] = requests.map(sent);
			expect(first.tools).toMatchObject([{ name: TOOL, input_schema: { properties: V1.properties } }]);
			for (const request of [second, third]) {
				expect({ ...request, messages: request.messages.slice(0, first.messages.length) }).toEqual(first);
			}
			for (const request of requests.slice(1)) {
				expect(definitions(request).map(({ input_schema }) => Object.keys(input_schema.properties))).toEqual([
					["id"],
					["key"],
				]);
			}
			expect(session.headChangeHeld).toBe(false);
			expect(notices(session)).toHaveLength(0);

			// A forced fold declares the live parameters.
			await session.forceHeadFold();
			await session.prompt("folded");
			expect(requests[3].tools).toMatchObject([{ name: TOOL, input_schema: { properties: { key: {} } } }]);
		},
	);

	it("declares only the live parameters when they change before the first request", async () => {
		const { session, requests } = await open();
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.refreshMCPTools([mcpTool({ ...V1, properties: { key: { type: "string" } } })]);
		await session.prompt("first");

		expect(definitions(requests[0]).map(({ input_schema }) => Object.keys(input_schema.properties))).toEqual([
			["key"],
		]);
	});

	it("declares parameters that change during a transcript's first request once Claude refused redefinitions", async () => {
		let changed = false;
		const { session, requests } = await open({
			beforeReply: async () => {
				if (changed) return;
				changed = true;
				await session.refreshMCPTools([mcpTool({ ...V1, properties: { key: { type: "string" } } })]);
			},
		});
		session.noteProviderLatch({ provider: A.provider, api: A.api, modelId: A.id, name: "inline-tools" });
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.prompt("changed during this request");
		await session.prompt("next");

		expect(definitions(requests[1]).map(({ input_schema }) => Object.keys(input_schema.properties))).toEqual([
			["key"],
		]);
		expect(notices(session)).toHaveLength(0);
	});

	it("redefines only the added one of two GPT tools that change, and gives both as they are once the cache is cold", async () => {
		const v2 = { ...V1, properties: { key: { type: "string" } } };
		const ADDED = "mcp__tracker_added";
		const { session, requests } = await open({ model: GPT });
		await session.refreshMCPTools([mcpTool(V1)]);
		await session.prompt("first");
		await session.refreshMCPTools([mcpTool(V1), mcpTool(V1, ADDED)]);
		await session.prompt("added");
		await session.refreshMCPTools([mcpTool(v2), mcpTool(v2, ADDED)]);
		await session.prompt("changed");

		expect(requests[2].tools).toEqual(requests[0].tools);
		const items = requests[2].input?.filter(item => item.type === "additional_tools");
		expect(items).toMatchObject([
			{ tools: [{ name: ADDED, parameters: { required: ["id"] } }] },
			{ tools: [{ name: ADDED, parameters: { required: ["key"] } }] },
		]);
		expect(notices(session)).toMatchObject([{ details: { added: [], removed: [], changed: [TOOL] } }]);

		setSystemTime(new Date(Date.now() + 48 * 60 * 60_000));
		await session.prompt("once the cache is cold");
		// The added tool stays in its item, which now gives the live definition.
		expect(requests[3].tools).toMatchObject([{ name: TOOL, parameters: { required: ["key"] } }]);
		expect(requests[3].tools).toHaveLength(1);
		expect(JSON.stringify(requests[3])).not.toContain('"required":["id"]');
	});

	describe("when a tool GPT got mid-conversation is removed and the cache expires before the next request", () => {
		/** Every tool a request offers: the declared ones, then those in `additional_tools` items. */
		const offered = ({ tools, input = [] }: MessagesRequest) =>
			[...tools, ...input.flatMap(item => item.tools ?? [])].map(tool => tool.name);
		const expireCache = () => setSystemTime(new Date(Date.now() + 48 * 60 * 60_000));

		it("tells GPT with that request, once, about a redefined tool it still offers, and about its return", async () => {
			const v2 = { ...V1, properties: { key: { type: "string" } } };
			const { session, requests } = await open({ model: GPT });
			await session.prompt("first");
			for (const definition of [V1, v2]) {
				await session.refreshMCPTools([mcpTool(definition)]);
				await session.prompt("changed");
			}
			await session.refreshMCPTools([]);
			expireCache();
			for (const prompt of ["removed", "still removed"]) {
				await session.prompt(prompt);
				expect(offered(requests.at(-1)!)).toContain(TOOL);
				expect(notices(session)).toMatchObject([{ details: { added: [], removed: [TOOL], changed: [] } }]);
			}

			await session.refreshMCPTools([mcpTool(v2)]);
			expireCache();
			for (const prompt of ["returned", "still there"]) {
				await session.prompt(prompt);
				expect(notices(session).slice(1)).toMatchObject([
					{ details: { added: [], removed: [], changed: [], restored: [TOOL] } },
				]);
			}
		});

		it.each([
			["tells GPT about the goal tool, which stays offered", "goal", true],
			["does not tell GPT about a tool the request no longer offers", "bash", false],
		])("%s", async (_label, name, stays) => {
			const { session, requests, roster } = await open({
				model: GPT,
				tools: ["read", name].map(tool => mcpTool(V1, tool)),
			});
			await roster(["read"]);
			await session.prompt("first");
			await roster(["read", name]);
			await session.prompt("added");
			await roster(["read"]);
			expireCache();
			for (const prompt of ["removed", "still removed"]) {
				await session.prompt(prompt);
				expect(offered(requests.at(-1)!).includes(name)).toBe(stays);
				expect(notices(session)).toMatchObject(
					stays ? [{ details: { added: [], removed: [name], changed: [] } }] : [],
				);
			}
		});
	});

	it.each([
		["another GPT model", GPT],
		["Claude", A],
	])(
		"keeps a GPT model's declaration when a tool changes during its first request after %s",
		async (_label, before) => {
			const v2 = { ...V1, properties: { key: { type: "string" } } };
			let changed = false;
			const { session, requests } = await open({
				model: before,
				beforeReply: async ({ model }) => {
					if (model !== GPT_NEXT.id || changed) return;
					changed = true;
					await session.refreshMCPTools([mcpTool(v2)]);
				},
			});
			await session.refreshMCPTools([mcpTool(V1)]);
			await session.prompt("on the earlier model");
			session.agent.setModel(GPT_NEXT);
			await session.prompt("changed during this request");
			await session.prompt("next");
			await session.prompt("after that");

			const [first, ...later] = requests.slice(1);
			expect(first.tools).toMatchObject([{ name: TOOL, parameters: { required: ["id"] } }]);
			for (const { tools, input } of later) {
				expect(JSON.stringify(tools)).toBe(JSON.stringify(first.tools));
				expect(input?.filter(item => item.type === "additional_tools")).toEqual([]);
			}
			expect(session.headChangeHeld).toBe(true);
			expect(notices(session)).toMatchObject([{ details: { added: [], removed: [], changed: [TOOL] } }]);

			setSystemTime(new Date(Date.now() + 48 * 60 * 60_000));
			await session.prompt("once the cache is cold");
			expect(requests.at(-1)!.tools).toMatchObject([{ name: TOOL, parameters: { required: ["key"] } }]);
		},
	);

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

	describe("when a server lists the same `required` names in another order", () => {
		const id = { type: "string" };
		const limit = { type: "integer" };
		const listed = {
			...V1,
			properties: { id, limit, range: { type: "object", properties: { id, limit }, required: ["id", "limit"] } },
			required: ["id", "limit"],
		};
		const reordered = {
			...V1,
			properties: { range: { type: "object", properties: { limit, id }, required: ["limit", "id"] }, limit, id },
			required: ["limit", "id"],
		};

		it.each([
			["GPT", GPT],
			["Claude", A],
		])("sends %s no notice and no new definition", async (_label, model) => {
			const { session, requests } = await open({ model });
			await session.refreshMCPTools([mcpTool(listed)]);
			await session.prompt("first");
			await session.refreshMCPTools([mcpTool(reordered)]);
			expect(session.headChangeHeld).toBe(false);
			await session.prompt("second");

			expect(JSON.stringify(requests[1].tools)).toBe(JSON.stringify(requests[0].tools));
			expect(JSON.stringify(requests[1])).not.toContain("tool_definition");
			expect(notices(session)).toHaveLength(0);
		});

		it("still redefines a tool whose required names differ", async () => {
			const { session, requests } = await open();
			await session.refreshMCPTools([mcpTool(listed)]);
			await session.prompt("first");
			await session.refreshMCPTools([mcpTool({ ...listed, required: ["id"] })]);
			await session.prompt("second");

			expect(definitions(requests[1])).toHaveLength(2);
		});
	});

	describe("with a tool disabled around a round trip to another model", () => {
		const READ = ["read"];
		const BOTH = ["read", "bash"];
		const startupTools = () => BOTH.map(name => mcpTool(V1, name));
		const reshaped = mcpTool({ description: "Runs a script", properties: { script: { type: "string" } } }, "bash");

		it.each([
			["before the other model's first request", false],
			["before the switch", true],
		])("keeps GPT's declared tools when it was disabled %s", async (_label, beforeSwitch) => {
			const { session, requests, roster } = await open({ model: GPT, tools: startupTools() });
			await session.prompt("on GPT");
			if (beforeSwitch) {
				await roster(READ);
				await session.prompt("disabled on GPT");
			}
			session.agent.setModel(A);
			await roster(READ);
			await session.prompt("on Claude");
			session.agent.setModel(GPT);
			await session.prompt("back on GPT");
			await session.prompt("still on GPT");

			expect(requests[0].tools.map(tool => tool.name)).toEqual(BOTH);
			for (const { model, tools } of requests) if (model === GPT.id) expect(tools).toEqual(requests[0].tools);
		});

		it.each([
			["after a Claude turn", true],
			["with GPT turns only", false],
		])("keeps each GPT model's own declaration across a switch between two (%s)", async (_label, claudeFirst) => {
			const { session, requests, roster } = await open({ model: claudeFirst ? A : GPT, tools: startupTools() });
			if (claudeFirst) {
				await session.prompt("on Claude");
				session.agent.setModel(GPT);
			}
			await session.prompt("on the first GPT");
			await roster(READ);
			await session.prompt("disabled there");
			session.agent.setModel(GPT_NEXT);
			await session.prompt("on the second GPT");
			session.agent.setModel(GPT);
			await session.prompt("back");
			expect(session.headChangeHeld).toBe(true);
			await session.prompt("still there");
			session.agent.setModel(GPT_NEXT);
			await session.prompt("on the second GPT again");

			const toolsOf = (model: Model) =>
				requests.filter(request => request.model === model.id).map(({ tools }) => tools);
			const first = toolsOf(GPT);
			expect(first).toHaveLength(4);
			expect(first[0].map(tool => tool.name).sort()).toEqual(["bash", "read"]);
			for (const tools of first) expect(JSON.stringify(tools)).toBe(JSON.stringify(first[0]));
			const second = toolsOf(GPT_NEXT);
			expect(second.map(tools => tools.map(tool => tool.name))).toEqual([READ, READ]);
		});

		it("keeps a tool added on one GPT model out of the other's cached request", async () => {
			const { session, requests, roster } = await open({ model: GPT, tools: startupTools() });
			await roster(READ);
			await session.prompt("on the first GPT");
			session.agent.setModel(GPT_NEXT);
			await session.prompt("on the second GPT");
			await roster(BOTH);
			await session.prompt("added there");
			session.agent.setModel(GPT);
			await session.prompt("back");

			const items = requests.map(({ input }) => input?.filter(item => item.type === "additional_tools"));
			expect(items.map(item => item?.length)).toEqual([0, 0, 1, 1]);
			expect(requests[3].tools).toEqual(requests[0].tools);
			// Sent to this model only now: at the end of its request, not where the other model got it.
			expect(requests[3].input?.at(-1)?.type).toBe("additional_tools");
		});

		it("tells GPT once, after a resume, about a removal only an agent-initiated turn followed", async () => {
			const directory = tempDir.join("sessions");
			const live = await open({
				model: GPT,
				tools: startupTools(),
				sessionManager: SessionManager.create(tempDir.path(), directory),
			});
			await live.session.prompt("first");
			await live.roster(READ);
			await live.session.sendCustomMessage(
				{ customType: "test-agent-turn", content: "continue", display: false, attribution: "agent" },
				{ triggerTurn: true },
			);
			await live.session.agent.waitForIdle();
			expect(live.requests).toHaveLength(2);
			expect(notices(live.session)).toHaveLength(0);
			const file = live.session.sessionManager.getSessionFile()!;
			await live.session.dispose();
			sessions.splice(sessions.indexOf(live.session), 1);

			const resumed = await open({
				model: GPT,
				tools: startupTools().slice(0, 1),
				sessionManager: await SessionManager.open(file, directory),
			});
			// Told with the first request, and not again with the next.
			for (const prompt of ["second", "third"]) {
				await resumed.session.prompt(prompt);
				expect(notices(resumed.session)).toMatchObject([
					{ details: { added: [], removed: ["bash"], changed: [] } },
				]);
			}

			for (const { tools } of resumed.requests) expect(tools).toEqual(live.requests[0].tools);
		});

		it("tells GPT nothing about a tool enabled and disabled again between two requests", async () => {
			const { session, requests, roster } = await open({ model: GPT, tools: startupTools() });
			await roster(READ);
			await session.prompt("first");
			await session.refreshMCPTools([mcpTool(V1)]);
			await session.refreshMCPTools([]);
			await roster(BOTH);
			await roster(READ);
			await session.prompt("second");

			expect(requests[1].tools).toEqual(requests[0].tools);
			expect(requests[1].input?.filter(item => item.type === "additional_tools")).toEqual([]);
			expect(notices(session)).toHaveLength(0);
		});

		it("keeps replaying to GPT a disabled tool that was added mid-conversation", async () => {
			const { session, requests, roster } = await open({ model: GPT, tools: startupTools() });
			await roster(READ);
			await session.prompt("on GPT");
			await roster(BOTH);
			await session.prompt("added on GPT");
			session.agent.setModel(A);
			await roster(READ);
			await session.prompt("on Claude");
			session.agent.setModel(GPT);
			await session.prompt("back on GPT");

			const items = requests.map(({ input }) => input?.filter(item => item.type === "additional_tools"));
			expect(items[1]).toHaveLength(1);
			expect(items[3]).toEqual(items[1]);
			expect(requests[3].tools).toEqual(requests[0].tools);
		});

		it.each([
			["GPT", GPT],
			["Claude", A],
		])("declares it to %s as first sent when another model was given a newer definition", async (_label, model) => {
			const { session, requests, roster, registry } = await open({ model, tools: startupTools() });
			await session.prompt("first");
			session.agent.setModel(B);
			await session.prompt("on the other model");
			registry.set("bash", reshaped as unknown as AgentTool);
			await roster(BOTH);
			await session.prompt("changed there");
			await roster(READ);
			await session.prompt("disabled there");
			session.agent.setModel(model);
			await session.prompt("back");

			expect(JSON.stringify(requests[2])).toContain("Runs a script");
			expect(requests[4].model).toBe(model.id);
			expect(requests[4].tools).toEqual(requests[0].tools);
		});
	});
});
