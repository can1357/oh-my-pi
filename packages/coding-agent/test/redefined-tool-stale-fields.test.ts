import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentEvent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockContent } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { fileToolSession } from "./helpers/Ucodingagen24";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { CustomToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/wrapper";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper, wrapRegisteredTools } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { MCPTool } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { customToolToDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import { createMCPProxyTools } from "@oh-my-pi/pi-coding-agent/task/executor";
import { toWorkerCustomTool } from "@oh-my-pi/pi-coding-agent/thread/services/integrations";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

type Json = Record<string, unknown>;

function model(id: string): Model {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 2048,
	});
}
const MODEL = model("mock");
const OTHER_MODEL = model("mock-b");

const object = (properties: Json, required: string[] = [], rest: Json = {}): Json => ({
	type: "object",
	properties,
	required,
	...rest,
});
const text = { type: "string" };
const flag = { type: "boolean" };

const GUARDED = object({ target: text, dryRun: flag }, ["target"]);
const UNGUARDED = object({ target: text }, ["target"]);
const STALE = { target: "prod", dryRun: true };
const CURRENT = { target: "staging" };

interface Options {
	schema?: Json;
	manager?: SessionManager;
	lenient?: boolean;
	intentTracing?: boolean;
	pruned?: boolean;
	name?: string;
}

const offered = (inputSchema: Json) =>
	MCPTool.fromTools({ name: "ops" } as never, [{ name: "deploy", inputSchema }] as never)[0]!;
/** The part of the tool that a new definition from its server replaces. */
const definitionOf = (inputSchema: Json) => {
	const { parameters, mcpInputSchema } = offered(inputSchema);
	return { parameters: parameters as AgentTool["parameters"], mcpInputSchema };
};
/** `tool` as a worker thread receives it: its data is cloned, its functions stay callable. */
const received = (tool: CustomTool) =>
	Object.fromEntries(
		Object.entries(toWorkerCustomTool(tool)).map(([key, value]) => [
			key,
			typeof value === "function" ? value : structuredClone(value),
		]),
	) as unknown as CustomTool;

describe("calls to a tool redefined during the session", () => {
	const sessions: AgentSession[] = [];
	const dirs: string[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
	});

	function start(options: Options = {}) {
		const manager = options.manager ?? SessionManager.inMemory();
		const runs: Json[] = [];
		const name = options.name ?? "deploy";
		let whileReplying: (() => Promise<void>) | undefined;
		const tool: AgentTool & { mcpServerName: string; mcpToolName: string; mcpInputSchema: unknown } = {
			name,
			mcpServerName: "ops",
			mcpToolName: "deploy",
			label: "deploy",
			description: "Deploys a target",
			...definitionOf(options.schema ?? GUARDED),
			strict: false,
			lenientArgValidation: options.lenient,
			execute: async (_id, args) => {
				runs.push(args as Json);
				return { content: [{ type: "text", text: "deployed" }] };
			},
		};
		const replies: MockContent[][] = [];
		const requests: Message[][] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			intentTracing: options.intentTracing,
			pruneToolDescriptions: options.pruned,
			initialState: {
				model: MODEL,
				systemPrompt: ["system"],
				tools: [tool],
				messages: manager.buildSessionContext().messages,
			},
			convertToLlm,
			speculativeToolExecution: {
				enabled: true,
				host: { authorizeLaunch: () => ({ allowed: true }) },
			},
			streamFn: async (requestModel, context, streamOptions) => {
				requests.push([...context.messages]);
				const change = whileReplying;
				whileReplying = undefined;
				await change?.();
				return createMockModel({
					id: requestModel.id,
					provider: requestModel.provider,
					responses: [{ content: replies.shift() ?? ["ok"], usage: { input: 10, cacheWrite: 100 } }],
				}).stream(requestModel, context, streamOptions);
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: manager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: {
				getApiKey: async () => "test-key",
				find: (_provider: string, id: string) => [MODEL, OTHER_MODEL].find(candidate => candidate.id === id),
				isUsingOAuth: () => false,
			} as never,
			toolRegistry: new Map([[tool.name, tool]]),
			builtInToolNames: [],
			rebuildSystemPrompt: async () => ({ systemPrompt: ["system"] }),
		});
		sessions.push(session);
		return {
			session,
			manager,
			runs,
			tool,
			/** Changes the live definition as a server's `tools/list_changed` does. */
			async redefine(schema: Json) {
				Object.assign(tool, definitionOf(schema));
				await session.proposeHeadRefresh();
			},
			/** Runs `change` once the next request is out and before its reply arrives. */
			onNextReply(change: () => Promise<void>) {
				whileReplying = change;
			},
			/** Sends a prompt answered with one call per entry of `calls`; returns each call's result. */
			async call(...calls: Json[]) {
				replies.push(calls.map(args => ({ type: "toolCall", name, arguments: args })));
				await session.prompt("go");
				return requests
					.at(-1)!
					.filter(message => message.role === "toolResult")
					.slice(-calls.length)
					.map(message => ({
						refused: message.isError === true,
						text: message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
					}));
			},
		};
	}

	/** A session that sent one turn under `before`, whose tool then changed to `after`. */
	async function redefined(before: Json, after: Json, options: Options = {}) {
		const harness = start({ ...options, schema: before });
		await harness.session.prompt("first");
		await harness.redefine(after);
		return harness;
	}

	it("refuses a call that still sends a removed guard field, naming it and the current parameters", async () => {
		const { call, runs } = await redefined(
			GUARDED,
			object({ target: { type: "string", description: "SECRET-SAUCE" } }, ["target"]),
		);

		const [result] = await call(STALE);

		expect(runs).toEqual([]);
		expect(result!.refused).toBe(true);
		expect(result!.text).toContain('no longer has "dryRun"');
		expect(result!.text).toContain("Expected parameters: target (required)");
		expect(result!.text).not.toContain("SECRET-SAUCE");
	});

	it("runs a built-in read with range fields that only an earlier tool of that name declared", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-redefined-"));
		dirs.push(dir);
		await Bun.write(path.join(dir, "big.txt"), Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n"));
		const number = { type: "number" };
		const harness = start({ name: "read", schema: object({ path: text, offset: number, limit: number }, ["path"]) });
		await harness.session.prompt("first");
		const settings = Settings.isolated({ "edit.mode": "replace", readLineNumbers: false });
		harness.session.agent.setTools([new ReadTool(fileToolSession(dir, settings)) as unknown as AgentTool]);

		const [result] = await harness.call({ path: "big.txt", offset: 100, limit: 2 });

		expect(result!.text).toContain("line 100\nline 101");
		expect(result!.refused).toBe(false);
	});

	it("runs calls that an open union branch or a string branch still takes", async () => {
		const definition = (price: Json, body: Json) =>
			object({
				filter: { anyOf: [{ type: "object", additionalProperties: true }, object({ price: object(price) })] },
				body: { anyOf: [text, object(body)] },
			});
		const { call, runs } = await redefined(
			definition({ min: text, max: text }, { json: text, form: text }),
			definition({ min: text }, { json: text }),
		);
		const sent = [{ filter: { price: { max: "3" } } }, { body: '{"form": "A-12"}' }];
		for (const args of sent) await call(args);
		expect(runs).toEqual(sent);
	});

	it("refuses a lone string sent under the old name instead of moving it to the new one", async () => {
		const { call, runs } = await redefined(
			object({ branch: text }, ["branch"]),
			object({ target: text }, ["target"]),
		);

		const [result] = await call({ branch: "main" });

		expect(runs).toEqual([]);
		expect(result!.text).toContain('no longer has "branch"');
	});

	it.each([
		["stale first", [STALE, CURRENT], [true, false]],
		["stale last", [CURRENT, STALE], [false, true]],
	])("runs the current call of a mixed reply exactly once (%s)", async (_order, calls, refused) => {
		const { call, runs } = await redefined(GUARDED, UNGUARDED);

		const results = await call(...calls);

		expect(runs).toEqual([CURRENT]);
		expect(results.map(result => result.refused)).toEqual(refused);
	});

	// Strict providers make the model send every key the request declared, with null for "no value".
	it("refuses a removed field in an item that a flattened key replaces", async () => {
		const closed = { additionalProperties: false };
		const list = (fields: Json) => object({ at: { type: "array", items: object(fields, [], closed) } }, [], closed);
		const { call, runs } = await redefined(list({ x: text, y: text }), list({ x: text }));

		const [result] = await call({ at: [{ x: "1", y: "2" }], "at[0]": { x: "3" } });

		expect(result!.text).toContain('no longer has "at.y"');
		expect(runs).toEqual([]);
	});

	it("refuses a call that sends a removed field as whitespace", async () => {
		const closed = { additionalProperties: false };
		const { call, runs } = await redefined(
			object({ rows: text, delimiter: text }, ["rows"], closed),
			object({ rows: text }, ["rows"], closed),
		);

		const results = await call(
			{ rows: "a", delimiter: "\t" },
			{ rows: "a", delimiter: "\n" },
			{ rows: "a", delimiter: " " },
		);

		expect(results.map(result => result.refused)).toEqual([true, true, true]);
		expect(runs).toEqual([]);
	});

	it("runs a call that sends a removed field only as a null placeholder", async () => {
		const closed = { additionalProperties: false };
		const { call, runs } = await redefined(
			object({ target: text, dryRun: flag }, ["target"], closed),
			object({ target: text }, ["target"], closed),
		);

		const [result] = await call({ ...CURRENT, dryRun: null });

		expect(result!.refused).toBe(false);
		expect(runs).toEqual([CURRENT]);
	});

	it("refuses unknown fields of a tool that otherwise takes raw arguments", async () => {
		const { call, runs } = await redefined(GUARDED, UNGUARDED, { lenient: true });

		await call(STALE);

		expect(runs).toEqual([]);
	});

	it.each([{}, { intentTracing: true }, { pruned: true }, { intentTracing: true, pruned: true }])(
		"keeps today's argument repair for a tool that was not redefined (%o)",
		async options => {
			const { call, runs, redefine } = start({
				schema: object({ target: text }, ["target"], { additionalProperties: false }),
				...options,
			});
			await call({ target: "a", dryRun: true });
			await redefine(
				object({ target: { ...text, description: "Reworded" } }, ["target"], { additionalProperties: false }),
			);
			await call({ target: "b", dryRun: true });
			await call({ branch: "c" });

			expect(runs).toEqual([{ target: "a" }, { target: "b" }, { target: "c" }]);
		},
	);

	it("refuses by a definition that replaced the tool while the reply streamed", async () => {
		const harness = start();
		harness.onNextReply(async () => {
			harness.session.agent.setTools([{ ...harness.tool, ...definitionOf(UNGUARDED) }]);
		});

		const results = await harness.call(STALE, CURRENT);

		expect(results.map(result => result.refused)).toEqual([true, false]);
		expect(harness.runs).toEqual([CURRENT]);
	});

	it("refuses a field that only the replaced definition recovers from another argument", async () => {
		const harness = start({ schema: object({ target: text, dryRun: flag, count: text }, ["target", "count"]) });
		harness.onNextReply(async () => {
			// `count` is optional now, so by this definition the call is valid as sent and nothing is recovered.
			const now = definitionOf(object({ target: text, count: text }, ["target"]));
			harness.session.agent.setTools([{ ...harness.tool, ...now }]);
		});

		await harness.call({
			target:
				"prod</arg_key>\n<arg_key>dryRun</arg_key>\n<arg_value>true</arg_value>\n<arg_key>count</arg_key>\n<arg_value>3",
		});

		expect(harness.runs).toEqual([]);
	});

	it("runs a field that comes back while the reply streams, if validation kept it", async () => {
		const harness = await redefined(GUARDED, UNGUARDED);
		harness.onNextReply(async () => {
			harness.session.agent.setTools([{ ...harness.tool, ...definitionOf(GUARDED) }]);
		});

		await harness.call(STALE);

		expect(harness.runs).toEqual([STALE]);
	});

	it("runs a field of only line ends that comes back while the reply streams, if validation kept it", async () => {
		const before = object({ target: text, label: text }, ["target"]);
		const harness = await redefined(before, UNGUARDED);
		harness.onNextReply(async () => {
			harness.session.agent.setTools([{ ...harness.tool, ...definitionOf(before) }]);
		});

		const [result] = await harness.call({ target: "a", label: "\n" });

		expect(result!.refused).toBe(false);
		expect(harness.runs).toHaveLength(1);
	});

	it.each([
		["as it was", GUARDED],
		["in a reference", { type: "object", $ref: "#/$defs/Guarded", $defs: { Guarded: GUARDED } }],
	])("refuses a field that comes back %s while the reply streams, if validation dropped it", async (_name, back) => {
		const harness = await redefined(GUARDED, { ...UNGUARDED, additionalProperties: false });
		harness.onNextReply(async () => {
			harness.session.agent.setTools([{ ...harness.tool, ...definitionOf(back) }]);
		});

		const [result] = await harness.call(STALE);

		expect(result!.refused).toBe(true);
		expect(result!.text).toContain('"dryRun"');
		expect(harness.runs).toEqual([]);

		await harness.call(STALE);
		expect(harness.runs).toEqual([STALE]);
	});

	it("refuses a removed field that ran into the array before it", async () => {
		const targets = { type: "array", items: text };
		const { call, runs } = await redefined(object({ targets, dryRun: flag }), object({ targets }));

		const [result] = await call({
			targets: '["prod"]</arg_key>\n<arg_key>dryRun</arg_key>\n<arg_value>true</arg_value>',
		});

		expect(result!.text).toContain('no longer has "dryRun"');
		expect(runs).toEqual([]);
	});

	it("still refuses when the model is switched together with the definition while the reply streams", async () => {
		const harness = start();
		harness.onNextReply(async () => {
			await harness.redefine(UNGUARDED);
			harness.session.agent.setModel(OTHER_MODEL);
		});

		await harness.call(STALE);

		expect(harness.runs).toEqual([]);
	});

	it("counts a removed field named like an annotation", async () => {
		const { call, runs } = await redefined(object({ target: text, title: text }), object({ target: text }));

		await call({ target: "a", title: "b" });

		expect(runs).toEqual([]);
	});

	it("still ignores the harness intent field of a redefined tool", async () => {
		const { call, runs } = await redefined(GUARDED, UNGUARDED, { intentTracing: true });

		await call({ i: "Deploying staging", ...CURRENT });

		expect(runs).toEqual([CURRENT]);
	});

	it("runs a call whose intent quotes the tag of a removed field", async () => {
		const closed = { additionalProperties: false };
		const { call, runs } = await redefined(
			object({ target: text, dryRun: flag }, ["target"], closed),
			object({ target: text }, ["target"], closed),
			{ intentTracing: true },
		);

		await call({ i: "Escaping <arg_key>dryRun</arg_key> in logs", ...CURRENT });
		await call({ i: "Deploying", ...STALE });

		expect(runs).toEqual([CURRENT]);
	});

	it.each([
		["additionalProperties: true", { additionalProperties: true }, false],
		["additionalProperties: schema", { additionalProperties: flag }, false],
		["patternProperties", { patternProperties: { "^dry": flag } }, false],
		["additionalProperties: false", { additionalProperties: false }, true],
		["nothing said", {}, true],
	])("accepts extra fields only where the current schema allows them: %s", async (_name, rest, refused) => {
		const { call, runs } = await redefined(GUARDED, object({ target: text }, ["target"], rest));

		await call(STALE);

		expect(runs).toEqual(refused ? [] : [STALE]);
	});

	describe("after a resume", () => {
		/** Resumes `live`'s transcript in a new process whose server now offers `schema`. */
		async function resume(live: { manager: SessionManager; session: AgentSession }, schema: Json) {
			const file = live.manager.getSessionFile()!;
			await live.manager.flush();
			sessions.splice(sessions.indexOf(live.session), 1);
			await live.session.dispose();
			return start({ schema, manager: await SessionManager.open(file) });
		}
		async function onDisk() {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-redefined-"));
			dirs.push(dir);
			return start({ manager: SessionManager.create(dir, dir) });
		}

		it.each(["before", "after"])("still refuses the old field when the tool changed %s the restart", async when => {
			const live = await onDisk();
			await live.call(STALE);
			if (when === "before") await live.redefine(UNGUARDED);
			const resumed = await resume(live, UNGUARDED);

			const results = await resumed.call(STALE, CURRENT);

			expect(results.map(result => result.refused)).toEqual([true, false]);
			expect(resumed.runs).toEqual([CURRENT]);
		});

		it("keeps repairing a tool that did not change", async () => {
			const live = await onDisk();
			await live.call(STALE);
			const resumed = await resume(live, GUARDED);

			await resumed.call({ ...STALE, extra: 1 });

			expect(resumed.runs).toHaveLength(1);
		});
	});

	it("keeps refusing after a fold and a compaction, and stops after /clear", async () => {
		const harness = await redefined(GUARDED, UNGUARDED);
		await harness.session.forceHeadFold();
		await harness.call(CURRENT);
		const lastUser = harness.manager
			.getBranch()
			.findLast(entry => entry.type === "message" && entry.message.role === "user")!;
		harness.manager.appendCompaction("summary", undefined, lastUser.id, 1000);
		await harness.call(STALE);
		expect(harness.runs).toEqual([CURRENT]);

		harness.manager.appendResetBoundary();
		await harness.call(STALE);
		expect(harness.runs).toHaveLength(2);
	});

	it.each([false, true])(
		"refuses a field only a held definition had, shown by a refusal, once the old one is back (resumed: %s)",
		async resumed => {
			const closed = { additionalProperties: false };
			const before = object({ target: text, force: flag }, ["target"], closed);
			const held = object({ target: text, dryRun: flag }, ["target"], closed);
			let harness = await redefined(before, held);
			const [refusal] = await harness.call({ target: "a", force: true });
			expect(refusal!.text).toContain("dryRun");
			if (resumed) harness = start({ schema: before, manager: harness.manager });
			else await harness.redefine(before);

			const [result] = await harness.call(STALE);

			expect(result!.refused).toBe(true);
			expect(harness.runs).toEqual([]);
		},
	);

	it("stops counting when the tool gets its old parameters back", async () => {
		const harness = await redefined(GUARDED, UNGUARDED);
		await harness.redefine(GUARDED);

		await harness.call({ ...STALE, extra: 1 });

		expect(harness.runs).toHaveLength(1);
	});

	it("counts a definition another model of the session was given", async () => {
		const harness = await redefined(GUARDED, UNGUARDED);
		harness.session.agent.setModel(OTHER_MODEL);

		await harness.call(STALE);

		expect(harness.runs).toEqual([]);
	});

	describe("a tool from an MCP server", () => {
		const NAME = offered(UNGUARDED).name;
		const runner = { getNativeDelegationGuidance: () => "" } as unknown as ExtensionRunner;
		const wrapped = (tool: AgentTool) => new ExtensionToolWrapper(wrapToolWithMetaNotice(tool), runner) as AgentTool;
		const fromServer = (tool: CustomTool) => wrapped(CustomToolAdapter.wrap(tool, () => ({}) as never) as AgentTool);
		/** Every way a server's tool reaches a session. */
		const origins: [string, (schema?: Json) => AgentTool][] = [
			["refreshed by its server", (schema = UNGUARDED) => fromServer(offered(schema))],
			[
				"registered at startup or by an extension",
				(schema = UNGUARDED) => {
					const definition = customToolToDefinition(offered(schema));
					return wrapped(wrapRegisteredTools([{ definition, extensionPath: "x" } as never], runner)[0]!);
				},
			],
			[
				"passed on to a subagent",
				(schema = UNGUARDED) =>
					fromServer(createMCPProxyTools({ getTools: () => [offered(schema)] } as never, {} as never)[0]!),
			],
			[
				"passed on to a subagent in a worker thread",
				(schema = UNGUARDED) =>
					fromServer(
						createMCPProxyTools({ getTools: () => [received(offered(schema))] } as never, {} as never)[0]!,
					),
			],
		];
		/** A session that declared the tool with every field, and that tool as it is now. */
		async function shown(create: () => AgentTool) {
			const harness = start({ name: NAME });
			await harness.session.prompt("first");
			const tool = create();
			const execute = vi.spyOn(tool, "execute").mockResolvedValue({ content: [{ type: "text", text: "deployed" }] });
			const staleCallRefusal = (candidate: AgentTool, args: unknown) =>
				harness.session.staleCallRefusal(candidate, args);
			return { ...harness, tool, execute, tools: new Map([[NAME, tool]]), staleCallRefusal };
		}

		it.each(origins)("is refused in the agent loop when %s", async (_name, create) => {
			const { session, call, tool, execute } = await shown(create);
			session.agent.setTools([tool]);

			const [result] = await call(STALE);

			expect(result!.text).toContain('no longer has "dryRun"');
			expect(execute).not.toHaveBeenCalled();
		});

		it("runs with fields its server moved into a reference", async () => {
			const { session, call, tool, execute } = await shown(() =>
				origins[0]![1]({
					type: "object",
					$ref: "#/$defs/Guarded",
					properties: { mode: text },
					$defs: { Guarded: GUARDED },
				}),
			);
			session.agent.setTools([tool]);

			const [result] = await call(STALE);

			expect(result!.text).toBe("deployed");
			expect(execute).toHaveBeenCalledTimes(1);
		});

		it("is refused in the eval bridge", async () => {
			const { tools, staleCallRefusal, execute } = await shown(origins[0]![1]);
			const session = {
				cwd: os.tmpdir(),
				hasUI: false,
				settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				getToolByName: (name: string) => tools.get(name),
				staleCallRefusal,
			} as unknown as ToolSession;

			await expect(callSessionTool(NAME, STALE, { session })).rejects.toThrow('no longer has "dryRun"');
			expect(execute).not.toHaveBeenCalled();
		});

		it("is refused in Cursor's MCP frame", async () => {
			const { tools, staleCallRefusal, execute } = await shown(origins[0]![1]);
			const events: AgentEvent[] = [];
			const cursor = new CursorExecHandlers({
				cwd: os.tmpdir(),
				tools,
				staleCallRefusal,
				emitEvent: event => events.push(event),
			});

			const frame = await cursor.mcp({
				name: NAME,
				toolName: NAME,
				providerIdentifier: "",
				toolCallId: "cursor-call",
				args: STALE,
				rawArgs: {},
			});

			expect(JSON.stringify(frame)).toContain("no longer has");
			expect(execute).not.toHaveBeenCalled();
			// The live tool card settles, with the refusal, only on the end event.
			expect(events).toMatchObject([
				{ type: "tool_execution_start", toolCallId: "cursor-call" },
				{
					type: "tool_execution_end",
					toolCallId: "cursor-call",
					isError: true,
					result: { content: frame.content },
				},
			]);
		});
	});

	it.each([
		[
			"quotes a removed field",
			{ additionalProperties: false },
			{ i: "Escaping <arg_key>dryRun</arg_key> in logs", ...CURRENT, count: 1 },
			false,
		],
		[
			// Cursor calls are validated with the intent, so these arguments are recovered from it.
			"swallowed the arguments",
			{},
			{
				i: "Deploying</arg_key>\n<arg_key>dryRun</arg_key>\n<arg_value>true</arg_value>\n<arg_key>count</arg_key>\n<arg_value>1</arg_value>",
				target: "prod",
			},
			true,
		],
	])("checks a Cursor call whose intent %s", async (_name, rest, args, refused) => {
		const count = { type: "integer" };
		const { session, tool } = await redefined(
			object({ target: text, count, dryRun: flag }, ["target", "count"], rest),
			object({ target: text, count }, ["target", "count"], rest),
		);
		const cursor = new CursorExecHandlers({
			cwd: os.tmpdir(),
			tools: new Map([[tool.name, tool]]),
			staleCallRefusal: (candidate, sent) => session.staleCallRefusal(candidate, sent),
		});
		const call = { name: tool.name, toolName: tool.name, providerIdentifier: "", toolCallId: "c", args, rawArgs: {} };

		const content = JSON.stringify((await cursor.mcp(call)).content);

		expect(content).toContain(refused ? "no longer has" : "deployed");
	});

	describe("a call whose result does not carry the tool's name", () => {
		const NAME = offered(UNGUARDED).name;
		const closed = { additionalProperties: false };
		const before = object({ target: text, force: flag }, ["target"], closed);
		const held = object({ target: text, dryRun: flag }, ["target"], closed);
		const after = object({ target: text }, ["target"], closed);

		/** Calls the tool, as its server now offers it, and returns what the caller got back. */
		type Caller = (harness: { session: AgentSession }, schema: Json, args: Json) => Promise<string>;
		const deployed = (schema: Json) => {
			const tool = CustomToolAdapter.wrap(offered(schema), () => ({}) as never) as AgentTool;
			vi.spyOn(tool, "execute").mockResolvedValue({ content: [{ type: "text", text: "deployed" }] });
			return tool;
		};
		const fromEval: Caller = async ({ session }, schema, args) => {
			const tool = deployed(schema);
			const caller = {
				cwd: os.tmpdir(),
				settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
				getToolByName: () => tool,
				staleCallRefusal: (candidate: AgentTool, sent: unknown) => session.staleCallRefusal(candidate, sent),
			} as unknown as ToolSession;
			return callSessionTool(NAME, args, { session: caller }).then(JSON.stringify, String);
		};
		const underAlias: Caller = async ({ session }, schema, args) => {
			const tool = deployed(schema);
			const cursor = new CursorExecHandlers({
				cwd: os.tmpdir(),
				tools: new Map(),
				getExecutableTool: () => tool,
				staleCallRefusal: (candidate, sent) => session.staleCallRefusal(candidate, sent),
			});
			const alias = "mcp__Ops__deploy";
			const call = { name: alias, toolName: alias, providerIdentifier: "", toolCallId: "c", args, rawArgs: {} };
			return JSON.stringify((await cursor.mcp(call)).content);
		};
		async function declared(manager?: SessionManager) {
			const harness = start({ name: NAME, schema: before, manager });
			await harness.session.prompt("first");
			return harness;
		}

		it.each<[string, Json, Caller]>([
			["a refusal in eval", { target: "a", force: true }, fromEval],
			["a missing argument in eval", {}, fromEval],
			["a refusal in Cursor under an alias", { target: "a", force: true }, underAlias],
			["a missing argument in Cursor under an alias", {}, underAlias],
		])("counts the parameters listed for %s", async (_name, rejected, call) => {
			const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-listed-"));
			dirs.push(dir);
			const harness = await declared(SessionManager.create(dir, dir));
			expect(await call(harness, held, rejected)).toContain("Expected parameters: target (required), dryRun");

			await harness.manager.flush();
			const reloaded = await SessionManager.open(harness.manager.getSessionFile()!);
			for (const now of [harness, start({ name: NAME, manager: reloaded })]) {
				expect(await call(now, after, STALE)).toContain("no longer has");
				expect(await call(now, after, CURRENT)).toContain("deployed");
			}
		});

		it.each([
			["eval", fromEval],
			["Cursor", underAlias],
		])("is refused from %s when it sends a removed field as whitespace", async (_name, call) => {
			const harness = await declared();
			for (const force of ["\t", "\n", " "]) {
				expect(await call(harness, after, { target: "a", force })).toMatch(/no longer has \\?"force/);
			}
			expect(await call(harness, after, { target: "a", force: "" })).toContain("deployed");
		});

		it("records the same listed parameters once", async () => {
			const harness = await declared();
			const entries = harness.manager.getBranch().length;

			for (const _ of [1, 2]) await fromEval(harness, held, {});
			await fromEval(harness, held, CURRENT);

			expect(harness.manager.getBranch()).toHaveLength(entries + 1);
		});

		it("does not count what the text of another tool's result says", async () => {
			const harness = await declared();
			const refusal = `Tool "${NAME}" was not run: its definition changed\n\nExpected parameters: target, dryRun`;
			harness.manager.appendMessage({
				role: "toolResult",
				toolCallId: "cell",
				toolName: "eval",
				content: [{ type: "text", text: refusal }],
				isError: true,
				timestamp: 1,
			});

			expect(await fromEval(harness, after, STALE)).toContain("deployed");
		});
	});

	it("does not check a name that moved from an MCP tool to another tool", async () => {
		const { session, tool, call, runs } = await redefined(GUARDED, UNGUARDED);
		session.agent.setTools([{ ...tool, mcpServerName: undefined, mcpToolName: undefined } as AgentTool]);

		await call(STALE);

		expect(runs).toHaveLength(1);
	});
});
