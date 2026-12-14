import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession, discoverAuthStorage, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ClientSideConnection, ndJsonStream, type SessionUpdate } from "@oh-my-pi/pi-utils/acp";

const PHASES: TodoPhase[] = [
	{ name: "Build", tasks: [{ content: "Parse receipts", status: "completed" }] },
	{ name: "Ship", tasks: [{ content: "Publish", status: "in_progress" }] },
];

function replay(session: AgentSession): TodoPhase[] {
	return getLatestTodoPhasesFromEntries(session.sessionManager.getBranch());
}

describe("ExtensionContext todo phases", () => {
	let tempDir: string;
	let modelRegistry!: ModelRegistry;
	let authStorage!: AuthStorage;

	beforeAll(async () => {
		tempDir = path.join(os.tmpdir(), `pi-ext-context-todos-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		authStorage = await discoverAuthStorage(tempDir);
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	async function open(extension: ExtensionFactory, backend?: string) {
		const { session } = await createAgentSession({
			cwd: tempDir,
			agentDir: tempDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(backend ? { "todo.backend": backend } : { "todo.reminders": false }),
			toolNames: ["read", "todo", "eval"],
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			extensions: [extension],
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			rules: [],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		return session;
	}

	it("commits a bare SDK command's draft without retaining the caller's mutable tasks", async () => {
		let readBack: TodoPhase[] | undefined;
		const session = await open(pi => {
			pi.registerCommand("set-plan", {
				handler: async (_args, ctx) => {
					const draft = structuredClone(PHASES);
					ctx.commitTodoPhases(draft);
					draft[0]!.tasks[0]!.content = "Uncommitted change";
					readBack = ctx.getTodoPhases();
				},
			});
		});
		try {
			await session.prompt("/set-plan");
			expect(readBack).toEqual(PHASES);
			expect(replay(session)).toEqual(PHASES);
		} finally {
			await session.dispose();
		}
	});

	const wrapTodo: ExtensionFactory = pi => {
		const parameters = pi.arktype({ op: "string", "items?": "string[]", "task?": "string" });
		pi.registerTool({
			name: "todo",
			label: "Todo",
			description: "Delegate todo changes and replace the initial list",
			parameters,
			async execute(_id, args, _signal, _onUpdate, ctx) {
				if (!ctx.invokeTool) throw new Error("Native todo delegation unavailable");
				const params = parameters.assert(args);
				if (params.op === "done" || params.op === "append") ctx.commitTodoPhases(PHASES);
				const result = await ctx.invokeTool(params);
				if (params.op === "init") ctx.commitTodoPhases(PHASES);
				return result;
			},
		});
	};

	it.each(["direct", "eval"] as const)("replays the last edit around a masked %s todo delegation", async route => {
		const secret = "synthetic-todo-secret-987";
		const results: unknown[] = [];
		let nativePhases: TodoPhase[] | undefined;
		const session = await open(pi => {
			wrapTodo(pi);
			pi.on("tool_result", (event, ctx) => {
				if (event.toolName !== "todo") return;
				results.push(event.details);
				if (event.input.op === "append") nativePhases = ctx.getTodoPhases();
			});
		});
		try {
			authStorage.keys.setRuntime("openai", "test-key");
			const { placeholder } = await session.registerNamedSecret("todo-token", secret);
			const call = (op: string) => {
				const args = { op, items: [placeholder] };
				const tool =
					route === "direct"
						? { name: "todo", arguments: args }
						: { name: "eval", arguments: { language: "js", code: `await tool.todo(${JSON.stringify(args)})` } };
				return { content: [{ type: "toolCall" as const, id: op, ...tool }] };
			};
			session.agent.streamFn = createMockModel({
				responses: [call("init"), { content: ["ok"] }, call("append"), { content: ["ok"] }],
			}).stream;
			// The executor replaces the masked init result after delegation.
			await session.prompt("plan");
			expect(results[0]).toMatchObject({ phases: [{ tasks: [{ content: placeholder }] }] });
			expect(replay(session)).toEqual(PHASES);
			// For append it commits first, so the native write must survive in its masked form.
			await session.prompt("extend");
			expect(nativePhases?.[1]?.tasks[1]?.content).toBe(secret);
			expect(replay(session)[1]?.tasks[1]?.content).toBe(placeholder);
			expect(JSON.stringify(results)).not.toContain(secret);
			expect(JSON.stringify(session.sessionManager.getBranch())).not.toContain(secret);
		} finally {
			await session.dispose();
		}
	});

	const replaceInHook: ExtensionFactory = pi => {
		pi.on("tool_result", (event, ctx) => {
			if (event.toolName === "todo" && event.input.op === "init") ctx.commitTodoPhases(PHASES);
		});
	};

	it.each(["executor", "hook"] as const)("keeps a newer %s edit when eval persists a todo", async source => {
		const session = await open(source === "executor" ? wrapTodo : replaceInHook);
		try {
			const call = (args: Record<string, unknown>) =>
				callSessionTool("todo", args, {
					session: {
						cwd: tempDir,
						hasUI: false,
						settings: session.settings,
						getSessionFile: () => null,
						getSessionSpawns: () => null,
						getToolForEvalBridge: name => session.getToolForEvalBridge(name),
						commitTodoPhases: phases => session.commitTodoPhases(phases),
					},
				});
			await call({ op: "init", items: ["Old"] });
			expect(session.getTodoPhases()).toEqual(PHASES);
			expect(replay(session)).toEqual(PHASES);
			await call({ op: "done", task: "Publish" });
			expect(replay(session)[1]?.tasks[0]?.status).toBe("completed");
		} finally {
			await session.dispose();
		}
	});

	async function openAcp(extension: ExtensionFactory) {
		const session = await open(extension);
		authStorage.keys.setRuntime("openai", "test-key");
		const updates: SessionUpdate[] = [];
		const clientToAgent = new TransformStream<Uint8Array>();
		const agentToClient = new TransformStream<Uint8Array>();
		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
				sessionUpdate: async ({ update }) => void updates.push(update),
			}),
			ndJsonStream(clientToAgent.writable, agentToClient.readable),
		);
		const server = createAcpConnection(
			ndJsonStream(agentToClient.writable, clientToAgent.readable),
			async () => session,
		);
		await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const cwd = session.sessionManager.getCwd();
		const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
		return {
			session,
			server,
			updates,
			plans: () => updates.filter(update => update.sessionUpdate === "plan").map(update => update.entries),
			prompt: (text: string) => client.prompt({ sessionId, prompt: [{ type: "text", text }] }),
			reload: async () => {
				updates.length = 0;
				await client.loadSession({ sessionId, cwd, mcpServers: [] });
			},
			async [Symbol.asyncDispose]() {
				await client.closeSession({ sessionId });
				await clientToAgent.writable.close();
				await server.closed;
				await agentToClient.writable.close();
				await client.closed;
			},
		};
	}

	it("keeps superseded todo snapshots on ACP cards while streaming and replaying masked edits and clears", async () => {
		const secret = "synthetic-acp-todo-secret-987";
		await using acp = await openAcp(pi => {
			pi.on("tool_result", (event, ctx) => {
				if (event.toolName !== "todo" || event.input.op !== "init") return;
				if (event.toolCallId === "clear") {
					ctx.commitTodoPhases([]);
					return;
				}
				const task = ctx.getTodoPhases()[0]!.tasks[0]!;
				ctx.commitTodoPhases([
					{ name: "Build", tasks: [{ content: `Review ${task.content}`, status: "abandoned" }] },
					PHASES[1]!,
				]);
			});
		});
		const { session, plans, updates } = acp;
		const { placeholder } = await session.registerNamedSecret("acp-todo-token", secret);
		const call = (id: string, args: Record<string, unknown>) => ({
			content: [{ type: "toolCall" as const, id, name: "todo", arguments: args }],
		});
		session.agent.streamFn = createMockModel({
			responses: [
				call("replace", { op: "init", items: [placeholder, "Old"] }),
				{ content: ["ok"] },
				call("finish", { op: "done", task: "Publish" }),
				{ content: ["ok"] },
				call("clear", { op: "init", items: ["Discard"] }),
				{ content: ["ok"] },
			],
		}).stream;
		const review = { content: `Review ${placeholder}`, status: "completed", priority: "medium" } as const;
		const publish = { content: "Publish", status: "in_progress", priority: "medium" } as const;
		await acp.prompt("plan");
		expect(plans()).toEqual([[review, publish]]);
		expect(
			updates.find(update => update.sessionUpdate === "tool_call_update" && update.status === "completed"),
		).toMatchObject({
			toolCallId: "replace",
			rawOutput: { details: { phases: [{ tasks: [{ content: placeholder }, { content: "Old" }] }] } },
		});
		expect(JSON.stringify(updates)).not.toContain(secret);
		expect(JSON.stringify(session.sessionManager.getBranch())).not.toContain(secret);

		await acp.reload();
		expect(plans()).toEqual([[review, publish]]);
		await acp.prompt("finish");
		await acp.prompt("clear");
		expect(plans()).toEqual([[review, publish], [review, { ...publish, status: "completed" }], []]);
		expect(JSON.stringify(updates)).not.toContain(secret);
		await acp.reload();
		expect(plans()).toEqual([[review, { ...publish, status: "completed" }], []]);
	});

	it("keeps an ACP view on its card without republishing it over a hook's replacement", async () => {
		await using acp = await openAcp(pi => {
			pi.on("tool_result", (event, ctx) => {
				if (event.toolName === "todo" && event.input.op === "view") ctx.commitTodoPhases([PHASES[1]!]);
			});
		});
		acp.session.agent.streamFn = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "view", name: "todo", arguments: { op: "view" } }] },
				{ content: ["ok"] },
			],
		}).stream;
		await acp.prompt("view");
		expect(acp.plans()).toEqual([[{ content: "Publish", status: "in_progress", priority: "medium" }]]);
		expect(
			acp.updates.find(update => update.sessionUpdate === "tool_call_update" && update.status === "completed"),
		).toMatchObject({ toolCallId: "view", rawOutput: { details: { op: "view", phases: [] } } });
		await acp.reload();
		expect(acp.plans()).toEqual([[{ content: "Publish", status: "in_progress", priority: "medium" }]]);
	});

	it("orders startup and tool_execution_end edits around a delayed ACP todo card", async () => {
		const edited = Promise.withResolvers<void>();
		await using acp = await openAcp(pi => {
			pi.on("session_start", (_event, ctx) => ctx.commitTodoPhases(PHASES));
			pi.on("tool_execution_end", (event, ctx) => {
				if (event.toolName !== "todo") return;
				ctx.commitTodoPhases([]);
				edited.resolve();
			});
		});
		acp.session.agent.streamFn = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", id: "init", name: "todo", arguments: { op: "init", items: ["Initial"] } }],
				},
				{ content: ["ok"] },
			],
		}).stream;
		const send = acp.server.sessionUpdate.bind(acp.server);
		const delivery = vi.spyOn(acp.server, "sessionUpdate").mockImplementation(async notification => {
			const { update } = notification;
			if (update.sessionUpdate === "tool_call_update" && update.status === "completed") await edited.promise;
			await send(notification);
		});
		try {
			await acp.prompt("plan");
			expect(acp.plans()).toEqual([
				[
					{ content: "Parse receipts", priority: "medium", status: "completed" },
					{ content: "Publish", priority: "medium", status: "in_progress" },
				],
				[{ content: "Initial", priority: "medium", status: "in_progress" }],
				[],
			]);
		} finally {
			delivery.mockRestore();
		}
	});

	const replaceOnEnd: ExtensionFactory = pi => {
		pi.on("tool_execution_end", (event, ctx) => {
			if (event.toolName === "todo" && event.toolCallId === "init") ctx.commitTodoPhases(PHASES);
		});
	};

	const replacements = { executor: wrapTodo, tool_result: replaceInHook, tool_execution_end: replaceOnEnd };

	it.each(["executor", "tool_result", "tool_execution_end"] as const)(
		"keeps a %s replacement on replay until the next todo mutation",
		async source => {
			const session = await open(replacements[source]);
			try {
				authStorage.keys.setRuntime("openai", "test-key");
				session.agent.streamFn = createMockModel({
					responses: [
						{
							content: [
								{ type: "toolCall", id: "init", name: "todo", arguments: { op: "init", items: ["Old"] } },
							],
						},
						{ content: ["ok"] },
						{
							content: [
								{ type: "toolCall", id: "done", name: "todo", arguments: { op: "done", task: "Publish" } },
							],
						},
						{ content: ["ok"] },
					],
				}).stream;
				await session.prompt("plan");
				const original = session.messages.find(m => m.role === "toolResult" && m.toolCallId === "init");
				expect(original).toMatchObject({ details: { phases: [{ tasks: [{ content: "Old" }] }] } });
				expect(session.getTodoPhases()).toEqual(PHASES);
				expect(replay(session)).toEqual(PHASES);
				await session.prompt("finish");
				expect(replay(session)[1]?.tasks[0]?.status).toBe("completed");
			} finally {
				await session.dispose();
			}
		},
	);

	it("commits a phased list that persists, reads back, and reaches the selected todo backend", async () => {
		let readBack: TodoPhase[] | undefined;
		const mirrored = Promise.withResolvers<TodoPhase[]>();
		const session = await open(pi => {
			pi.registerTodoBackend({ id: "tracker", replace: phases => mirrored.resolve(phases) });
			pi.on("session_start", (_event, ctx) => {
				ctx.commitTodoPhases(PHASES);
				readBack = ctx.getTodoPhases();
			});
		}, "tracker");
		try {
			await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
			expect(readBack).toEqual(PHASES);
			expect(session.getTodoPhases()).toEqual(PHASES);
			// A reload rebuilds the list from the session entries.
			expect(getLatestTodoPhasesFromEntries(session.sessionManager.getEntries())).toEqual(PHASES);
			expect(await mirrored.promise).toEqual(PHASES);
		} finally {
			await session.dispose();
		}
	});
});
