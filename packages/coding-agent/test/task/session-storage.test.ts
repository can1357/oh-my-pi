import { expect, it, vi } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { setSubagentWorkerPoolForTests, SubagentWorkerPool } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { mockDiscovery, quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const workspace = useMockWorkspace("omp-task-storage-", "test/task-storage", { jobs: true });

it("stores SDK task transcripts in the parent backend and revives them without a local transcript", async () => {
	const cwd = workspace.join("home", "work");
	const storage = new MemorySessionStorage();
	const sessionManager = SessionManager.create(cwd, workspace.join("sessions"), storage);
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const reply = "durable child reply";
	const model = createMockModel({ handler: () => ({ content: [reply] }) });
	const modelRegistry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
	mockDiscovery([{ name: "task", description: "Test task", systemPrompt: "Reply directly.", source: "bundled" }]);
	const settings = quietWorkerSettings({
		"task.batch": true,
		"task.isolation.enabled": false,
		"todo.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
	const { session } = await createAgentSession({
		cwd,
		authStorage,
		modelRegistry,
		model,
		sessionManager,
		settings,
		toolNames: ["task"],
		enableMCP: false,
		enableLsp: false,
		disableExtensionDiscovery: true,
	});
	const pool = new SubagentWorkerPool({ maxWorkers: () => 1, hostsOnMain: false });
	setSubagentWorkerPoolForTests(pool);
	try {
		const tool = session.getToolByName("task");
		if (!tool) throw new Error("Missing task tool");
		const result = await tool.execute("custom-storage-task", {
			context: "Verify transcript persistence.",
			tasks: [{ agent: "task", name: "DurableChild", task: "Write a reply." }],
		});
		await session.asyncJobManager?.waitForAll();
		const ref = AgentRegistry.global().get("DurableChild");
		if (!ref?.sessionFile) throw new Error(`Missing child transcript: ${JSON.stringify(result.content)}`);
		const lifecycle = AgentLifecycleManager.global();
		await lifecycle.park(ref.id);
		expect(await Bun.file(ref.sessionFile).exists()).toBe(false);
		expect(await storage.readText(ref.sessionFile)).toContain(reply);
		const savedReply = expect.objectContaining({
			role: "assistant",
			content: expect.arrayContaining([expect.objectContaining({ type: "text", text: reply })]),
		});

		const warm = localSession(await lifecycle.ensureLive(ref.id));
		expect(warm.messages).toContainEqual(savedReply);
		await lifecycle.park(ref.id);

		const factory = createPersistedSubagentReviverFactory({
			session,
			authStorage,
			modelRegistry,
			settings,
			enableLsp: false,
		});
		const revive = await factory(ref);
		if (typeof revive !== "function") throw new Error("Child transcript could not be cold revived");
		const revived = localSession(await revive(ref));
		try {
			expect(revived.messages).toContainEqual(savedReply);
		} finally {
			await revived.dispose();
		}
	} finally {
		setSubagentWorkerPoolForTests(undefined);
		pool.dispose();
		await session.dispose();
		authStorage.close();
	}
});
