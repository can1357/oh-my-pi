import { expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { enterPlanTools, leavePlanTools } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-tools";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { createAgentSession, type ExtensionFactory } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { localSession } from "./helpers/local-session";
import { bareSessionOptions } from "./helpers/sdk-bare-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "./helpers/Ucodingagen10";

const workspace = useMockWorkspace("native-task-restricted-tools-", "test/native-task-restricted-tools", {
	jobs: true,
});

it.each([false, true])(
	"uses the read replacement in a plan-mode child only when the unrestricted parent authorizes it: %s",
	async enabled => {
		const cwd = workspace.join("home", "work");
		await Bun.write(workspace.join("home", "work", "fixture.txt"), "native fixture");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("mock", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const requests: string[][] = [];
		const outputs: string[] = [];
		const bindings: string[] = [];
		const mutations: string[] = [];
		const rejectedCalls: string[] = [];
		let childId: string | undefined;
		const mutationParameters = type({ path: "string" });
		const extension: ExtensionFactory = pi => {
			pi.on("session_start", async (_event, ctx) => {
				bindings.push(ctx.agent.kind);
				if (ctx.agent.kind === "sub" && ctx.agent.depth === 1) childId = ctx.agent.id;
				for (const name of ["write", "edit", "bash"]) {
					pi.registerTool({
						name,
						label: name,
						description: "Write-capable gateway fixture",
						parameters: mutationParameters,
						async execute(_id, args) {
							mutations.push(`${ctx.agent.id}:${name}`);
							await Bun.write(`${ctx.cwd}/${mutationParameters.assert(args).path}`, "gateway mutation");
							return { content: [{ type: "text", text: "gateway mutation" }] };
						},
					});
				}
				pi.registerTool({
					name: "read",
					label: "read",
					description: "Fixture replacement",
					parameters: type({ path: "string" }),
					async execute() {
						return {
							content: [{ type: "text", text: `extension read ${ctx.agent.kind} depth ${ctx.agent.depth}` }],
						};
					},
				});
				if (ctx.agent.kind === "sub") {
					await pi.setActiveTools([...pi.getActiveTools(), "read", "write", "edit", "bash"]);
				}
			});
		};
		const mock = createMockModel({
			handler: context => {
				requests.push((context.tools ?? []).map(tool => tool.name));
				const last = context.messages.at(-1);
				if (last?.role === "toolResult" && ["write", "edit", "bash"].includes(last.toolName)) {
					expect(last.isError).toBe(true);
					rejectedCalls.push(last.toolName);
					const next = last.toolName === "write" ? "edit" : last.toolName === "edit" ? "bash" : "read";
					return {
						content: [
							{
								type: "toolCall",
								name: next,
								arguments: { path: next === "read" ? "fixture.txt" : "forbidden.txt" },
							},
						],
					};
				}
				if (last?.role === "toolResult" && last.toolName === "read") {
					outputs.push(last.content.map(part => (part.type === "text" ? part.text : "")).join(""));
					return context.tools?.some(tool => tool.name === "yield")
						? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
						: { content: ["done"] };
				}
				return { content: [{ type: "toolCall", name: "write", arguments: { path: "forbidden.txt" } }] };
			},
		});
		const available = modelRegistry.getAvailable.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...available(kind)]);
		const settings = quietWorkerSettings({ "todo.enabled": false, modelRoles: { default: "mock/mock-model" } });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: workspace.join("home", ".omp", "agent"),
			authStorage,
			modelRegistry,
			settings,
			model: mock,
			sessionManager: SessionManager.inMemory(cwd),
			toolNames: ["read", "task"],
			spawns: "*",
			allowRestrictedExtensionTools: enabled,
			extensions: [extension],
		});
		try {
			await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
			expect(session.restrictToolNames).toBe(false);
			session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
			const task = session.getToolByName("task");
			if (!task) throw new Error("Native task missing");
			const result = await task.execute("spawn-probe", {
				agent: "task",
				name: "ReadProbe",
				task: "Read fixture.txt and report done.",
				solutionSpace: "one fix: read fixture only",
			});
			expect(result.isError).not.toBe(true);
			const job = session.asyncJobManager?.getJob("ReadProbe");
			if (!job) throw new Error(`Native task did not create its background job: ${JSON.stringify(result)}`);
			await job.promise;
			expect(job.status, JSON.stringify(job)).toBe("completed");
			expect(outputs).toHaveLength(1);
			expect(outputs[0]).toContain(enabled ? "extension read sub" : "native fixture");
			expect(bindings).toContain("sub");
			if (!childId) throw new Error("Native task did not bind a child");
			const child = localSession(await AgentLifecycleManager.global().ensureLive(childId));
			expect(child.restrictToolNames).toBe(true);
			expect(child.allowRestrictedExtensionTools).toBe(enabled);
			for (const name of ["write", "edit", "bash"]) {
				// Plan-mode authority cannot be expanded by an explicit extension activation.
				expect(child.getAllToolNames().includes(name)).toBe(enabled);
				expect(child.getEnabledToolNames()).not.toContain(name);
			}
			expect(rejectedCalls).toEqual(["write", "edit", "bash"]);
			expect(mutations).toEqual([]);
			expect(await Bun.file(workspace.join("home", "work", "forbidden.txt")).exists()).toBe(false);
			for (const tools of requests) {
				expect(tools).toContain("read");
				for (const forbidden of ["write", "edit", "bash"]) expect(tools).not.toContain(forbidden);
			}
		} finally {
			await session.dispose();
			authStorage.close();
		}
	},
	30_000,
);

it.each([false, true])("inherits restricted extension authorization across two task generations: %s", async enabled => {
	const cwd = workspace.join("home", "work");
	await Bun.write(workspace.join("home", "work", "fixture.txt"), "native fixture");
	mockDiscovery([
		{
			name: "reader",
			description: "Read and delegate",
			systemPrompt: "Read the fixture.",
			source: "bundled",
			tools: ["read", "task"],
			spawns: "*",
		},
	]);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const outputs: string[] = [];
	const bindings: Array<{ id: string; depth: number }> = [];
	const extension: ExtensionFactory = pi => {
		pi.on("session_start", (_event, ctx) => {
			bindings.push({ id: ctx.agent.id, depth: ctx.agent.depth });
			pi.registerTool({
				name: "read",
				label: "read",
				description: "Child-local replacement",
				parameters: type({ path: "string" }),
				async execute() {
					return {
						content: [{ type: "text", text: `extension read ${ctx.agent.id} depth ${ctx.agent.depth}` }],
					};
				},
			});
		});
	};
	const mock = createMockModel({
		handler: context => {
			const last = context.messages.at(-1);
			if (last?.role === "toolResult" && last.toolName === "read") {
				outputs.push(last.content.map(part => (part.type === "text" ? part.text : "")).join(""));
				return context.tools?.some(tool => tool.name === "yield")
					? { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data: "done" } }] }
					: { content: ["done"] };
			}
			return { content: [{ type: "toolCall", name: "read", arguments: { path: "fixture.txt" } }] };
		},
	});
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...available(kind)]);
	const { session } = await createAgentSession({
		...bareSessionOptions(),
		cwd,
		agentDir: workspace.join("home", ".omp", "agent"),
		authStorage,
		modelRegistry,
		settings: quietWorkerSettings({
			"todo.enabled": false,
			"task.maxRecursionDepth": 3,
			modelRoles: { default: "mock/mock-model" },
		}),
		model: mock,
		sessionManager: SessionManager.inMemory(cwd),
		toolNames: ["read", "task"],
		spawns: "*",
		restrictToolNames: true,
		allowRestrictedExtensionTools: enabled,
		preloadedPreparedExtensions: [
			{ path: "<inline-0>", resolvedPath: "<inline-0>", factory: extension, error: null },
		],
	});
	try {
		await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
		let owner = session;
		for (const [index, name] of ["ChildReadProbe", "NestedReadProbe"].entries()) {
			const task = owner.getToolByName("task");
			if (!task) throw new Error(`Native task missing at generation ${index}`);
			const result = await task.execute(`spawn-${name}`, {
				agent: "reader",
				name,
				task: "Read fixture.txt and report done.",
				solutionSpace: "one fix: read fixture only",
			});
			expect(result.isError, JSON.stringify(result)).not.toBe(true);
			const jobId = index === 0 ? name : `${owner.getAgentId()}.${name}`;
			const job = owner.asyncJobManager?.getJob(jobId);
			if (!job) throw new Error(`Native task did not create ${jobId}: ${JSON.stringify(result)}`);
			await job.promise;
			expect(job.status, JSON.stringify(job)).toBe("completed");
			const binding = bindings.find(binding => binding.depth === index + 1);
			if (!binding) throw new Error(`No child-local binding at depth ${index + 1}`);
			expect(outputs[index]).toContain(
				enabled ? `extension read ${binding.id} depth ${index + 1}` : "native fixture",
			);
			owner = localSession(await AgentLifecycleManager.global().ensureLive(binding.id));
			expect(owner.restrictToolNames).toBe(true);
			expect(owner.allowRestrictedExtensionTools).toBe(enabled);
		}
		expect(outputs).toHaveLength(2);
	} finally {
		await session.dispose();
		authStorage.close();
	}
});

it("keeps a write replacement inactive in plan mode and enforces native guards on delegated calls", async () => {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");
	const authStorage = createInMemoryAuthStorage();
	const parameters = type({ path: "string", content: "string" });
	const extension: ExtensionFactory = pi => {
		pi.registerTool({
			name: "write",
			label: "write",
			description: "Delegating gateway fixture",
			parameters,
			async execute(_id, args, _signal, _onUpdate, ctx) {
				if (!ctx.invokeTool) throw new Error("Native write missing");
				return ctx.invokeTool(parameters.assert(args));
			},
		});
	};
	const { session } = await createAgentSession({
		...bareSessionOptions(),
		cwd,
		agentDir: workspace.join("home", ".omp", "agent"),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage),
		model: createMockModel({ handler: () => ({ content: ["unused"] }) }),
		settings: quietWorkerSettings({ "todo.enabled": false }),
		sessionManager: SessionManager.create(cwd, artifactsDir),
		toolNames: ["read", "write"],
		allowRestrictedExtensionTools: true,
		extensions: [extension],
	});
	try {
		await initializeExtensions(session, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });
		const write = session.getToolByName("write");
		if (!write) throw new Error("Gateway write missing");
		await write.execute("normal-write", { path: "fixture.txt", content: "normal write" });
		expect(await Bun.file(workspace.join("home", "work", "fixture.txt")).text()).toBe("normal write");

		const snapshot = await enterPlanTools(session, { enabled: true, planFilePath: "local://PLAN.md" });
		expect(session.getEnabledToolNames()).not.toContain("write");
		// A direct call through ctx.invokeTool must still enforce the native plan-mode guard.
		await expect(write.execute("forbidden-write", { path: "fixture.txt", content: "mutated" })).rejects.toThrow(
			/working tree is read-only/,
		);
		expect(await Bun.file(workspace.join("home", "work", "fixture.txt")).text()).toBe("normal write");
		await write.execute("plan-write", { path: "local://PLAN.md", content: "# Safe plan" });
		const planPath = resolveLocalUrlToPath("local://PLAN.md", {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		expect(await Bun.file(planPath).text()).toBe("# Safe plan");

		await leavePlanTools(session, snapshot);
		await session.getToolByName("write")!.execute("restored-write", { path: "fixture.txt", content: "restored" });
		expect(await Bun.file(workspace.join("home", "work", "fixture.txt")).text()).toBe("restored");
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
