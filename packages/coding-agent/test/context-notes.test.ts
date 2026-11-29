import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema";
import { validateToolCall } from "@oh-my-pi/pi-ai/utils/validation";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	CONTEXT_NOTES_ENTRY_TYPE,
	getContextNotes,
	MAX_CONTEXT_NOTES_BYTES,
} from "@oh-my-pi/pi-coding-agent/session/context-notes";
import type { ContextNotesEntry } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import type { CustomEntry, ResetBoundaryEntry, SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ContextNotesTool, NewContextTool } from "@oh-my-pi/pi-coding-agent/tools/context-notes";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";

const NOW = "2026-09-04T00:00:00.000Z";

const noteEntry = (id: string, parentId: string | null, text: string): CustomEntry<ContextNotesEntry> => ({
	type: "custom",
	customType: CONTEXT_NOTES_ENTRY_TYPE,
	data: { version: 1, text },
	id,
	parentId,
	timestamp: NOW,
});
const resetEntry = (id: string, parentId: string | null): ResetBoundaryEntry => ({
	type: "reset_boundary",
	id,
	parentId,
	timestamp: NOW,
});

function toolSession(
	settings: Settings,
	sessionManager: SessionManager,
	ownerId = sessionManager.getSessionId(),
): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		settings,
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionId: () => ownerId,
		getSessionSpawns: () => null,
		sessionManager,
	};
}

describe("experimental context notes", () => {
	function fixture(manager = SessionManager.inMemory()) {
		const settings = Settings.isolated({ "compaction.experimentalContextManagement": true });
		const tool = ContextNotesTool.createIf(toolSession(settings, manager));
		if (!tool) throw new Error("expected context notes tool");
		return { manager, settings, tool };
	}

	it("accepts an omitted text on the model wire and reads saved notes without modifying the journal", async () => {
		using tempDir = TempDir.createSync("@omp-context-notes-read-");
		const sessionDir = path.join(tempDir.path(), "sessions");
		const { manager, tool } = fixture(SessionManager.create(tempDir.path(), sessionDir));
		try {
			await tool.execute("save", { text: "retain this notebook" });
			const sessionFile = manager.getSessionFile();
			if (!sessionFile) throw new Error("expected persisted session file");
			const before = await Bun.file(sessionFile).text();
			const revision = getContextNotes(manager.getBranch());
			const loaded = await SessionManager.open(sessionFile, sessionDir);
			try {
				expect(getContextNotes(loaded.getBranch())).toEqual(revision);
			} finally {
				await loaded.close();
			}
			const model = buildModel({
				id: "gpt-5.5",
				name: "gpt-5.5",
				api: "openai-codex-responses",
				provider: "openai-codex",
				baseUrl: "https://chatgpt.com/backend-api/codex/responses",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 272000,
				maxTokens: 128000,
			});
			const [wireTool] = convertOpenAICodexResponsesTools([tool], model);
			if (wireTool?.type !== "function") throw new Error("expected function schema");
			expect(isJsonSchemaValueValid(wireTool.parameters, {})).toBe(true);
			expect(isJsonSchemaValueValid(wireTool.parameters, { text: "" })).toBe(true);
			expect(isJsonSchemaValueValid(wireTool.parameters, { text: null })).toBe(false);
			const args = validateToolCall([tool], { type: "toolCall", id: "read", name: tool.name, arguments: {} });
			const read = await tool.execute("read", tool.parameters.assert(args));
			expect(read.content).toEqual([{ type: "text", text: "retain this notebook" }]);
			expect(getContextNotes(manager.getBranch())).toEqual(revision);
			expect(await Bun.file(sessionFile).text()).toBe(before);
			await tool.execute("clear", { text: "" });
			expect(getContextNotes(manager.getBranch())?.text).toBe("");
			expect(getContextNotes(manager.getBranch())?.entryId).not.toBe(revision?.entryId);
			const resumed = await SessionManager.open(sessionFile, sessionDir);
			try {
				expect(getContextNotes(resumed.getBranch())?.text).toBe("");
			} finally {
				await resumed.close();
			}
		} finally {
			await manager.close();
		}
	});

	it("leaves a missing notebook out of the journal; rejects an oversized UTF-8 replacement keeping the revision", async () => {
		const { manager, tool } = fixture();
		await tool.execute("read-missing", {});
		expect(manager.getBranch()).toEqual([]);

		await tool.execute("initial", { text: "keep" });
		// "€" is 3 UTF-8 bytes: one more than fits.
		const oversized = "€".repeat(Math.floor(MAX_CONTEXT_NOTES_BYTES / 3) + 1);
		await expect(tool.execute("overflow", { text: oversized })).rejects.toThrow(
			`${MAX_CONTEXT_NOTES_BYTES} UTF-8 bytes`,
		);
		expect(getContextNotes(manager.getBranch())?.text).toBe("keep");
		expect(manager.getBranch()).toHaveLength(1);
	});

	it("uses only the active branch's latest notebook and hides it after a context reset", () => {
		const shared = noteEntry("base", null, "shared context");
		const branchA: SessionEntry[] = [shared, noteEntry("a", "base", "branch A context")];
		const branchB: SessionEntry[] = [shared, noteEntry("b", "base", "branch B context")];
		const resetBranch: SessionEntry[] = [shared, resetEntry("reset", "base"), noteEntry("after", "reset", "fresh")];

		expect(getContextNotes(branchA)).toEqual({ entryId: "a", text: "branch A context" });
		expect(getContextNotes(branchB)).toEqual({ entryId: "b", text: "branch B context" });
		expect(getContextNotes(resetBranch)).toEqual({ entryId: "after", text: "fresh" });
		expect(getContextNotes([shared, resetEntry("clear", "base")])).toBeUndefined();
	});

	it("does not create tools for disabled or parent-bound sessions", () => {
		const { manager, settings } = fixture();
		const advisorBound = toolSession(settings, manager, "advisor-session");
		expect(ContextNotesTool.createIf(advisorBound)).toBeNull();
		cfgCompactionExperimentalContextManagement.override(settings, false);
		const disabled = toolSession(settings, manager);
		expect(ContextNotesTool.createIf(disabled)).toBeNull();
		expect(NewContextTool.createIf(disabled)).toBeNull();
	});

	it.each(["advance", "diverge", "navigate to descendant", "disable"] as const)(
		"validates a pending note save when the session changes: %s",
		async change => {
			const { manager, settings, tool } = fixture();
			const root = manager.appendCustomEntry("root");
			const child = manager.appendCustomEntry("child");
			if (change === "navigate to descendant") manager.branch(root);
			const disk = Promise.withResolvers<void>();
			const ensure = vi.spyOn(manager, "ensureOnDisk").mockReturnValue(disk.promise);
			try {
				const pending = tool.execute("save", { text: "keep me" });
				await Promise.resolve();
				if (change === "diverge") manager.branch(root);
				if (change === "diverge" || change === "advance") manager.appendCustomEntry("new leaf");
				if (change === "navigate to descendant") manager.branch(child);
				if (change === "disable") cfgCompactionExperimentalContextManagement.override(settings, false);
				disk.resolve();
				if (change === "advance") {
					await pending;
					expect(getContextNotes(manager.getBranch())?.text).toBe("keep me");
				} else {
					await expect(pending).rejects.toThrow(
						change === "disable" ? "Experimental context management is disabled." : "session branch changed",
					);
					expect(getContextNotes(manager.getBranch())).toBeUndefined();
				}
			} finally {
				ensure.mockRestore();
			}
		},
	);
	it("does not append notes when a context reset lands while disk preparation is pending", async () => {
		const sessionManager = SessionManager.inMemory();
		const settings = Settings.isolated({ "compaction.experimentalContextManagement": true });
		const tool = ContextNotesTool.createIf(toolSession(settings, sessionManager));
		if (!tool) throw new Error("expected context notes tool");
		const pendingEnsure = Promise.withResolvers<void>();
		const ensureSpy = vi.spyOn(sessionManager, "ensureOnDisk").mockImplementation(() => pendingEnsure.promise);
		try {
			sessionManager.appendCustomEntry("test_root");
			const pendingWrite = tool.execute("stale-before-clear", { text: "must not persist" });
			await Promise.resolve();
			// /clear appends a reset_boundary after the captured leaf: the leaf stays an ancestor, so only the reset refuses the write.
			sessionManager.appendResetBoundary();
			pendingEnsure.resolve();
			await expect(pendingWrite).rejects.toThrow("session branch changed");
			expect(getContextNotes(sessionManager.getBranch())).toBeUndefined();
		} finally {
			ensureSpy.mockRestore();
		}
	});

	it("saves notes when journal entries land on the resumed branch while the write is pending", async () => {
		using tempDir = TempDir.createSync("@omp-context-notes-resume-growth-");
		const sessionDir = path.join(tempDir.path(), "sessions");
		const sessionManager = SessionManager.create(tempDir.path(), sessionDir);
		const settings = Settings.isolated({ "compaction.experimentalContextManagement": true });
		const tool = ContextNotesTool.createIf(toolSession(settings, sessionManager));
		if (!tool) throw new Error("expected context notes tool");
		const saved = await tool.execute("before-rollover", { text: "notebook before the rollover" });
		if (!saved.details?.entryId) throw new Error("expected a saved notes entry id");
		// A context rollover moves the leaf past the notebook; the session is then resumed.
		sessionManager.appendCompaction("rollover summary", undefined, saved.details.entryId, 0);
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("expected persisted session file");
		await sessionManager.close();

		const resumed = await SessionManager.open(sessionFile, sessionDir);
		try {
			const resumedTool = ContextNotesTool.createIf(toolSession(settings, resumed));
			if (!resumedTool) throw new Error("expected context notes tool on the resumed session");
			const pendingWrite = resumedTool.execute("after-resume", { text: "notebook after the resume" });
			// Tool-event journal entries land on the same branch while the write awaits disk preparation.
			resumed.appendCustomEntry("tool_execution_start");
			await pendingWrite;
			expect(getContextNotes(resumed.getBranch())).toMatchObject({ text: "notebook after the resume" });
		} finally {
			await resumed.close();
		}
	});

});
