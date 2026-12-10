import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool, type AgentDefinition } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("SessionManager context-fork anchors and forkFrom(throughEntryId)", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-context-fork-");
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	it("slices forkFrom to the plan-approved anchor, excluding post-approval turns", async () => {
		const sessionDir = tempDir.path();
		const parent = SessionManager.create(sessionDir, sessionDir);
		parent.appendMessage({ role: "user", content: "explore repo for plan", timestamp: 1 });
		parent.appendModeChange("plan", { planFilePath: "local://feature-plan.md", planStyle: "design" });
		parent.appendMessage({ role: "user", content: "refine API shape", timestamp: 2 });
		const approvedId = parent.appendModeChange("none", { approvedPlanFilePath: "local://feature-plan.md" });
		// Subsequent coordinator work that a subagent forked from "plan" must NOT inherit.
		parent.appendMessage({ role: "user", content: "noisy post-approval build logs", timestamp: 3 });
		await parent.ensureOnDisk();
		await parent.flush();

		expect(parent.resolveContextForkEntryId("plan")).toBe(approvedId);

		const forkFile = path.join(sessionDir, "child-plan-fork.jsonl");
		const forked = await SessionManager.forkFrom(parent.getSessionFile()!, sessionDir, sessionDir, undefined, {
			trigger: "task",
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: forkFile,
			resetInheritedCost: true,
			throughEntryId: approvedId,
		});

		const messages = forked
			.buildSessionContext()
			.messages.map(m => ("content" in m && typeof m.content === "string" ? m.content : ""));
		expect(messages).toContain("explore repo for plan");
		expect(messages).toContain("refine API shape");
		expect(messages).not.toContain("noisy post-approval build logs");
	});

	it("recovers the pre-rewind explored branch via resolveContextForkEntryId('checkpoint')", async () => {
		const sessionDir = tempDir.path();
		const parent = SessionManager.create(sessionDir, sessionDir);
		const cpId = parent.appendMessage({ role: "user", content: "before checkpoint", timestamp: 1 });
		const exploredLeafId = parent.appendMessage({
			role: "user",
			content: "deep exploration findings kept on rewound branch",
			timestamp: 2,
		});
		// Rewind parent back to cpId while recording exploredLeafId on the branch_summary.
		parent.branchWithSummary(cpId, "short summary", { startedAt: "2026-12-10T00:00:00Z", exploredLeafId });
		parent.appendMessage({ role: "user", content: "post-rewind coordinator turn", timestamp: 3 });
		await parent.ensureOnDisk();
		await parent.flush();

		expect(parent.resolveContextForkEntryId("checkpoint")).toBe(exploredLeafId);

		const forkFile = path.join(sessionDir, "child-checkpoint-fork.jsonl");
		const forked = await SessionManager.forkFrom(parent.getSessionFile()!, sessionDir, sessionDir, undefined, {
			trigger: "task",
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: forkFile,
			resetInheritedCost: true,
			throughEntryId: exploredLeafId,
		});

		const messages = forked
			.buildSessionContext()
			.messages.map(m => ("content" in m && typeof m.content === "string" ? m.content : ""));
		expect(messages).toContain("before checkpoint");
		expect(messages).toContain("deep exploration findings kept on rewound branch");
		expect(messages).not.toContain("post-rewind coordinator turn");
	});

	it("rejects an unknown throughEntryId in forkFrom", async () => {
		const sessionDir = tempDir.path();
		const parent = SessionManager.create(sessionDir, sessionDir);
		parent.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await parent.ensureOnDisk();
		await parent.flush();

		await expect(
			SessionManager.forkFrom(parent.getSessionFile()!, sessionDir, sessionDir, undefined, {
				throughEntryId: "nonexistent-entry-id",
			}),
		).rejects.toThrow("Fork anchor entry nonexistent-entry-id not found");
	});

	it("ignores plan-approved and checkpoint entries on abandoned /tree branches", () => {
		const sessionDir = tempDir.path();
		const parent = SessionManager.create(sessionDir, sessionDir);
		const rootId = parent.appendMessage({ role: "user", content: "root", timestamp: 1 });

		// Branch A: approved plan + checkpoint summary, then abandoned by /tree rewind to rootId.
		parent.appendModeChange("plan", { planFilePath: "local://abandoned-plan.md", planStyle: "design" });
		parent.appendModeChange("none", { approvedPlanFilePath: "local://abandoned-plan.md" });
		const abandonedExploredId = parent.appendMessage({
			role: "user",
			content: "abandoned exploration",
			timestamp: 2,
		});
		parent.branchWithSummary(rootId, "abandoned summary", {
			startedAt: "2026-12-10T00:00:00Z",
			exploredLeafId: abandonedExploredId,
		});

		// Switch back to rootId and continue on active Branch B.
		parent.branch(rootId);
		parent.appendMessage({ role: "user", content: "active branch work", timestamp: 3 });

		expect(parent.getPlanApprovedEntryId()).toBeUndefined();
		expect(parent.getLastCheckpointExploredLeafId()).toBeUndefined();
		expect(parent.resolveContextForkEntryId("plan")).toBeUndefined();
		expect(parent.resolveContextForkEntryId("checkpoint")).toBeUndefined();

		// On the active branch, entering a new plan mode hides an earlier approved plan.
		parent.appendModeChange("plan", { planFilePath: "local://v1.md", planStyle: "design" });
		parent.appendModeChange("none", { approvedPlanFilePath: "local://v1.md" });
		expect(parent.getPlanApprovedEntryId()).toBeDefined();
		parent.appendModeChange("plan", { planFilePath: "local://v2.md", planStyle: "design" });
		expect(parent.getPlanApprovedEntryId()).toBeUndefined();
	});

	it("stops getPlanApprovedEntryId and getLastCheckpointExploredLeafId at reset_boundary", () => {
		const sessionDir = tempDir.path();
		const parent = SessionManager.create(sessionDir, sessionDir);
		parent.appendModeChange("plan", { planFilePath: "local://before-clear.md", planStyle: "design" });
		parent.appendModeChange("none", { approvedPlanFilePath: "local://before-clear.md" });
		const exploredBeforeClear = parent.appendMessage({
			role: "user",
			content: "explored before clear",
			timestamp: 1,
		});
		parent.branchWithSummary(exploredBeforeClear, "summary before clear", {
			startedAt: "2026-12-10T00:00:00Z",
			exploredLeafId: exploredBeforeClear,
		});

		expect(parent.getPlanApprovedEntryId()).toBeDefined();
		expect(parent.getLastCheckpointExploredLeafId()).toBe(exploredBeforeClear);

		parent.appendResetBoundary();
		parent.appendMessage({ role: "user", content: "fresh conversation after clear", timestamp: 2 });

		expect(parent.getPlanApprovedEntryId()).toBeUndefined();
		expect(parent.getLastCheckpointExploredLeafId()).toBeUndefined();
		expect(parent.resolveContextForkEntryId("plan")).toBeUndefined();
		expect(parent.resolveContextForkEntryId("checkpoint")).toBeUndefined();
	});

	it("strips parent additionalDirectories when forkFrom passes additionalDirectories: []", async () => {
		const sessionDir = tempDir.path();
		const extraDir = path.join(sessionDir, "extra-root");
		const parent = SessionManager.create(sessionDir, sessionDir);
		parent.setAdditionalDirectories([extraDir]);
		const leafId = parent.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await parent.ensureOnDisk();
		await parent.flush();

		const inheritedFork = await SessionManager.forkFrom(parent.getSessionFile()!, sessionDir, sessionDir, undefined, {
			sessionFile: path.join(sessionDir, "inherited-dirs.jsonl"),
			throughEntryId: leafId,
		});
		expect(inheritedFork.getAdditionalDirectories()).toEqual([path.resolve(extraDir)]);

		const isolatedFork = await SessionManager.forkFrom(parent.getSessionFile()!, sessionDir, sessionDir, undefined, {
			sessionFile: path.join(sessionDir, "isolated-dirs.jsonl"),
			throughEntryId: leafId,
			additionalDirectories: [],
		});
		expect(isolatedFork.getAdditionalDirectories()).toEqual([]);
	});

	it("does not rehydrate inherited parent checkpoint/rewind entries as active child checkpoints", async () => {
		const sessionDir = tempDir.path();
		const parent = SessionManager.create(sessionDir, sessionDir);
		parent.appendMessage({ role: "user", content: "start", timestamp: 1 });
		parent.appendMessage({
			role: "toolResult",
			toolCallId: "call_cp_1",
			toolName: "checkpoint",
			content: [{ type: "text", text: "checkpoint:inspect" }],
			details: { startedAt: "2026-12-10T00:00:00.000Z" },
			isError: false,
			timestamp: 2,
		});
		const exploredLeafId = parent.appendMessage({
			role: "toolResult",
			toolCallId: "call_rw_1",
			toolName: "rewind",
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: "parent findings", rewound: true },
			isError: false,
			timestamp: 3,
		});
		await parent.ensureOnDisk();
		await parent.flush();

		const forked = await SessionManager.forkFrom(parent.getSessionFile()!, sessionDir, sessionDir, undefined, {
			trigger: "task",
			copyArtifacts: false,
			suppressBreadcrumb: true,
			sessionFile: path.join(sessionDir, "child-with-inherited-checkpoint.jsonl"),
			resetInheritedCost: true,
			throughEntryId: exploredLeafId,
		});

		const authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("mock", "test-key");
		const mock = createMockModel({ responses: [] });
		const modelRegistry = new ModelRegistry(authStorage, path.join(sessionDir, "models.yml"));
		const settings = Settings.isolated({ "compaction.enabled": false, "todo.enabled": false });
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: {
					model: mock,
					systemPrompt: ["Test"],
					tools: [],
					messages: forked.buildSessionContext().messages,
				},
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: forked,
			settings,
			modelRegistry,
		});
		try {
			expect(session.getCheckpointState()).toBeUndefined();
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});
});

describe("task wire schema inheritContext", () => {
	it("accepts current, plan, and checkpoint anchors on flat and batch schemas and rejects invalid values", () => {
		const batchSchema = getTaskSchema({ isolationEnabled: true, batchEnabled: true });
		const valid = batchSchema({
			context: "shared",
			tasks: [
				{
					task: "implement feature",
					solutionSpace: "one fix: implement feature from design",
					isolated: true,
					inheritContext: "plan",
				},
			],
		});
		expect(valid instanceof type.errors).toBe(false);

		const flatSchema = getTaskSchema({ isolationEnabled: false, batchEnabled: false });
		const invalid = flatSchema({
			task: "implement feature",
			solutionSpace: "one fix",
			inheritContext: "invalid-anchor",
		});
		expect(String(invalid)).toContain("inheritContext");
	});

	it("validates and preflights inheritContext in both flat and batch TaskTool.execute calls", async () => {
		const dir = TempDir.createSync("pi-task-inherit-");
		try {
			const sessionDir = dir.path();
			const settings = Settings.isolated({ "task.batch": true });
			const agent: AgentDefinition = {
				name: "task",
				description: "General task agent",
				systemPrompt: "Execute assigned work.",
				source: "bundled",
			};
			const seenAnchors: string[] = [];
			let registeredJobs = 0;
			const session: ToolSession = {
				cwd: sessionDir,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
				asyncJobManager: {
					register: () => {
						registeredJobs++;
						return "job-1";
					},
				} as unknown as ToolSession["asyncJobManager"],
				getParentContextForkSnapshot: async anchor => {
					seenAnchors.push(anchor);
					return { error: `No ${anchor} anchor in this session; use inheritContext: "current" or omit it.` };
				},
			};
			const tool = TaskTool.withAgents(session, [agent]);

			// Invalid inheritContext is rejected in flat form.
			const invalidFlat = await tool.execute("call-1", {
				task: "do work",
				solutionSpace: "one fix",
				inheritContext: "bogus",
			});
			expect(invalidFlat.isError).toBe(true);
			expect(invalidFlat.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("invalid `inheritContext`"),
			});

			// Invalid inheritContext is rejected in batch form.
			const invalidBatch = await tool.execute("call-2", {
				context: "shared context",
				tasks: [{ task: "do work", solutionSpace: "one fix", inheritContext: "bogus" }],
			});
			expect(invalidBatch.isError).toBe(true);
			expect(invalidBatch.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("invalid `inheritContext`"),
			});

			// Missing anchor fails synchronously in preflight for flat form without launching jobs.
			const missingFlat = await tool.execute("call-3", {
				task: "do work",
				solutionSpace: "one fix",
				inheritContext: "plan",
			});
			expect(missingFlat.isError).toBe(true);
			expect(missingFlat.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("No plan anchor"),
			});
			expect(seenAnchors).toEqual(["plan"]);
			expect(registeredJobs).toBe(0);

			// Missing anchor fails atomically in preflight for batch form without launching sibling jobs,
			// and captures each distinct anchor once.
			const missingBatch = await tool.execute("call-4", {
				context: "shared context",
				tasks: [
					{ name: "First", task: "first work", solutionSpace: "one fix", inheritContext: "current" },
					{ name: "Second", task: "second work", solutionSpace: "one fix", inheritContext: "current" },
					{ name: "Third", task: "third work", solutionSpace: "one fix", inheritContext: "checkpoint" },
				],
			});
			expect(missingBatch.isError).toBe(true);
			expect(missingBatch.content[0]).toMatchObject({
				type: "text",
				text: expect.stringContaining("No checkpoint anchor"),
			});
			expect(seenAnchors).toEqual(["plan", "current", "checkpoint"]);
			expect(registeredJobs).toBe(0);

			// Top-level inheritContext in a batch call is ignored (contract is per tasks[] item).
			const topLevelIgnored = await tool.execute("call-5", {
				context: "shared context",
				inheritContext: "plan",
				tasks: [{ name: "First", task: "first work", solutionSpace: "one fix", inheritContext: "checkpoint" }],
			});
			expect(topLevelIgnored.isError).toBe(true);
			expect(seenAnchors).toEqual(["plan", "current", "checkpoint", "checkpoint"]);
		} finally {
			dir.removeSync();
		}
	});
});
