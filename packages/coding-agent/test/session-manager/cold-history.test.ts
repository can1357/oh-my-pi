import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	DEFAULT_COMPACTION_SETTINGS,
	planProgressiveShake,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Model, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { buildSessionData, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { writeBase64Json } from "@oh-my-pi/pi-coding-agent/export/html/payload";
import { buildShareSnapshot, sealToFit } from "@oh-my-pi/pi-coding-agent/export/share";
import { countUserTurns, extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import {
	formatCurrentBranchFullHistory,
	HistoryProtocolHandler,
} from "@oh-my-pi/pi-coding-agent/internal-urls/history-protocol";
import { RpcFrameEncoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { prepareSessionCompaction } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { applyShakeImages, SHAKE_DELTA_TYPE, shakePlanDelta } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import {
	collectToolCalls,
	entrySearchText,
} from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/tree-entry-labels";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { isColdStowed, readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { createRoot, jsx, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleKey } from "@oh-my-pi/pi-tui/dispatch";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { detachColdMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import type { JobResultLookup } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { TreeSelector } from "../../src/ui/overlays/pickers/tree-selector";
import { RewindSelector } from "../../src/ui/overlays/pickers/rewind-selector";
import { TranscriptReplica, type ReplicaHost } from "@oh-my-pi/pi-coding-agent/modes/interactive/transcript-replica";
import { toolExecutionStartTimes } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	demotedReasoningRefusals,
	PROVIDER_REFUSAL_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	JOB_RESULT_CUSTOM_TYPE,
	jobResults,
	lazyJobResults,
} from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { toWireData } from "@oh-my-pi/pi-coding-agent/thread/session-mirror";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { COLLECT_DEADLINE_MS, collected } from "../helpers/gc";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { makeAssistantMessage } from "./helpers";

const managers: SessionManager[] = [];

afterEach(async () => {
	await disposeTestSessions();
	for (const manager of managers.splice(0)) await manager.close();
});

function makeReplicaHost(onReplay?: () => void): ReplicaHost {
	return {
		mode: { shell: { native: () => true } } as unknown as ReplicaHost["mode"],
		shell: {
			size: () => ({ rows: 40, cols: 120 }),
		} as unknown as ReplicaHost["shell"],
		display: {
			expanded: false,
			showThinking: false,
			showUsage: false,
		} as unknown as ReplicaHost["display"],
		messages: {} as ReplicaHost["messages"],
		replaySteps: (target, context) =>
			(function* () {
				for (const msg of context.messages) {
					onReplay?.();
					if (msg.role === "assistant" || msg.role === "user") void msg.content.length;
					target.present(() => jsx("text", { text: msg.role }));
					yield;
				}
			})(),
	};
}

function toolResult(id: string, output: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: output }],
		details: { trace: { history: Array.from({ length: 400 }, (_, seq) => ({ seq, kind: "RunStart" })) } },
		isError: false,
		timestamp: 2,
	};
}

/** A file-backed session whose first tool result falls behind a compaction's kept point; returns that result's entry id. */
function compactedSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	manager.appendMessage({ role: "user", content: "run it", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const old = toolResult("old", "x".repeat(20_000));
	const oldId = manager.appendMessage(old);
	const contentRef = new WeakRef(old.content);
	const detailsRef = new WeakRef(detailsOf(manager, oldId));
	convertToLlm([old]);
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, oldId, contentRef, detailsRef };
}

function detailsOf(manager: SessionManager, id: string): Record<string, unknown> {
	const entry = manager.getEntry(id);
	const details = entry?.type === "message" && entry.message.role === "toolResult" ? entry.message.details : undefined;
	if (!isRecord(details)) throw new Error(`${id} has no tool result details`);
	return details;
}

function messageJson(manager: SessionManager, id: string): string {
	const entry = manager.getEntry(id);
	if (entry?.type !== "message") throw new Error(`${id} is not a message`);
	return JSON.stringify(entry.message);
}

it(
	"releases a compacted-away tool result from memory while it reads and persists unchanged",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const original = JSON.stringify(toolResult("old", "x".repeat(20_000)));
		const { manager, oldId, contentRef, detailsRef } = compactedSession(dir);

		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		await manager.rewriteEntries();
		expect(messageJson(manager, oldId)).toBe(original);

		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(messageJson(reopened, oldId)).toBe(original);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it("services an append between cold reads without publishing the replacement early", async () => {
	using dir = TempDir.createSync("omp-cold-rewrite-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const older = "first history ".repeat(512);
	const later = "later history ".repeat(512);
	const olderId = manager.appendMessage({ role: "user", content: older, timestamp: 1 });
	const laterId = manager.appendMessage({ role: "user", content: later, timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "original kept prompt", timestamp: 3 });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	await manager.flush();

	const file = manager.getSessionFile()!;
	const original = await Bun.file(file).text();
	const first = manager.getEntry(olderId);
	const second = manager.getEntry(laterId);
	const kept = manager.getEntry(keptId);
	if (
		first?.type !== "message" ||
		second?.type !== "message" ||
		kept?.type !== "message" ||
		kept.message.role !== "user"
	) {
		throw new Error("Missing journal messages");
	}
	const readFirst = Object.getOwnPropertyDescriptor(first.message, "content")?.get;
	const readSecond = Object.getOwnPropertyDescriptor(second.message, "content")?.get;
	if (!readFirst || !readSecond) throw new Error("Expected both old messages to be stowed");
	kept.message.content = "edited kept prompt";

	let skew = 0;
	let input: Promise<{ snapshot: string; id: string }> | undefined;
	let inputServiced = false;
	let servicedBeforeSecondRead: boolean | undefined;
	const realNow = performance.now.bind(performance);
	const clock = vi.spyOn(performance, "now").mockImplementation(() => realNow() + skew);
	try {
		Object.defineProperty(first.message, "content", {
			get() {
				if (!input) {
					// Force one slice boundary regardless of disk speed, then run input on the next turn.
					skew += 1000;
					input = setImmediate().then(() => {
						const id = manager.appendMessage({ role: "user", content: "during rewrite", timestamp: 4 });
						inputServiced = true;
						return { snapshot: fs.readFileSync(file, "utf8"), id };
					});
				}
				return readFirst.call(this);
			},
		});
		Object.defineProperty(second.message, "content", {
			get() {
				servicedBeforeSecondRead ??= inputServiced;
				return readSecond.call(this);
			},
		});
		await manager.rewriteEntries();
	} finally {
		clock.mockRestore();
	}
	if (!input) throw new Error("The rewrite did not read the cold field");
	const { snapshot, id } = await input;
	expect(servicedBeforeSecondRead).toBe(true);
	expect(snapshot.startsWith(original)).toBe(true);
	expect(snapshot).toContain("during rewrite");

	const reopened = await SessionManager.open(file, dir.path());
	managers.push(reopened);
	expect(reopened.getEntries().map(entry => entry.id)).toEqual(manager.getEntries().map(entry => entry.id));
	expect(messageJson(reopened, olderId)).toContain(older);
	expect(messageJson(reopened, laterId)).toContain(later);
	expect(messageJson(reopened, keptId)).toContain("edited kept prompt");
	expect(messageJson(reopened, id)).toContain("during rewrite");
});

it("persists an in-place edit of a compacted-away tool result", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const { manager, oldId } = compactedSession(dir);

	detailsOf(manager, oldId).note = "edited";
	await manager.rewriteEntries();

	const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
	managers.push(reopened);
	expect(detailsOf(reopened, oldId)).toMatchObject({ note: "edited" });
});

function compactedModeSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);
	const oldGoalData: Record<string, unknown> = { goal: { objective: "o".repeat(20_000), step: 1 } };
	const oldGoalJson = JSON.stringify(oldGoalData);
	const oldModeId = manager.appendModeChange("goal", oldGoalData);
	const oldModeRef = new WeakRef(oldGoalData);

	manager.appendMessage({ role: "user", content: "work", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const activeGoalData: Record<string, unknown> = { goal: { objective: "a".repeat(20_000), step: 2 } };
	const activeModeId = manager.appendModeChange("goal", activeGoalData);
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, oldModeId, oldGoalJson, oldModeRef, activeModeId, activeGoalData };
}

it(
	"releases superseded mode_change snapshots while keeping the active modeData hot across context rebuilds",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const { manager, oldModeId, oldGoalJson, oldModeRef, activeModeId, activeGoalData } = compactedModeSession(dir);

		const context = manager.buildSessionContext();
		expect(context.mode).toBe("goal");
		expect(context.modeData).toBe(activeGoalData);
		expect(isColdStowed(manager.getEntry(oldModeId)!, "data")).toBe(true);
		expect(isColdStowed(manager.getEntry(activeModeId)!, "data")).toBe(false);
		expect(await collected(oldModeRef, COLLECT_DEADLINE_MS)).toBe(true);

		await manager.rewriteEntries();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		const oldEntry = reopened.getEntry(oldModeId);
		expect(oldEntry?.type).toBe("mode_change");
		if (oldEntry?.type === "mode_change") expect(JSON.stringify(oldEntry.data)).toBe(oldGoalJson);
		expect(reopened.buildSessionContext().modeData).toEqual(activeGoalData);
	},
	COLLECT_DEADLINE_MS + 5_000,
);

function compactedCustomSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const oldHead = {
		wire: { tools: Array.from({ length: 200 }, (_, i) => ({ name: `tool_${i}`, desc: "d".repeat(30) })) },
	};
	const oldHeadJson = JSON.stringify(oldHead);
	const oldHeadId = manager.appendCustomEntry("committed-head", oldHead);
	const oldHeadRef = new WeakRef(oldHead);

	const latestHead = {
		wire: { tools: Array.from({ length: 200 }, (_, i) => ({ name: `live_${i}`, desc: "l".repeat(30) })) },
	};
	const latestHeadId = manager.appendCustomEntry("committed-head", latestHead);

	const oldJob = { result: "j".repeat(20_000) };
	const oldJobJson = JSON.stringify(oldJob);
	const oldJobId = manager.appendCustomEntry("job_result", oldJob);
	const oldJobRef = new WeakRef(oldJob);

	manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCustomEntry("job_result", { result: "latest" });
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, oldHeadId, oldHeadJson, oldHeadRef, latestHeadId, latestHead, oldJobId, oldJobJson, oldJobRef };
}

it(
	"releases obsolete custom entries while keeping the latest entry per customType hot",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const { manager, oldHeadId, oldHeadJson, oldHeadRef, latestHeadId, latestHead, oldJobId, oldJobJson, oldJobRef } =
			compactedCustomSession(dir);

		expect(isColdStowed(manager.getEntry(oldHeadId)!, "data")).toBe(true);
		expect(isColdStowed(manager.getEntry(latestHeadId)!, "data")).toBe(false);
		expect(isColdStowed(manager.getEntry(oldJobId)!, "data")).toBe(true);
		expect(await collected(oldHeadRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(oldJobRef, COLLECT_DEADLINE_MS)).toBe(true);

		const latestEntry = manager.getEntry(latestHeadId);
		expect(latestEntry?.type === "custom" ? latestEntry.data : undefined).toBe(latestHead);

		await manager.rewriteEntries();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		const reopenedOldHead = reopened.getEntry(oldHeadId);
		const reopenedOldJob = reopened.getEntry(oldJobId);
		expect(reopenedOldHead?.type === "custom" ? JSON.stringify(reopenedOldHead.data) : "").toBe(oldHeadJson);
		expect(reopenedOldJob?.type === "custom" ? JSON.stringify(reopenedOldJob.data) : "").toBe(oldJobJson);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

function compactedCustomMessageSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const customContent = [{ type: "text" as const, text: "c".repeat(20_000) }];
	const customDetails = { reports: Array.from({ length: 300 }, (_, i) => ({ id: i, text: "r".repeat(40) })) };
	const expectedContentJson = JSON.stringify(customContent);
	const expectedDetailsJson = JSON.stringify(customDetails);
	const customId = manager.appendCustomMessageEntry("async-result", customContent, true, customDetails, "agent");
	const skillContent = [{ type: "text" as const, text: "s".repeat(20_000) }];
	const skillId = manager.appendCustomMessageEntry(SKILL_PROMPT_MESSAGE_TYPE, skillContent, true, undefined, "user");
	const contentRef = new WeakRef(customContent);
	const detailsRef = new WeakRef(customDetails);
	const skillRef = new WeakRef(skillContent);

	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, customId, skillId, expectedContentJson, expectedDetailsJson, contentRef, detailsRef, skillRef };
}

it(
	"releases compacted custom_message payloads and keeps them stowed across context rebuilds, index rebuilds, and tree search",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const { manager, customId, skillId, expectedContentJson, expectedDetailsJson, contentRef, detailsRef, skillRef } =
			compactedCustomMessageSession(dir);

		manager.buildSessionContext();
		manager.restoreState(manager.captureState());
		expect(entrySearchText(manager.getEntry(customId)!, undefined)).toContain("async-result");

		expect(isColdStowed(manager.getEntry(customId)!, "content")).toBe(true);
		expect(isColdStowed(manager.getEntry(customId)!, "details")).toBe(true);
		expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
		expect(await collected(contentRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(skillRef, COLLECT_DEADLINE_MS)).toBe(true);

		await manager.rewriteEntries();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		const reopenedEntry = reopened.getEntry(customId);
		expect(reopenedEntry?.type).toBe("custom_message");
		if (reopenedEntry?.type === "custom_message") {
			expect(JSON.stringify(reopenedEntry.content)).toBe(expectedContentJson);
			expect(JSON.stringify(reopenedEntry.details)).toBe(expectedDetailsJson);
		}
	},
	3 * COLLECT_DEADLINE_MS + 5_000,
);

function compactedTaskSession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const taskUsage: Usage = {
		input: 1200,
		output: 340,
		cacheRead: 50,
		cacheWrite: 10,
		totalTokens: 1600,
		cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 },
		premiumRequests: 2,
	};
	const taskDetails = {
		projectAgentsDir: null,
		results: Array.from({ length: 200 }, (_, i) => ({
			index: i,
			id: `agent-${i}`,
			agent: "task",
			task: "t".repeat(80),
			exitCode: 0,
			output: "o".repeat(80),
			stderr: "",
			truncated: false,
			durationMs: 10,
			tokens: 8,
		})),
		totalDurationMs: 2000,
		usage: taskUsage,
	};
	const taskMessage: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "task-1",
		toolName: "task",
		content: [{ type: "text", text: "z".repeat(20_000) }],
		details: taskDetails,
		isError: false,
		timestamp: 2,
	};
	manager.appendMessage({ role: "user", content: "delegate", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const taskId = manager.appendMessage(taskMessage);
	const detailsRef = new WeakRef(taskDetails);

	const keptId = manager.appendMessage({ role: "user", content: "continue", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);
	return { manager, taskId, taskMessage, detailsRef };
}

it(
	"releases compacted task toolResult details while preserving usage statistics across rebuilds and in-place edits",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const { manager, taskId, taskMessage, detailsRef } = compactedTaskSession(dir);

		expect(isColdStowed(taskMessage, "details")).toBe(true);
		expect(await collected(detailsRef, COLLECT_DEADLINE_MS)).toBe(true);

		manager.restoreState(manager.captureState());
		expect(isColdStowed(taskMessage, "details")).toBe(true);
		const stats = manager.getUsageStatistics();
		expect(stats.input).toBe(1202);
		expect(stats.output).toBe(342);
		expect(stats.cost).toBeCloseTo(0.033, 6);
		expect(stats.subagentCost).toBeCloseTo(0.033, 6);
		expect(stats.premiumRequests).toBe(2);

		const loadedDetails = detailsOf(manager, taskId);
		const loadedUsage = loadedDetails.usage as Usage;
		loadedUsage.cost.total = 0;
		manager.restoreState(manager.captureState());
		expect(manager.getUsageStatistics().subagentCost).toBe(0);

		await manager.rewriteEntries();
		const reopened = await SessionManager.open(manager.getSessionFile()!, dir.path());
		managers.push(reopened);
		expect(reopened.getUsageStatistics().subagentCost).toBe(0);
	},
	COLLECT_DEADLINE_MS + 5_000,
);

function resetBoundarySession(dir: TempDir) {
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const oldUserContent = [{ type: "text" as const, text: `question ${"u".repeat(20_000)}` }];
	const oldUser = { role: "user" as const, content: oldUserContent, timestamp: 1 };
	const oldAssistantContent = [{ type: "text" as const, text: `answer ${"a".repeat(20_000)}` }];
	const oldAssistant = { ...makeAssistantMessage(), content: oldAssistantContent };
	manager.appendMessage(oldUser);
	manager.appendMessage(oldAssistant);
	const userRef = new WeakRef(oldUserContent);
	const assistantRef = new WeakRef(oldAssistantContent);

	manager.appendResetBoundary();
	manager.appendMessage({ role: "user", content: "fresh turn", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	return { manager, oldUser, oldAssistant, userRef, assistantRef };
}

it(
	"keeps stowed messages cold across hindsight transcript scans and stows history behind a reset boundary",
	async () => {
		using dir = TempDir.createSync("omp-cold-history-");
		const { manager, oldUser, oldAssistant, userRef, assistantRef } = resetBoundarySession(dir);

		expect(countUserTurns(manager.getEntries())).toBe(2);
		const extracted = extractMessages(manager.getEntries());
		expect(extracted.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
		expect(extracted[0]?.content.startsWith("question ")).toBe(true);
		expect(extracted[1]?.content.startsWith("answer ")).toBe(true);

		expect(isColdStowed(oldUser, "content")).toBe(true);
		expect(isColdStowed(oldAssistant, "content")).toBe(true);
		expect(await collected(userRef, COLLECT_DEADLINE_MS)).toBe(true);
		expect(await collected(assistantRef, COLLECT_DEADLINE_MS)).toBe(true);
	},
	2 * COLLECT_DEADLINE_MS + 5_000,
);

it("keeps superseded goal mode_change entries stowed across AgentSession construction while restoring approved plan paths", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const approvedId = manager.appendModeChange("none", {
		approvedPlanFilePath: "/tmp/plan.md",
		padding: "p".repeat(10_000),
	});
	const goal1Id = manager.appendModeChange("goal", { goal: { objective: "g".repeat(20_000), step: 1 } });
	const goal2Id = manager.appendModeChange("goal", { goal: { objective: "h".repeat(20_000), step: 2 } });
	manager.appendMessage({ role: "user", content: "work", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const activeGoalId = manager.appendModeChange("goal", { goal: { objective: "live", step: 3 } });
	manager.appendCompaction("summary", undefined, keptId, 1000);

	expect(isColdStowed(manager.getEntry(approvedId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(goal1Id)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(goal2Id)!, "data")).toBe(true);

	const { session } = createTestSession({ sessionManager: manager });
	expect(session.getPlanReferencePath()).toBe("/tmp/plan.md");
	expect(isColdStowed(manager.getEntry(approvedId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(goal1Id)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(goal2Id)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(activeGoalId)!, "data")).toBe(false);
});

it("keeps stowed tool_execution_start and job_result entries cold across initial replay scans", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const oldStartId = manager.appendCustomEntry("tool_execution_start", {
		toolCallId: "old-call",
		toolName: "bash",
		startedAt: "2026-01-01T00:00:00.000Z",
		args: { command: "x".repeat(20_000) },
	});
	const oldJobId = manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
		toolCallId: "old-call",
		toolName: "bash",
		result: { content: [{ type: "text", text: "y".repeat(20_000) }], details: { log: "z".repeat(5_000) } },
	});
	manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "active", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCustomEntry("tool_execution_start", {
		toolCallId: "live-call",
		toolName: "bash",
		startedAt: "2026-01-01T00:01:00.000Z",
	});
	manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
		toolCallId: "live-call",
		toolName: "bash",
		result: { content: [{ type: "text", text: "live-done" }] },
	});
	manager.appendCompaction("summary", undefined, keptId, 1000);

	const visibleIds = new Set(["live-call"]);
	const readSpy = spyOn(fs, "readSync");
	try {
		const starts = toolExecutionStartTimes(manager.getEntries(), visibleIds);
		const jobs = jobResults(manager.getEntries(), visibleIds);

		expect([...starts.keys()]).toEqual(["live-call"]);
		expect([...jobs.keys()]).toEqual(["live-call"]);
		// Stowed non-visible frames must be rejected via cached call-id metadata with zero spill reads.
		expect(readSpy).toHaveBeenCalledTimes(0);

		const selected = jobResults(manager.getEntries(), new Set(["old-call"]));
		expect(selected.get("old-call")?.result.content).toEqual([{ type: "text", text: "y".repeat(20_000) }]);
		// Reading a selected stowed job frame reads its spill slot once, not twice.
		expect(readSpy).toHaveBeenCalledTimes(1);

		readSpy.mockClear();
		const lazy = lazyJobResults(manager.getEntries());
		expect(readSpy).toHaveBeenCalledTimes(0);
		expect(lazy.get("live-call")?.result.content).toEqual([{ type: "text", text: "live-done" }]);
		expect(lazy.get("unknown-call")).toBeUndefined();
		expect(readSpy).toHaveBeenCalledTimes(0);

		expect(lazy.get("old-call")?.result.content).toEqual([{ type: "text", text: "y".repeat(20_000) }]);
		expect(readSpy).toHaveBeenCalledTimes(1);
		expect(lazy.get("old-call")?.toolName).toBe("bash");
		expect(readSpy).toHaveBeenCalledTimes(1);
	} finally {
		readSpy.mockRestore();
	}

	expect(isColdStowed(manager.getEntry(oldStartId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(oldJobId)!, "data")).toBe(true);
});

it("keeps pre-compaction custom_message payloads stowed across snapcompact buildSessionContext", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	manager.appendMessage({ role: "user", content: "initial request", timestamp: 1 });
	const customId = manager.appendCustomMessageEntry(
		"async-result",
		[{ type: "text", text: "c".repeat(20_000) }],
		true,
		{ report: "d".repeat(20_000) },
		"agent",
	);
	const skillId = manager.appendCustomMessageEntry(
		SKILL_PROMPT_MESSAGE_TYPE,
		[{ type: "text", text: "s".repeat(20_000) }],
		true,
		{ name: "deploy", args: "prod", pad: "p".repeat(10_000) },
		"user",
	);
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const compactionId = manager.appendCompaction("snapcompact summary", undefined, keptId, 1000, {
		method: "snapcompact",
		preserveData: {
			[snapcompact.PRESERVE_KEY]: {
				frames: [
					{
						data: "f".repeat(1_024),
						mimeType: "image/png",
						cols: 80,
						rows: 24,
						chars: 120,
						font: "mono",
						variant: "v1",
					},
				],
				totalChars: 120,
				truncatedChars: 0,
			},
		},
	});

	const compactionEntry = manager.getEntry(compactionId);
	expect(compactionEntry?.type).toBe("compaction");
	if (compactionEntry?.type === "compaction") {
		expect(snapcompact.getPreservedArchive(compactionEntry.preserveData)).toBeDefined();
	}

	expect(isColdStowed(manager.getEntry(customId)!, "content")).toBe(true);
	expect(isColdStowed(manager.getEntry(customId)!, "details")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "details")).toBe(true);

	const context = manager.buildSessionContext();
	const summary = context.messages[0];
	expect(summary?.role).toBe("compactionSummary");
	if (summary?.role === "compactionSummary") {
		const retainedText = summary.retainedPrompts?.map(block => block.text).join("\n") ?? "";
		expect(retainedText).toContain("initial request");
	}
	expect(isColdStowed(manager.getEntry(customId)!, "content")).toBe(true);
	expect(isColdStowed(manager.getEntry(customId)!, "details")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "details")).toBe(true);
});

it("preserves sibling-branch latest mode/custom identity on branch() and hydrates active context on createBranchedSession()", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	const preCompactionCustomId = manager.appendCustomMessageEntry(
		"async-result",
		[{ type: "text", text: "m".repeat(20_000) }],
		true,
		{ payload: "n".repeat(20_000) },
		"agent",
	);
	const branchAModeData: Record<string, unknown> = { goal: { objective: "A".repeat(20_000) } };
	const branchAModeId = manager.appendModeChange("goal", branchAModeData);
	const branchACustomData = { wire: { tools: Array.from({ length: 200 }, (_, i) => `a-${i}-${"x".repeat(20)}`) } };
	const branchACustomId = manager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, branchACustomData);
	const branchALeafId = manager.appendMessage(makeAssistantMessage());

	manager.branch(rootId);
	manager.appendModeChange("goal", { goal: { objective: "B".repeat(20_000) } });
	manager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, { wire: { tools: ["b"] } });
	const keptB = manager.appendMessage({ role: "user", content: "branch B", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary B", undefined, keptB, 1000);

	expect(isColdStowed(manager.getEntry(branchAModeId)!, "data")).toBe(false);
	expect(isColdStowed(manager.getEntry(branchACustomId)!, "data")).toBe(false);
	expect(isColdStowed(manager.getEntry(preCompactionCustomId)!, "content")).toBe(true);

	manager.branch(branchALeafId);
	expect(manager.buildSessionContext().modeData).toBe(branchAModeData);
	const activeCustom = manager.getEntry(branchACustomId);
	expect(activeCustom?.type === "custom" ? activeCustom.data : undefined).toBe(branchACustomData);
	expect(isColdStowed(manager.getEntry(preCompactionCustomId)!, "content")).toBe(false);
	expect(isColdStowed(manager.getEntry(preCompactionCustomId)!, "details")).toBe(false);

	// Re-compact on branch A, then createBranchedSession back to preCompactionCustomId so it re-enters active context.
	const keptA = manager.appendMessage({ role: "user", content: "after A", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary A", undefined, keptA, 1000);
	expect(isColdStowed(manager.getEntry(preCompactionCustomId)!, "content")).toBe(true);

	manager.createBranchedSession(preCompactionCustomId);
	expect(isColdStowed(manager.getEntry(preCompactionCustomId)!, "content")).toBe(false);
	expect(isColdStowed(manager.getEntry(preCompactionCustomId)!, "details")).toBe(false);
});

it("resets inherited billing for legacy { usage }-only task results in forkFrom(resetInheritedCost)", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const source = SessionManager.create(dir.path(), dir.path());
	managers.push(source);

	source.appendMessage({ role: "user", content: "run task", timestamp: 1 });
	source.appendMessage({
		...makeAssistantMessage(),
		usage: {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
		},
	});
	source.appendMessage({
		role: "toolResult",
		toolCallId: "legacy-task",
		toolName: "task",
		content: [{ type: "text", text: "done" }],
		details: {
			usage: {
				input: 500,
				output: 200,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 700,
				cost: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, total: 3 },
			},
		},
		isError: false,
		timestamp: 2,
	});
	await source.flush();

	const forked = await SessionManager.forkFrom(source.getSessionFile()!, dir.path(), dir.path(), undefined, {
		resetInheritedCost: true,
	});
	managers.push(forked);

	const stats = forked.getUsageStatistics();
	expect(stats.cost).toBe(0);
	expect(stats.subagentCost).toBe(0);
	expect(stats.input).toBe(600);
	expect(stats.output).toBe(250);
});

it("keeps stowed entries cold across secrets load, tree tool-call scan, refusal scan, HTML export, and full history render", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const coldSecret = "top-secret-token-value-99";
	const skillText = `prefix-${coldSecret}-${"s".repeat(20_000)}`;
	const skillId = manager.appendCustomMessageEntry(
		SKILL_PROMPT_MESSAGE_TYPE,
		[{ type: "text", text: skillText }],
		true,
		{ name: "secret-skill", richText: [{ type: "text", text: "r".repeat(15_000) }] },
		"user",
	);
	const refusalId = manager.appendCustomEntry(PROVIDER_REFUSAL_CUSTOM_TYPE, {
		provider: "anthropic",
		model: "claude-test",
		category: "reasoning_extraction",
		demotedReasoningBlocks: 2,
		rawText: "q".repeat(20_000),
	});
	const oldHeadId = manager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
		wire: { systemPrompt: "p".repeat(20_000) },
	});
	const assistantText = `answer-${coldSecret}-${"a".repeat(20_000)}`;
	const assistantId = manager.appendMessage({
		...makeAssistantMessage(),
		content: [
			{ type: "text", text: assistantText },
			{ type: "toolCall", id: "call-old", name: "read", arguments: { path: "foo.ts" } },
		],
	});
	const keptId = manager.appendMessage({ role: "user", content: "next", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCustomEntry(PROVIDER_REFUSAL_CUSTOM_TYPE, { provider: "other", model: "m", category: "other" });
	manager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, { wire: { systemPrompt: "live" } });
	manager.appendCompaction("summary", undefined, keptId, 1000);

	const settings = Settings.isolated({ "secrets.enabled": true });
	const secrets = new SessionSecrets(settings, dir.path(), () => dir.path(), dir.path());
	await secrets.load(manager.getBranch());
	expect(isColdStowed(manager.getEntry(skillId)!, "details")).toBe(true);

	const calls = collectToolCalls(manager.getTree());
	expect(calls.get("call-old")).toEqual({ name: "read", label: "[read: foo.ts]" });
	const assistantEntry = manager.getEntry(assistantId);
	expect(assistantEntry?.type).toBe("message");
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);

	const refusals = demotedReasoningRefusals(manager.getBranchView());
	expect(refusals.has("anthropic/claude-test")).toBe(true);
	expect(isColdStowed(manager.getEntry(refusalId)!, "data")).toBe(true);

	const sessionData = buildSessionData(manager);
	let encoded = "";
	await writeBase64Json(sessionData, { write: chunk => (encoded += chunk) });
	const decodedHtml = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as SessionData;
	const htmlSkill = decodedHtml.entries.find(entry => entry.id === skillId);
	expect(htmlSkill?.type).toBe("custom_message");
	if (htmlSkill?.type === "custom_message") expect(htmlSkill.content).toEqual([{ type: "text", text: skillText }]);
	const htmlRefusal = decodedHtml.entries.find(entry => entry.id === refusalId);
	expect(htmlRefusal?.type).toBe("custom");
	if (htmlRefusal?.type === "custom") {
		expect(htmlRefusal.data).toEqual({
			provider: "anthropic",
			model: "claude-test",
			category: "reasoning_extraction",
			demotedReasoningBlocks: 2,
			rawText: "q".repeat(20_000),
		});
	}
	const htmlAssistant = decodedHtml.entries.find(entry => entry.id === assistantId);
	expect(htmlAssistant?.type).toBe("message");
	if (htmlAssistant?.type === "message" && htmlAssistant.message.role === "assistant") {
		expect(htmlAssistant.message.content[0]).toEqual({ type: "text", text: assistantText });
	}
	const htmlOldHead = decodedHtml.entries.find(entry => entry.id === oldHeadId);
	expect(htmlOldHead?.type).toBe("custom");
	if (htmlOldHead?.type === "custom") expect(htmlOldHead.data).toBeUndefined();
	expect(isColdStowed(manager.getEntry(oldHeadId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(refusalId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);

	const shareKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	const sealed = await sealToFit(shareKey, buildShareSnapshot(manager), 10_000_000);
	const decryptedBuf = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: sealed.sealed.subarray(0, 12) },
		shareKey,
		sealed.sealed.subarray(12),
	);
	const decodedShare = JSON.parse(
		new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(decryptedBuf))),
	) as SessionData;
	const shareSkill = decodedShare.entries.find(entry => entry.id === skillId);
	expect(shareSkill?.type).toBe("custom_message");
	if (shareSkill?.type === "custom_message") expect(shareSkill.content).toEqual([{ type: "text", text: skillText }]);
	const shareAssistant = decodedShare.entries.find(entry => entry.id === assistantId);
	expect(shareAssistant?.type).toBe("message");
	if (shareAssistant?.type === "message" && shareAssistant.message.role === "assistant") {
		expect(shareAssistant.message.content[0]).toEqual({ type: "text", text: assistantText });
	}
	expect(isColdStowed(manager.getEntry(oldHeadId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(refusalId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);

	const obfuscator = new SecretObfuscator([{ type: "plain", content: coldSecret }]);
	const redacted = buildShareSnapshot(manager, { obfuscator });
	const redactedSkill = redacted.entries.find(entry => entry.id === skillId);
	expect(redactedSkill?.type).toBe("custom_message");
	if (redactedSkill?.type === "custom_message") {
		const serialized = JSON.stringify(redactedSkill.content);
		expect(serialized).not.toContain(coldSecret);
		expect(serialized).toContain("s".repeat(20_000));
	}
	const redactedAssistant = redacted.entries.find(entry => entry.id === assistantId);
	expect(redactedAssistant?.type).toBe("message");
	if (redactedAssistant?.type === "message" && redactedAssistant.message.role === "assistant") {
		const serialized = JSON.stringify(redactedAssistant.message.content);
		expect(serialized).not.toContain(coldSecret);
		expect(serialized).toContain("a".repeat(20_000));
	}
	expect(isColdStowed(manager.getEntry(oldHeadId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(refusalId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);

	const rendered = formatCurrentBranchFullHistory(manager.getBranchView(), { includeThinking: false });
	expect(rendered).toContain("claude-test");
	expect(isColdStowed(manager.getEntry(refusalId)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);

	const historyHandler = new HistoryProtocolHandler();
	const briefUrl = Object.assign(new URL("history://current/full?detail=brief"), {
		rawHost: "current",
		rawPathname: "/full",
	});
	const brief = await historyHandler.resolve(briefUrl, {
		experimentalContextManagement: true,
		getSessionBranch: () => manager.getBranchView(),
	});
	expect(brief.content).toContain("# Current branch");
	expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
	expect(isColdStowed(manager.getEntry(skillId)!, "details")).toBe(true);
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);

	const { session } = createTestSession({ sessionManager: manager });
	try {
		AgentRegistry.global().register({
			id: "LiveCold",
			displayName: "LiveCold",
			kind: "sub",
			status: "idle",
			session,
			sessionFile: manager.getSessionFile()!,
		});
		const liveUrl = Object.assign(new URL("history://LiveCold"), { rawHost: "LiveCold", rawPathname: "" });
		const liveResource = await historyHandler.resolve(liveUrl);
		expect(liveResource.content).toContain("# LiveCold (idle)");
		expect(liveResource.notes).toContain("Source: live session");
		expect(isColdStowed(manager.getEntry(skillId)!, "content")).toBe(true);
		expect(isColdStowed(manager.getEntry(skillId)!, "details")).toBe(true);
		if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);
	} finally {
		AgentRegistry.resetGlobalForTests();
	}
});

it("preserves persisted shake edits across stowing on model fallback and repeated image shakes without leaving clones hot", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	manager.appendMessage({ role: "user", content: "inspect image", timestamp: 1 });
	const assistantId = manager.appendMessage({
		...makeAssistantMessage(),
		content: [
			{ type: "thinking", thinking: "t".repeat(20_000) },
			{ type: "text", text: "a".repeat(20_000) },
		],
	});
	const customMsgId = manager.appendCustomMessageEntry(
		"async-result",
		[
			{ type: "text", text: "c".repeat(20_000) },
			{ type: "image", data: "i".repeat(4_000), mimeType: "image/png" },
		],
		true,
		{ log: "d".repeat(10_000) },
		"agent",
	);
	manager.appendCustomEntry(SHAKE_DELTA_TYPE, {
		at: 100,
		ops: [
			{ kind: "thinking", entryId: assistantId },
			{ kind: "images", entryId: customMsgId },
		],
	});
	const keptId = manager.appendMessage({ role: "user", content: "after shake", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	// Provider-native OpenAI remote compaction: OpenAI reads it, while an Anthropic model falls back past it.
	manager.appendCompaction("remote summary", undefined, keptId, 1000, {
		preserveData: {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [{ type: "compaction", encrypted_content: "enc-payload" }],
				compactionItem: { type: "compaction", encrypted_content: "enc-payload" },
			},
		},
	});

	const assistantEntry = manager.getEntry(assistantId);
	const customEntry = manager.getEntry(customMsgId);
	expect(assistantEntry?.type).toBe("message");
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);
	expect(isColdStowed(customEntry!, "content")).toBe(true);
	expect(isColdStowed(customEntry!, "details")).toBe(true);

	const projected = manager.getModelBranch();
	const projectedAssistant = projected.find(entry => entry.id === assistantId);
	const projectedCustom = projected.find(entry => entry.id === customMsgId);
	expect(projectedAssistant?.type).toBe("message");
	expect(projectedCustom?.type).toBe("custom_message");
	// Projected clones before the active context boundary stay stowed in ColdStore rather than hot in RAM.
	if (projectedAssistant?.type === "message") expect(isColdStowed(projectedAssistant.message, "content")).toBe(true);
	if (projectedCustom?.type === "custom_message") {
		expect(isColdStowed(projectedCustom, "content")).toBe(true);
		expect(isColdStowed(projectedCustom, "details")).toBe(true);
	}

	const openaiModel = {
		id: "gpt-5",
		name: "GPT-5",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_000,
	} as Model;
	const anthropicModel = {
		id: "claude-sonnet-4-5",
		name: "Claude Sonnet",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	} as Model;

	// Normal reader using the newest remote compaction leaves both raw entries and projected clones stowed.
	manager.buildSessionContext({ model: openaiModel });
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);
	expect(isColdStowed(customEntry!, "content")).toBe(true);
	if (projectedAssistant?.type === "message") expect(isColdStowed(projectedAssistant.message, "content")).toBe(true);
	if (projectedCustom?.type === "custom_message") expect(isColdStowed(projectedCustom, "content")).toBe(true);

	// A second `/shake images` scan over the projected model branch must not rediscover the removed image.
	const rediscovered = readColdTransiently(() =>
		manager.getModelBranch().reduce((total, entry) => total + applyShakeImages(entry).removed, 0),
	);
	expect(rediscovered).toBe(0);
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);
	expect(isColdStowed(customEntry!, "content")).toBe(true);
	if (projectedCustom?.type === "custom_message") expect(isColdStowed(projectedCustom, "content")).toBe(true);

	// A model that falls back past the OpenAI remote compaction must receive the shaken (stripped) content.
	const fallbackContext = manager.buildSessionContext({ model: anthropicModel });
	const fallbackAssistant = fallbackContext.messages.find(
		message =>
			message.role === "assistant" &&
			message.content.some(block => block.type === "text" && block.text === "a".repeat(20_000)),
	);
	expect(fallbackAssistant?.role).toBe("assistant");
	if (fallbackAssistant?.role === "assistant") {
		expect(fallbackAssistant.content.some(block => block.type === "thinking")).toBe(false);
	}
	const fallbackCustom = fallbackContext.messages.find(
		message => message.role === "custom" && message.customType === "async-result",
	);
	expect(fallbackCustom?.role).toBe("custom");
	if (fallbackCustom?.role === "custom") {
		expect(Array.isArray(fallbackCustom.content)).toBe(true);
		if (Array.isArray(fallbackCustom.content)) {
			expect(fallbackCustom.content.some(block => block.type === "image")).toBe(false);
			expect(fallbackCustom.content).toEqual([{ type: "text", text: "c".repeat(20_000) }]);
		}
	}

	// Raw journal entries stay stowed with their original un-shaken content intact for transcript/export.
	if (assistantEntry?.type === "message") expect(isColdStowed(assistantEntry.message, "content")).toBe(true);
	expect(isColdStowed(customEntry!, "content")).toBe(true);
	expect(isColdStowed(customEntry!, "details")).toBe(true);
});

it("keeps stowed pre-tail entries unread and tail entries cold when opening /copy and /rewind pickers", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	// Stowed entries strictly before the 600-entry picker tail.
	manager.appendMessage({ role: "user", content: "far old prompt", timestamp: 1 });
	const farOldAssistantId = manager.appendMessage({
		...makeAssistantMessage(),
		content: [
			{ type: "text", text: "f".repeat(20_000) },
			{ type: "toolCall", id: "far-old-call", name: "bash", arguments: { command: "echo far" } },
		],
	});
	const farOldJobId = manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
		toolCallId: "far-old-call",
		toolName: "bash",
		result: { content: [{ type: "text", text: "j".repeat(20_000) }] },
	});
	// Pad beyond RECENT_ENTRIES (600) BEFORE compaction so farOld* sit outside the tail while tailCold* sit inside it.
	for (let index = 0; index < 310; index++) {
		manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: 10 + index * 2 });
		manager.appendMessage({
			...makeAssistantMessage(),
			content: [{ type: "text", text: `reply ${index}` }],
			timestamp: 11 + index * 2,
		});
	}
	const tailColdUserId = manager.appendMessage({ role: "user", content: "u".repeat(20_000), timestamp: 700 });
	const tailColdAssistantId = manager.appendMessage({
		...makeAssistantMessage(),
		content: [{ type: "text", text: "t".repeat(20_000) }],
		timestamp: 701,
	});
	// Place keptId near the end so the 600-entry picker tail contains stowed pre-compaction entries.
	const keptId = manager.appendMessage({ role: "user", content: "kept start", timestamp: 800 });
	manager.appendMessage({
		...makeAssistantMessage(),
		content: [{ type: "text", text: "active reply" }],
		timestamp: 801,
	});
	manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, {
		toolCallId: "live-call",
		toolName: "bash",
		result: { content: [{ type: "text", text: "live-done" }] },
	});
	manager.appendCompaction("summary", undefined, keptId, 1000);

	const farOldAssistant = manager.getEntry(farOldAssistantId);
	const farOldJob = manager.getEntry(farOldJobId);
	const tailColdUser = manager.getEntry(tailColdUserId);
	const tailColdAssistant = manager.getEntry(tailColdAssistantId);
	expect(farOldAssistant?.type).toBe("message");
	expect(tailColdUser?.type).toBe("message");
	expect(tailColdAssistant?.type).toBe("message");
	if (farOldAssistant?.type === "message") expect(isColdStowed(farOldAssistant.message, "content")).toBe(true);
	if (tailColdUser?.type === "message") expect(isColdStowed(tailColdUser.message, "content")).toBe(true);
	if (tailColdAssistant?.type === "message") expect(isColdStowed(tailColdAssistant.message, "content")).toBe(true);
	expect(isColdStowed(farOldJob!, "data")).toBe(true);

	const fakeSession = {
		sessionManager: manager,
		getToolByName: () => undefined,
		hasBuiltInTool: () => false,
		extensionRunner: undefined,
	};
	const disposers: Array<() => void> = [];
	const mountedRoots: Array<readonly UiNode[]> = [];
	let nativeMode = false;
	let replicaBuilds = 0;
	const findByKind = (nodes: readonly UiNode[], kind: string): UiNode | undefined => {
		for (const node of nodes) {
			if (node.kind === kind) return node;
			const nested = findByKind(node.children(), kind);
			if (nested) return nested;
		}
		return undefined;
	};
	const replicaHost = makeReplicaHost();
	const ctx = {
		composer: { setNotice: () => {} },
		shell: {
			focus: () => {},
			native: () => nativeMode,
			nextFrame: () => Promise.resolve(),
			size: () => ({ rows: 40, cols: 120 }),
			overlays: {
				show: (factory: () => unknown) => {
					const dispose = createRoot(d => {
						// Invoke the lazy accessor returned by resolveChildren so picker components actually mount.
						const resolved = resolveChildren(() => factory() as never)();
						mountedRoots.push(resolved);
						return d;
					});
					disposers.push(dispose);
					return { node: mountedRoots.at(-1)?.[0] ?? {}, closed: false, close: () => dispose() };
				},
			},
		},
		createTranscriptReplica: (entries: readonly never[], clipped: boolean) => {
			replicaBuilds++;
			return new TranscriptReplica(replicaHost, entries, clipped);
		},
		session: fakeSession,
		sessionManager: manager,
		viewSession: fakeSession,
		showStatus: () => {},
		render: () => {},
	} as unknown as InteractiveModeContext;

	// Track reads specifically on the pre-tail assistant content and job_result data to prove picker opening stays bounded.
	let farOldAssistantReads = 0;
	if (farOldAssistant?.type === "message") {
		const desc = Object.getOwnPropertyDescriptor(farOldAssistant.message, "content")!;
		Object.defineProperty(farOldAssistant.message, "content", {
			...desc,
			get() {
				farOldAssistantReads++;
				return desc.get!.call(this);
			},
		});
	}

	const controller = new SelectorController(ctx);
	const readSpy = spyOn(fs, "readSync");
	try {
		await controller.showCopySelector();
		await controller.showUserMessageSelector();
		expect(disposers.length).toBe(2);
		expect(mountedRoots[0]!.length).toBeGreaterThan(0);
		expect(mountedRoots[1]!.length).toBeGreaterThan(0);
		// Entries before the 600-entry tail must never be read when opening either picker.
		expect(farOldAssistantReads).toBe(0);
		// Only the two stowed in-tail messages can trigger transient spill reads during open (never pre-tail or job frames).
		const terminalOpenReads = readSpy.mock.calls.length;
		expect(terminalOpenReads).toBeLessThanOrEqual(4);

		// Drive loadEarlier (`a`) on the mounted CopySelector; pre-tail entry is read transiently and stays cold.
		const copyPicker = findByKind(mountedRoots[0]!, "picker");
		expect(copyPicker).toBeDefined();
		const beforeLoadEarlierReads = readSpy.mock.calls.length;
		expect(bubbleKey([copyPicker!], decodeKey("a", { kitty: false, backspaceIsCtrl: false })!)).toBe(true);
		expect(farOldAssistantReads).toBeGreaterThan(0);
		expect(readSpy.mock.calls.length - beforeLoadEarlierReads).toBeLessThanOrEqual(4);

		// Reset read counter and test native Tern RewindSelector (tail open + loadFull via startAt before tail).
		farOldAssistantReads = 0;
		nativeMode = true;
		const beforeNativeOpenReads = readSpy.mock.calls.length;
		await controller.showUserMessageSelector();
		expect(replicaBuilds).toBe(1);
		expect(farOldAssistantReads).toBe(0);
		expect(readSpy.mock.calls.length - beforeNativeOpenReads).toBeLessThanOrEqual(6);

		const beforeLoadFullReads = readSpy.mock.calls.length;
		await controller.showUserMessageSelector({ startAt: farOldAssistantId });
		expect(replicaBuilds).toBeGreaterThanOrEqual(3);
		expect(farOldAssistantReads).toBeGreaterThan(0);
		expect(readSpy.mock.calls.length - beforeLoadFullReads).toBeLessThanOrEqual(12);

		readSpy.mockClear();
		const lookup: JobResultLookup = lazyJobResults(manager.getEntries());
		expect(lookup.get("live-call")?.result.content).toEqual([{ type: "text", text: "live-done" }]);
		expect(readSpy).toHaveBeenCalledTimes(0);
		// Older job frames resolve transiently on demand when older history is opened.
		expect(lookup.get("far-old-call")?.result.content).toEqual([{ type: "text", text: "j".repeat(20_000) }]);
		expect(readSpy).toHaveBeenCalledTimes(1);
	} finally {
		for (const dispose of disposers) dispose();
		readSpy.mockRestore();
	}

	// Both pre-tail and in-tail cold messages stay stowed after terminal/native open, loadEarlier, and loadFull.
	if (farOldAssistant?.type === "message") expect(isColdStowed(farOldAssistant.message, "content")).toBe(true);
	if (tailColdUser?.type === "message") expect(isColdStowed(tailColdUser.message, "content")).toBe(true);
	if (tailColdAssistant?.type === "message") expect(isColdStowed(tailColdAssistant.message, "content")).toBe(true);
	expect(isColdStowed(farOldJob!, "data")).toBe(true);
});

it("keeps stowed entries cold across TreeSelector render, native RewindSelector replica, and detachColdMessage", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const oldUserId = manager.appendMessage({ role: "user", content: "u".repeat(20_000), timestamp: 1 });
	const oldAssistantId = manager.appendMessage({
		...makeAssistantMessage(),
		content: [{ type: "text", text: "a".repeat(20_000) }],
		providerPayload: { type: "openaiResponsesHistory", payload: "p".repeat(10_000) } as never,
	});
	const keptId = manager.appendMessage({ role: "user", content: "active", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("summary", undefined, keptId, 1000);

	const oldUser = manager.getEntry(oldUserId);
	const oldAssistant = manager.getEntry(oldAssistantId);
	expect(oldUser?.type).toBe("message");
	expect(oldAssistant?.type).toBe("message");
	if (oldUser?.type === "message") expect(isColdStowed(oldUser.message, "content")).toBe(true);
	if (oldAssistant?.type === "message") {
		expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
		expect(isColdStowed(oldAssistant.message, "providerPayload")).toBe(true);

		// detachColdMessage must skip stowed providerPayload without invoking its getter.
		let payloadReads = 0;
		const payloadDesc = Object.getOwnPropertyDescriptor(oldAssistant.message, "providerPayload")!;
		Object.defineProperty(oldAssistant.message, "providerPayload", {
			...payloadDesc,
			get() {
				payloadReads++;
				return payloadDesc.get!.call(this);
			},
		});
		const detached = readColdTransiently(() => detachColdMessage(oldAssistant.message));
		expect(payloadReads).toBe(0);
		expect("providerPayload" in detached).toBe(false);
		expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
		expect(isColdStowed(oldAssistant.message, "providerPayload")).toBe(true);
	}

	// Actually mount and evaluate TreeSelector (conversationStep + passes + entryParts + preview).
	let treeNodes: readonly UiNode[] = [];
	const disposeTree = createRoot(dispose => {
		treeNodes = resolveChildren(() =>
			TreeSelector({
				roots: manager.getTree(),
				currentLeafId: manager.getLeafId(),
				terminalHeight: 30,
				onSelect: () => {},
				onCancel: () => {},
			}),
		)();
		return dispose;
	});
	expect(treeNodes.length).toBeGreaterThan(0);
	disposeTree();
	if (oldUser?.type === "message") expect(isColdStowed(oldUser.message, "content")).toBe(true);
	if (oldAssistant?.type === "message") {
		expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
		expect(isColdStowed(oldAssistant.message, "providerPayload")).toBe(true);
	}

	// Actually mount native Tern RewindSelector with a valid TranscriptReplica and real UiNode blocks.
	const branchEntries = manager
		.getBranch()
		.filter(
			(entry): entry is Extract<typeof entry, { type: "message" | "custom_message" }> =>
				entry.type === "message" || entry.type === "custom_message",
		);
	let replayedMessages = 0;
	const replicaHost = makeReplicaHost(() => {
		replayedMessages++;
	});
	let rewindNodes: readonly UiNode[] = [];
	const disposeRewind = createRoot(dispose => {
		rewindNodes = resolveChildren(() =>
			RewindSelector({
				entries: branchEntries,
				replica: (entries, clipped) => new TranscriptReplica(replicaHost, entries, clipped),
				onSelect: () => {},
				onCancel: () => {},
			}),
		)();
		return dispose;
	});
	expect(rewindNodes.length).toBeGreaterThan(0);
	expect(replayedMessages).toBeGreaterThanOrEqual(4);
	disposeRewind();
	if (oldUser?.type === "message") expect(isColdStowed(oldUser.message, "content")).toBe(true);
	if (oldAssistant?.type === "message") {
		expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
		expect(isColdStowed(oldAssistant.message, "providerPayload")).toBe(true);
	}
});

it("keeps pre-compaction payloads cold during planProgressiveShake, shakePlanDelta fallback, and aborted thinking shake", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	manager.appendMessage({ role: "user", content: "old prompt", timestamp: 1 });
	const oldAssistantId = manager.appendMessage({
		...makeAssistantMessage(),
		stopReason: "aborted",
		content: [
			{ type: "thinking", thinking: "t".repeat(12_000) },
			{ type: "text", text: "a".repeat(20_000) },
			{ type: "toolCall", id: "old-call", name: "bash", arguments: { command: "echo hi" } },
		],
	});
	const oldToolResultId = manager.appendMessage(toolResult("old-call", "o".repeat(20_000)));
	const keptId = manager.appendMessage({ role: "user", content: "active prompt", timestamp: 2 });
	manager.appendMessage({
		...makeAssistantMessage(),
		content: [{ type: "toolCall", id: "live-call", name: "bash", arguments: { command: "echo live" } }],
	});
	manager.appendMessage(toolResult("live-call", "r".repeat(10_000)));
	manager.appendCompaction("summary", undefined, keptId, 1000, {
		preserveData: {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [{ type: "compaction", encrypted_content: "enc-payload" }],
				compactionItem: { type: "compaction", encrypted_content: "enc-payload" },
			},
		},
	});

	const oldAssistant = manager.getEntry(oldAssistantId);
	const oldToolResult = manager.getEntry(oldToolResultId);
	expect(oldAssistant?.type).toBe("message");
	expect(oldToolResult?.type).toBe("message");
	if (oldAssistant?.type === "message") expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
	if (oldToolResult?.type === "message") expect(isColdStowed(oldToolResult.message, "content")).toBe(true);

	const tokenizer = new Tokenizer();
	const readSpy = spyOn(fs, "readSync");
	try {
		const plan = planProgressiveShake(manager.getModelBranch(), tokenizer, {
			...AGGRESSIVE_SHAKE_CONFIG,
			keepBoundaryId: keptId,
		});
		expect(plan.tokensBefore).toBeGreaterThan(0);
		expect(readSpy).toHaveBeenCalledTimes(0);
	} finally {
		readSpy.mockRestore();
	}

	// Fallback shake without a readable boundary plans edits over stowed entries; shakePlanDelta must keep them cold.
	const fallbackPlan = readColdTransiently(() =>
		planProgressiveShake(manager.getModelBranch(), tokenizer, {
			...AGGRESSIVE_SHAKE_CONFIG,
			protectTokens: 0,
			keepBoundaryId: undefined,
		}),
	);
	expect(fallbackPlan.items.length).toBeGreaterThan(0);
	const delta = shakePlanDelta(fallbackPlan.items);
	expect(delta.ops.length).toBeGreaterThan(0);
	if (oldAssistant?.type === "message") expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
	if (oldToolResult?.type === "message") expect(isColdStowed(oldToolResult.message, "content")).toBe(true);

	// Aborted pre-compaction assistant and projected clones stay stowed across shake("thinking") and shake("elide").
	const { session } = createTestSession({ sessionManager: manager });
	await session.shake("thinking");
	await session.shake("elide");
	if (oldAssistant?.type === "message") expect(isColdStowed(oldAssistant.message, "content")).toBe(true);
	if (oldToolResult?.type === "message") expect(isColdStowed(oldToolResult.message, "content")).toBe(true);
	const projectedAfterShake = manager.getModelBranch();
	const projectedAssistant = projectedAfterShake.find(entry => entry.id === oldAssistantId);
	const projectedToolResult = projectedAfterShake.find(entry => entry.id === oldToolResultId);
	if (projectedAssistant?.type === "message") expect(isColdStowed(projectedAssistant.message, "content")).toBe(true);
	// If elide replaced the tool result with a short placeholder (< MIN_STOW_CHARS), ColdStore keeps the short string hot
	// while raw oldToolResult stays stowed; if untouched, the projected reference itself stays stowed.
	if (projectedToolResult?.type === "message" && projectedToolResult.message.role === "toolResult") {
		const stowed = isColdStowed(projectedToolResult.message, "content");
		const shortPlaceholder = !stowed && JSON.stringify(projectedToolResult.message.content).length < 2048;
		expect(stowed || shortPlaceholder).toBe(true);
	}
});

it("hydrates pre-context latest mode_change and custom entries when branching to a compacted internal node", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const mode1Id = manager.appendModeChange("plan", { planFilePath: "/p1.md", pad: "m".repeat(5_000) });
	const custom1Id = manager.appendCustomEntry("plugin_state", { state: "v1", pad: "c".repeat(5_000) });
	const kept1Id = manager.appendMessage({ role: "user", content: "kept on internal branch", timestamp: 1 });
	// Place a compaction BEFORE the internal branch point so mode1/custom1 sit before contextStart on its branch.
	const branchPointId = manager.appendCompaction("compaction-1", undefined, kept1Id, 500);
	const kept2Id = manager.appendMessage({ role: "user", content: "after branch point", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	// Supersede mode1 and custom1 on the sole leaf, then compact so mode1 and custom1 are both stowed.
	manager.appendModeChange("plan", { planFilePath: "/p2.md", pad: "n".repeat(5_000) });
	manager.appendCustomEntry("plugin_state", { state: "v2", pad: "d".repeat(5_000) });
	manager.appendCompaction("compaction-2", undefined, kept2Id, 1000);

	expect(isColdStowed(manager.getEntry(mode1Id)!, "data")).toBe(true);
	expect(isColdStowed(manager.getEntry(custom1Id)!, "data")).toBe(true);

	// Branching back to branchPointId has contextStart > 0 (past compaction-1's kept1Id), exercising the backward loop.
	manager.branch(branchPointId);
	expect(isColdStowed(manager.getEntry(mode1Id)!, "data")).toBe(false);
	expect(isColdStowed(manager.getEntry(custom1Id)!, "data")).toBe(false);
	const firstContext = manager.buildSessionContext();
	const secondContext = manager.buildSessionContext();
	expect(firstContext.modeData).toEqual({ planFilePath: "/p1.md", pad: "m".repeat(5_000) });
	expect(secondContext.modeData).toBe(firstContext.modeData);
	const restoredCustom = manager.getEntry(custom1Id);
	expect(restoredCustom?.type).toBe("custom");
	if (restoredCustom?.type === "custom") {
		expect(restoredCustom.data).toEqual({ state: "v1", pad: "c".repeat(5_000) });
	}
});

it("stows superseded compaction preserveData only when no leaf keeps it in context", async () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptAId = manager.appendMessage({ role: "user", content: "kept on branch A", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const firstPreserveData = { marker: "first-archive", blob: "p".repeat(5_000) };
	const firstCompactionId = manager.appendCompaction("compaction A", undefined, keptAId, 1000, {
		preserveData: firstPreserveData,
	});
	const firstEntry = manager.getEntry(firstCompactionId);
	if (firstEntry?.type !== "compaction") throw new Error("missing first compaction");
	expect(isColdStowed(firstEntry, "preserveData")).toBe(false);

	manager.branch(rootId);
	const keptBId = manager.appendMessage({ role: "user", content: "kept on branch B", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	const secondCompactionId = manager.appendCompaction("compaction B", undefined, keptBId, 1000, {
		preserveData: { marker: "second-archive", blob: "q".repeat(5_000) },
	});
	// Branch A still keeps its compaction in context, so its payload stays resident.
	expect(isColdStowed(firstEntry, "preserveData")).toBe(false);
	expect(isColdStowed(manager.getEntry(secondCompactionId)!, "preserveData")).toBe(false);

	manager.branch(firstCompactionId);
	const keptCId = manager.appendMessage({ role: "user", content: "kept on branch C", timestamp: 4 });
	manager.appendMessage(makeAssistantMessage());
	const thirdCompactionId = manager.appendCompaction("compaction C", undefined, keptCId, 1000, {
		preserveData: { marker: "third-archive", blob: "r".repeat(5_000) },
	});
	expect(isColdStowed(firstEntry, "preserveData")).toBe(true);
	expect(isColdStowed(manager.getEntry(thirdCompactionId)!, "preserveData")).toBe(false);

	const rpc = new RpcFrameEncoder().encode({
		type: "response",
		id: "entries",
		command: "get_entries",
		success: true,
		data: { entries: manager.getEntries(), leafId: manager.getLeafId() },
	});
	const rpcFirst = JSON.parse(rpc.trim()).data.entries.find(
		(entry: { id?: string }) => entry.id === firstCompactionId,
	);
	expect(rpcFirst?.preserveData).toEqual(firstPreserveData);
	const treeRpc = new RpcFrameEncoder().encode({
		type: "response",
		id: "tree",
		command: "get_tree",
		success: true,
		data: { tree: manager.getTree(), leafId: manager.getLeafId() },
	});
	expect(treeRpc).toContain("first-archive");
	expect(isColdStowed(firstEntry, "preserveData")).toBe(true);

	const wired = toWireData(manager.getEntries());
	const wiredFirst = wired.find(entry => entry.id === firstCompactionId);
	expect(wiredFirst).not.toBe(firstEntry);
	expect(isColdStowed(firstEntry, "preserveData")).toBe(true);
	if (wiredFirst?.type !== "compaction") throw new Error("missing wired compaction");
	expect(wiredFirst.preserveData).toEqual(firstPreserveData);
	expect(isColdStowed(firstEntry, "preserveData")).toBe(true);

	await manager.rewriteEntries();
	expect(isColdStowed(firstEntry, "preserveData")).toBe(true);

	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("session is not file-backed");
	const reopened = await SessionManager.open(sessionFile, dir.path());
	managers.push(reopened);
	const reopenedFirst = reopened.getEntry(firstCompactionId);
	if (reopenedFirst?.type !== "compaction") throw new Error("missing first compaction after reopen");
	expect(isColdStowed(reopenedFirst, "preserveData")).toBe(true);
	expect(reopenedFirst.preserveData).toEqual(firstPreserveData);

	manager.branch(firstCompactionId);
	expect(isColdStowed(firstEntry, "preserveData")).toBe(false);
	expect(firstEntry.preserveData).toEqual(firstPreserveData);
});

function compactionTestModel(provider: string, api: Model["api"], id: string): Model {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_000,
	} as Model;
}

it("keeps pre-reset compaction preserveData stowed through compaction preparation", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	manager.appendMessage({ role: "user", content: "before reset", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const compactionId = manager.appendCompaction("before reset", undefined, keptId, 1000, {
		preserveData: { marker: "reset-archive", blob: "s".repeat(5_000) },
	});
	manager.appendResetBoundary();
	manager.appendMessage({ role: "user", content: "after reset", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendMessage({ role: "user", content: "next", timestamp: 4 });
	manager.appendMessage(makeAssistantMessage());

	const compaction = manager.getEntry(compactionId);
	if (compaction?.type !== "compaction") throw new Error("missing pre-reset compaction");
	expect(isColdStowed(compaction, "preserveData")).toBe(true);

	const model = compactionTestModel("openai", "openai-responses", "gpt-5");
	const preparation = prepareSessionCompaction(
		manager.getModelBranch(),
		{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
		model,
		new Tokenizer(model),
	);
	expect(preparation).toBeDefined();
	expect(isColdStowed(compaction, "preserveData")).toBe(true);
});

it("keeps an older readable compaction preserveData stowed through compaction preparation", () => {
	using dir = TempDir.createSync("omp-cold-history-");
	const manager = SessionManager.create(dir.path(), dir.path());
	managers.push(manager);

	manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const keptId = manager.appendMessage({ role: "user", content: "kept", timestamp: 2 });
	manager.appendMessage(makeAssistantMessage());
	const firstPreserveData = { marker: "first-archive", blob: "t".repeat(5_000) };
	const firstId = manager.appendCompaction("local summary", undefined, keptId, 1000, {
		preserveData: firstPreserveData,
	});
	const afterId = manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
	manager.appendMessage(makeAssistantMessage());
	manager.appendCompaction("remote summary", undefined, afterId, 2000, {
		preserveData: {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [{ type: "compaction", encrypted_content: "enc-payload" }],
				compactionItem: { type: "compaction", encrypted_content: "enc-payload" },
			},
		},
	});

	const first = manager.getEntry(firstId);
	if (first?.type !== "compaction") throw new Error("missing first compaction");
	expect(isColdStowed(first, "preserveData")).toBe(true);

	const anthropic = compactionTestModel("anthropic", "anthropic-messages", "claude-sonnet-4-5");
	const preparation = prepareSessionCompaction(
		manager.getModelBranch(),
		{ ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
		anthropic,
		new Tokenizer(anthropic),
	);
	expect(isColdStowed(first, "preserveData")).toBe(true);
	expect(preparation?.previousPreserveData).toEqual(firstPreserveData);
});
