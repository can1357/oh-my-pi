import { describe, expect, it } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { SessionMessageEntry } from "@oh-my-pi/pi-agent-core/compaction/entries";
import { DEFAULT_PRUNE_CONFIG, pruneSupersededToolResults } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import { AGGRESSIVE_SHAKE_CONFIG, collectShakeRegions } from "@oh-my-pi/pi-agent-core/compaction/shake";
import type { ProtectedToolContext } from "@oh-my-pi/pi-agent-core/compaction/tool-protection";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createPlanReadMatcher } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-protection";

import { createAssistantMessage } from "../helpers/agent-session-setup";

const tokenizer = new Tokenizer();

const plan = "local://wp-migration.md";
const canonical = "local://PLAN.md";
const matcher = createPlanReadMatcher(() => plan);

function context(path?: string, toolName = "read", paired = true): ProtectedToolContext {
	return {
		toolResult: { role: "toolResult", toolCallId: "c1", toolName, content: [], isError: false, timestamp: 0 },
		toolCall: paired ? { type: "toolCall", id: "c1", name: toolName, arguments: path ? { path } : {} } : undefined,
	};
}

describe("createPlanReadMatcher", () => {
	it.each([canonical, plan, `${canonical}:1-50`, `${canonical}:raw`, "local:/PLAN.md", `${plan}:10-20`])(
		"protects plan artifact %s",
		path => expect(matcher(context(path))).toBe(true),
	);

	it.each(["local://scratch.md", "local://PLAN.md.bak", "src/index.ts", undefined])("allows non-plan read %p", path =>
		expect(matcher(context(path))).toBe(false),
	);

	it("allows a different tool or an unpaired read result", () => {
		expect(matcher(context(canonical, "edit"))).toBe(false);
		expect(matcher(context(canonical, "read", false))).toBe(false);
	});

	it("reflects a mid-session retitle at match time", () => {
		let planPath = "local://PLAN.md";
		const matcher = createPlanReadMatcher(() => planPath);
		expect(matcher(context("local://renamed.md"))).toBe(false);
		planPath = "local://renamed.md";
		expect(matcher(context("local://renamed.md"))).toBe(true);
	});
});

function entry(id: string, message: AssistantMessage | ToolResultMessage): SessionMessageEntry {
	return { type: "message", id, parentId: null, timestamp: "2026-06-03T00:00:00.000Z", message };
}

function readCall(toolCallId: string, path: string): SessionMessageEntry {
	return entry(`assistant-${toolCallId}`, {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path } }],
		stopReason: "toolUse",
	});
}

function readResult(toolCallId: string, text: string): SessionMessageEntry {
	return entry(`result-${toolCallId}`, {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	});
}

function readEntries() {
	const planResult = readResult("plan-read", "plan body that must remain intact ".repeat(40));
	const fileResult = readResult("file-read", "file body eligible for pruning ".repeat(40));
	const entries = [readCall("plan-read", plan), planResult, readCall("file-read", "src/index.ts"), fileResult];
	return { entries, planResult, fileResult };
}

describe("plan-read protection in compaction", () => {
	it("prunes regular reads but keeps the plan read intact", () => {
		const { entries, planResult, fileResult } = readEntries();
		for (const result of [planResult, fileResult]) (result.message as ToolResultMessage).useless = true;

		const result = pruneSupersededToolResults(entries, tokenizer, {
			pruneUseless: true,
			protectedTools: [...DEFAULT_PRUNE_CONFIG.protectedTools, matcher],
			// Treat the whole branch as uncached, as a compaction does.
			cacheColdFromId: entries[0]!.id,
		});

		expect(result.prunedCount).toBe(1);
		expect((planResult.message as ToolResultMessage).prunedAt).toBeUndefined();
		expect(typeof (fileResult.message as ToolResultMessage).prunedAt).toBe("number");
	});

	it("excludes the plan read from shake regions", () => {
		const { entries, fileResult } = readEntries();

		const regions = collectShakeRegions(entries, tokenizer, {
			...AGGRESSIVE_SHAKE_CONFIG,
			protectTokens: 0,
			protectedTools: [...AGGRESSIVE_SHAKE_CONFIG.protectedTools, matcher],
		});

		expect(regions).toHaveLength(1);
		expect(regions[0]?.entry).toBe(fileResult);
	});
});
