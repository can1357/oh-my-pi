import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { createAgentSession, discoverAuthStorage, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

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
