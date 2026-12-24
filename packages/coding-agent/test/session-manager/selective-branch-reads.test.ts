import { expect, it, spyOn } from "bun:test";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { movesConversation } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { extractSessionInit, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "../helpers/agent-session-9";
import { makeAssistantMessage } from "./helpers";

const h = useSessionHarness({});

it("refreshes retained metadata and parent changes after repeated branch selections", async () => {
	const manager = SessionManager.inMemory();
	try {
		const first = manager.appendCustomEntry("checkpoint", { revision: 1 });
		const middle = manager.appendCustomEntry("unrelated", {});
		const last = manager.appendCustomEntry("checkpoint", { revision: 2 });
		const select = () =>
			manager.getBranchMatching(metadata => metadata.customType === "checkpoint").map(entry => entry.id);
		expect(select()).toEqual([first, last]);
		expect(select()).toEqual([first, last]);
		const retained = manager.getEntry(middle);
		if (!retained || retained.type !== "custom") throw new Error("Missing custom entry");
		retained.customType = "checkpoint";
		expect(select()).toEqual([first, middle, last]);
		const tail = manager.getEntry(last);
		if (!tail) throw new Error("Missing tail");
		tail.parentId = first;
		expect(select()).toEqual([first, last]);
		expect(select()).toEqual([first, last]);
		manager.branch(middle);
		expect(select()).toEqual([first, middle]);
	} finally {
		await manager.close();
	}
});

it("refreshes retained metadata before a filtered journal read", async () => {
	const manager = SessionManager.inMemory();
	try {
		const first = manager.appendCustomEntry("checkpoint", { revision: 1 });
		const middle = manager.appendCustomEntry("unrelated", {});
		const select = () =>
			Array.from(
				manager.iterateEntries("custom", { matching: metadata => metadata.customType === "checkpoint" }),
				entry => entry.id,
			);
		expect(select()).toEqual([first]);
		const retained = manager.getEntry(middle);
		if (!retained || retained.type !== "custom") throw new Error("Missing custom entry");
		retained.customType = "checkpoint";
		expect(select()).toEqual([first, middle]);
		expect(Array.from(manager.iterateEntries("custom", { newestFirst: true }), entry => entry.id)).toEqual([
			middle,
			first,
		]);
	} finally {
		await manager.close();
	}
});

it("finds the conversation tip of a reopened session as a scan of every entry does", async () => {
	using dir = TempDir.createSync("@conversation-tip-");
	const session = SessionManager.create(dir.path(), dir.path());
	const file = session.getSessionFile();
	if (!file) throw new Error("Expected a session file");
	const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
	const reply = (): AssistantMessage => makeAssistantMessage();
	let asked: string;
	let answered: string;
	try {
		asked = session.appendMessage(user("question"));
		answered = session.appendMessage(reply());
		// An eval-state snapshot is a conversation entry type that does not move the conversation.
		session.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval state", false);
	} finally {
		await session.close();
	}
	const reopened = await SessionManager.open(file, dir.path(), undefined, { suppressBreadcrumb: true });
	try {
		const expectReferenceTip = (step: string) => {
			const branchTip = reopened.getBranch().findLast(movesConversation);
			const newest = reopened.getEntries().findLast(movesConversation);
			const expected = branchTip && branchTip === newest ? branchTip.id : undefined;
			expect({ step, tip: reopened.getConversationTip()?.id }).toEqual({ step, tip: expected });
		};
		expectReferenceTip("reply behind an eval-state snapshot");
		expect(reopened.getConversationTip()?.id).toBe(answered);
		reopened.branch(asked);
		const retried = reopened.appendMessage(reply());
		expectReferenceTip("reply on another branch");
		expect(reopened.getConversationTip()?.id).toBe(retried);
		reopened.branch(answered);
		expectReferenceTip("older branch");
		expect(reopened.getConversationTip()).toBeUndefined();
	} finally {
		await reopened.close();
	}
});

it("reads startup preset, init, and approved plan without decoding unrelated history", async () => {
	using dir = TempDir.createSync("@startup-selective-reads-");
	const createCompactedSession = async (
		populate?: (session: SessionManager) => void,
	): Promise<{ file: string; unrelatedIds: string[]; keptId: string }> => {
		const session = SessionManager.create(dir.path(), dir.path());
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a session file");
		try {
			const firstId = session.appendMessage({
				role: "user",
				content: [{ type: "text", text: "unrelated compacted message 1" }],
				timestamp: 1,
			});
			const secondId = session.appendCustomEntry("unrelated-custom", { payload: "x".repeat(4096) });
			populate?.(session);
			session.appendMessage(makeAssistantMessage());
			const keptId = session.appendMessage({
				role: "user",
				content: [{ type: "text", text: "kept message" }],
				timestamp: 3,
			});
			session.appendCompaction("summary", undefined, keptId, 100);
			await session.flush();
			return { file, unrelatedIds: [firstId, secondId], keptId };
		} finally {
			await session.close();
		}
	};

	const captureDecodedIds = <T>(fn: () => T): { value: T; decodedIds: string[] } => {
		const decodedIds: string[] = [];
		const read = spyOn(sessionLoader, "readPositionedSessionEntry");
		try {
			const value = fn();
			for (const call of read.mock.calls) {
				decodedIds.push(call[1].id);
			}
			return { value, decodedIds };
		} finally {
			read.mockRestore();
		}
	};

	// Session with none of model_preset, session_init, or mode_change.
	const empty = await createCompactedSession();
	const reopenedEmpty = await SessionManager.open(empty.file, dir.path(), undefined, { suppressBreadcrumb: true });
	const emptyGetBranch = spyOn(reopenedEmpty, "getBranch");
	const emptyGetEntries = spyOn(reopenedEmpty, "getEntries");
	try {
		const preset = captureDecodedIds(() => reopenedEmpty.getModelPreset());
		expect(preset.value).toBeUndefined();
		expect(preset.decodedIds).toEqual([]);

		const init = captureDecodedIds(() => extractSessionInit(reopenedEmpty.iterateEntries("session_init")));
		expect(init.value).toBeNull();
		expect(init.decodedIds).toEqual([]);

		const modeChanges = captureDecodedIds(() =>
			Array.from(reopenedEmpty.iterateBranch("mode_change", { newestFirst: true })),
		);
		expect(modeChanges.value).toEqual([]);
		expect(modeChanges.decodedIds).toEqual([]);

		expect(h.create({ sessionManager: reopenedEmpty }).session.getPlanReferencePath()).toBe("local://PLAN.md");
		expect(emptyGetBranch).not.toHaveBeenCalled();
		expect(emptyGetEntries).not.toHaveBeenCalled();
	} finally {
		emptyGetBranch.mockRestore();
		emptyGetEntries.mockRestore();
		await reopenedEmpty.close();
	}

	// Session with preset, session_init, and an approved plan mode_change.
	const populated = await createCompactedSession(session => {
		session.appendModelPreset({ preset: "balanced", roles: { default: "anthropic/claude-sonnet-4-5" } });
		session.appendSessionInit({ systemPrompt: [], task: "worker", tools: [], workPoolYieldItems: [] });
		session.appendModeChange("normal", { approvedPlanFilePath: "local://APPROVED.md" });
	});
	const reopenedPopulated = await SessionManager.open(populated.file, dir.path(), undefined, {
		suppressBreadcrumb: true,
	});
	const popGetBranch = spyOn(reopenedPopulated, "getBranch");
	const popGetEntries = spyOn(reopenedPopulated, "getEntries");
	try {
		const preset = captureDecodedIds(() => reopenedPopulated.getModelPreset());
		expect(preset.value).toEqual({ preset: "balanced", roles: { default: "anthropic/claude-sonnet-4-5" } });
		for (const id of populated.unrelatedIds) expect(preset.decodedIds).not.toContain(id);

		const init = captureDecodedIds(() => extractSessionInit(reopenedPopulated.iterateEntries("session_init")));
		expect(init.value?.workPoolYieldItems).toEqual([]);
		for (const id of populated.unrelatedIds) expect(init.decodedIds).not.toContain(id);

		const modeChanges = captureDecodedIds(() =>
			Array.from(reopenedPopulated.iterateBranch("mode_change", { newestFirst: true })),
		);
		expect(modeChanges.value).toHaveLength(1);
		for (const id of populated.unrelatedIds) expect(modeChanges.decodedIds).not.toContain(id);

		expect(h.create({ sessionManager: reopenedPopulated }).session.getPlanReferencePath()).toBe(
			"local://APPROVED.md",
		);
		expect(popGetBranch).not.toHaveBeenCalled();
		expect(popGetEntries).not.toHaveBeenCalled();

		// Reference check against full scans.
		expect(reopenedPopulated.getModelPreset()).toEqual(preset.value);
		expect(extractSessionInit(reopenedPopulated.getEntries())).toEqual(init.value);
	} finally {
		popGetBranch.mockRestore();
		popGetEntries.mockRestore();
		await reopenedPopulated.close();
	}

	// A newer plan-mode entry stops lookup before an older approved plan.
	let staleModeChangeId = "";
	const pausedPlan = await createCompactedSession(session => {
		staleModeChangeId = session.appendModeChange("normal", { approvedPlanFilePath: "local://STALE.md" });
		session.appendModeChange("plan");
	});
	const reopenedPaused = await SessionManager.open(pausedPlan.file, dir.path(), undefined, {
		suppressBreadcrumb: true,
	});
	const pausedGetBranch = spyOn(reopenedPaused, "getBranch");
	try {
		const stopped = captureDecodedIds(() => {
			for (const entry of reopenedPaused.iterateBranch("mode_change", { newestFirst: true })) {
				if (entry.type === "mode_change" && (entry.mode === "plan" || entry.mode === "plan_paused"))
					return entry.mode;
			}
			return undefined;
		});
		expect(stopped.value).toBe("plan");
		expect(stopped.decodedIds).not.toContain(staleModeChangeId);
		for (const id of pausedPlan.unrelatedIds) expect(stopped.decodedIds).not.toContain(id);

		expect(h.create({ sessionManager: reopenedPaused }).session.getPlanReferencePath()).toBe("local://PLAN.md");
		expect(pausedGetBranch).not.toHaveBeenCalled();
	} finally {
		pausedGetBranch.mockRestore();
		await reopenedPaused.close();
	}
});
