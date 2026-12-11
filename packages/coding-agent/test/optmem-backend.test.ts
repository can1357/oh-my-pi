import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings, resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend";
import { loadOptmemConfig } from "@oh-my-pi/pi-coding-agent/optmem/config";
import { getOptmemSessionState } from "@oh-my-pi/pi-coding-agent/optmem/state";
import { pending } from "@oh-my-pi/pi-coding-agent/optmem/store";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveBuiltinToolPlan, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { MemoryCompressTool } from "@oh-my-pi/pi-coding-agent/tools/memory-compress";
import { MemoryForgetTool } from "@oh-my-pi/pi-coding-agent/tools/memory-forget";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryReflectTool } from "@oh-my-pi/pi-coding-agent/tools/memory-reflect";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { MemoryWakeTool } from "@oh-my-pi/pi-coding-agent/tools/memory-wake";
import { MemoryZoomTool } from "@oh-my-pi/pi-coding-agent/tools/memory-zoom";
import { optmemBackend } from "@oh-my-pi/pi-coding-agent/optmem/backend";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "./helpers/agent-session-9";

let temp: TempDir;
let agentDir: string;
let cwd: string;
let storeDir: string;
let settings: Settings;

beforeEach(() => {
	resetSettingsForTest();
	temp = TempDir.createSync("optmem-backend-");
	agentDir = temp.join("agent");
	cwd = temp.join("project");
	storeDir = temp.join("memory");
	settings = Settings.isolated({
		"memory.backend": "optmem",
		"optmem.dir": storeDir,
		"optmem.wakeLines": 8,
	});
});

afterEach(() => {
	resetSettingsForTest();
	temp.removeSync();
});

function sessionManager(): SessionManager {
	return SessionManager.create(cwd, temp.join("sessions"));
}

function fakeSession(sm: SessionManager, configured = settings, agentKind: "main" | "sub" = "main"): AgentSession {
	return { settings: configured, sessionManager: sm, agentKind } as unknown as AgentSession;
}

function toolSession(configured = settings, taskDepth = 0, agentKind: "main" | "sub" = "main"): ToolSession {
	return {
		cwd,
		hasUI: false,
		settings: configured,
		taskDepth,
		agentKind,
		getSessionFile: () => null,
		getSessionId: () => "optmem-test",
	} as unknown as ToolSession;
}

function textOf(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
	return result.content[0]?.text ?? "";
}

describe("OptMem configuration", () => {
	it("resolves the backend from memory.backend", async () => {
		expect((await resolveMemoryBackend(settings)).id).toBe("optmem");
	});

	it("defaults to the agent memories directory and expands a configured path", () => {
		expect(loadOptmemConfig(Settings.isolated({ "memory.backend": "optmem" }), agentDir).dir).toBe(
			path.join(agentDir, "memories", "optmem"),
		);
		expect(
			loadOptmemConfig(Settings.isolated({ "memory.backend": "optmem", "optmem.dir": "~/optmem-test" }), agentDir)
				.dir,
		).toBe(path.join(os.homedir(), "optmem-test"));
	});

	it("clamps the sizes and reads autoWake", () => {
		const config = loadOptmemConfig(
			Settings.isolated({
				"memory.backend": "optmem",
				"optmem.entryBytes": 99_999,
				"optmem.wakeLines": 0,
				"optmem.autoWake": false,
			}),
			agentDir,
		);
		expect(config.entryBytes).toBe(280);
		expect(config.wakeLines).toBe(1);
		expect(config.autoWake).toBe(false);
	});
});

describe("OptMem first-turn wake", () => {
	it("injects once, keeps the block in later prompts, and reuses it on resume", async () => {
		const sm = sessionManager();
		const session = fakeSession(sm);
		const startOptions = {
			session,
			settings,
			modelRegistry: {} as never,
			agentDir,
			taskDepth: 0,
		};
		await optmemBackend.start(startOptions);
		const first = await optmemBackend.beforeAgentStartPrompt?.(session, "first prompt");
		expect(first?.context).toContain("No memories yet");
		expect(first?.commit()).toBe(true);
		expect(getOptmemSessionState(session)?.hasWoken).toBe(true);

		const instructions = await optmemBackend.buildDeveloperInstructions(agentDir, cwd, settings, session, 0);
		expect(instructions).toContain("OptMem");
		expect(instructions).toContain("No memories yet");
		expect(await optmemBackend.beforeAgentStartPrompt?.(session, "second prompt")).toBeUndefined();

		const saved = await optmemBackend.save?.({ agentDir, cwd, session }, { content: "a durable decision" });
		expect(saved?.stored).toBe(1);

		// A turn followed the recall, so a resumed session resends the recorded block.
		sm.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() });
		sm.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test",
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: Date.now(),
		});
		await sm.flush();
		await optmemBackend.start(startOptions);
		const resumed = await optmemBackend.beforeAgentStartPrompt?.(session, "resumed prompt");
		expect(resumed?.context).toBe(first?.context);
		expect(resumed?.commit()).toBe(true);
	});

	it("reports status, searches, renders stats, lists the queue, and clears", async () => {
		const sm = sessionManager();
		const session = fakeSession(sm);
		const context = { agentDir, cwd, session };
		await optmemBackend.save?.(context, { content: "a durable decision" });
		const status = await optmemBackend.status?.(context);
		expect(status).toMatchObject({
			backend: "optmem",
			active: true,
			writable: true,
			searchable: true,
			database: storeDir,
		});
		const found = await optmemBackend.search?.(context, "durable");
		expect(found?.count).toBe(1);
		expect(found?.items[0]?.content).toBe("a durable decision");
		expect(await optmemBackend.stats?.(agentDir, cwd, session)).toContain("Memories: 1");
		expect(await optmemBackend.queuePreview?.(context)).toContain("No pending compressions");
		await optmemBackend.clear?.(agentDir, cwd, session);
		expect((await optmemBackend.status?.(context))?.message).toContain("0 memories");
	});

	it("is inert for subagents", async () => {
		const sm = sessionManager();
		const session = fakeSession(sm);
		await optmemBackend.start({
			session,
			settings,
			modelRegistry: {} as never,
			agentDir,
			taskDepth: 1,
		});
		expect(await optmemBackend.beforeAgentStartPrompt?.(session, "child prompt")).toBeUndefined();
		expect(await optmemBackend.buildDeveloperInstructions(agentDir, cwd, settings, session, 1)).toBeUndefined();
	});
});

describe("OptMem tools", () => {
	it("plans retain, recall, and the OptMem admin tools, without reflect or memory_edit", async () => {
		const plan = await resolveBuiltinToolPlan(toolSession());
		expect(plan.names).toEqual(
			expect.arrayContaining(["retain", "recall", "memory_wake", "memory_zoom", "memory_compress", "memory_forget"]),
		);
		expect(plan.names).not.toContain("reflect");
		expect(plan.names).not.toContain("memory_edit");
	});

	it("retains, recalls, wakes, compresses, zooms, and forgets", async () => {
		const session = toolSession();
		const retain = MemoryRetainTool.createIf(session);
		const recall = MemoryRecallTool.createIf(session);
		expect(retain).not.toBeNull();
		expect(recall).not.toBeNull();
		expect(MemoryReflectTool.createIf(session)).toBeNull();

		expect(textOf(await retain!.execute("1", { items: [{ content: "alpha decision: ship friday" }] }))).toContain(
			"stored",
		);
		expect(textOf(await recall!.execute("2", { query: "alpha" }))).toContain("ship friday");
		expect(textOf(await recall!.execute("2", { query: "alpha (unclosed" }))).toContain("No relevant memories");

		const wake = MemoryWakeTool.createIf(session)!;
		expect(textOf(await wake.execute("3", {}))).toContain("You are awake.");

		const compress = MemoryCompressTool.createIf(session)!;
		const forget = MemoryForgetTool.createIf(session)!;
		const zoom = MemoryZoomTool.createIf(session)!;
		expect(textOf(await zoom.execute("4", { block: "0-1" }))).toBeTruthy();

		const small = Settings.isolated({
			"memory.backend": "optmem",
			"optmem.dir": storeDir,
			"optmem.wakeLines": 1,
		});
		const pendingSession = toolSession(small);
		const pendingRetain = MemoryRetainTool.createIf(pendingSession)!;
		await pendingRetain.execute("5", { items: [{ content: "one" }, { content: "two" }, { content: "three" }] });
		const [block] = pending(loadOptmemConfig(small, agentDir).dir);
		expect(block).toBeDefined();
		const settled = await compress.execute("6", {
			block: `${block!.lo}-${block!.hi - 1}`,
			summary: "the first pair",
		});
		expect(textOf(settled)).toContain("saved");
		expect(textOf(await forget.execute("7", { block: `${block!.lo}-${block!.hi - 1}` }))).toContain("Forgot");
	});

	it("keeps memory tools away from subagents", () => {
		const session = toolSession(settings, 1, "sub");
		expect(MemoryRetainTool.createIf(session)).toBeNull();
		expect(MemoryRecallTool.createIf(session)).toBeNull();
		expect(MemoryWakeTool.createIf(session)).toBeNull();
		expect(MemoryCompressTool.createIf(session)).toBeNull();
		expect(MemoryForgetTool.createIf(session)).toBeNull();
		expect(MemoryZoomTool.createIf(session)).toBeNull();
		// A `/tan` clone is a subagent at depth 0.
		const tanFork = { ...toolSession(settings), tanFork: true } as unknown as ToolSession;
		expect(MemoryRetainTool.createIf(tanFork)).toBeNull();
	});

	it("stores a lesson through learn", async () => {
		const learnSettings = Settings.isolated({
			"memory.backend": "optmem",
			"optmem.dir": storeDir,
			"autolearn.enabled": true,
		});
		const learn = LearnTool.createIf(toolSession(learnSettings));
		expect(learn).not.toBeNull();
		const result = await learn!.execute("1", { memory: "prefer bun over npm" });
		expect(textOf(result)).toContain("Lesson stored as #0");
	});
});
