import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { Agent, type AgentMessage, type AgentTurnEndContext, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Model, TextContent, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as artifactsModule from "@oh-my-pi/pi-coding-agent/session/artifacts";
import {
	createPruneRollbackSnapshot,
	elideToolResultsInEntries,
	formatPrunedToolResultsArtifact,
	inspectBranchContext,
	PRUNED_IMAGE_PLACEHOLDER,
	type PruneRollbackSnapshot,
	pruneImagesInEntries,
	resolveActiveContextWindow,
	restorePruneRollbackSnapshot,
} from "@oh-my-pi/pi-coding-agent/session/context-prune";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { customMessageEntryMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import type {
	CompactionEntry,
	CustomMessageEntry,
	ResetBoundaryEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionStatsTracker } from "@oh-my-pi/pi-coding-agent/session/session-stats";
import { TempDir } from "@oh-my-pi/pi-utils";
const tokenizer = new Tokenizer();
const NOW = "2026-12-07T00:00:00.000Z";
// Undecodable data: priced at the tokenizer rule's unknown-size cost.
const UNKNOWN_IMAGE_TOKENS = tokenizer.imageTokens(null);

function image(data = "AAAA"): ImageContent {
	return { type: "image", data, mimeType: "image/png" };
}

function messageEntry(id: string, message: SessionMessageEntry["message"]): SessionMessageEntry {
	return { type: "message", id, parentId: null, timestamp: NOW, message };
}

function assistantCalls(id: string, ...calls: Array<{ id: string; name: string; path?: string }>): SessionMessageEntry {
	return messageEntry(id, {
		role: "assistant",
		content: calls.map(call => ({
			type: "toolCall" as const,
			id: call.id,
			name: call.name,
			arguments: call.path === undefined ? {} : { path: call.path },
		})),
		api: "anthropic-messages",
		provider: "anthropic",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 0,
	});
}

function toolResultEntry(
	toolCallId: string,
	toolName: string,
	content: (TextContent | ImageContent)[],
	extra: Partial<ToolResultMessage> = {},
): SessionMessageEntry {
	return messageEntry(`result-${toolCallId}`, {
		role: "toolResult",
		toolCallId,
		toolName,
		content,
		isError: false,
		timestamp: 0,
		...extra,
	});
}

function userEntry(id: string, content: (TextContent | ImageContent)[]): SessionMessageEntry {
	return messageEntry(id, { role: "user", content, timestamp: 0 });
}

function customEntry(
	id: string,
	content: (TextContent | ImageContent)[],
	extra: Partial<CustomMessageEntry> = {},
): CustomMessageEntry {
	return {
		type: "custom_message",
		id,
		parentId: null,
		timestamp: NOW,
		customType: "note",
		content,
		display: true,
		...extra,
	};
}

function toolResultOf(entry: SessionEntry): ToolResultMessage {
	if (entry.type !== "message" || entry.message.role !== "toolResult") throw new Error("expected a tool result entry");
	return entry.message;
}

function userContentOf(entry: SessionEntry): unknown {
	if (entry.type !== "message" || entry.message.role !== "user") throw new Error("expected a user entry");
	return entry.message.content;
}

function snapshotOf(outcome: { snapshot?: PruneRollbackSnapshot }): PruneRollbackSnapshot {
	if (!outcome.snapshot) throw new Error("expected a rollback snapshot");
	return outcome.snapshot;
}

const text = (value: string): TextContent => ({ type: "text", text: value });

describe("inspectBranchContext", () => {
	function branch() {
		const old = userEntry("old", [text("before compaction"), image()]);
		const first = assistantCalls("a1", { id: "c1", name: "read", path: "src/big.ts" });
		const big = toolResultEntry("c1", "read", [text(`line one\n\tline two\r\n${"x".repeat(8_000)}`)]);
		const second = assistantCalls(
			"a2",
			{ id: "c2", name: "read", path: "skill://review/SKILL.md" },
			{ id: "c3", name: "grep" },
			{ id: "c4", name: "bash" },
		);
		const skill = toolResultEntry("c2", "read", [text("skill body ".repeat(2_000))]);
		const grep = toolResultEntry("c3", "grep", [text("match ".repeat(200)), image()]);
		const pruned = toolResultEntry("c4", "bash", [text("[pruned: bash output]")], { prunedAt: 1 });
		const note = customEntry("note", [text("screenshot"), image()]);
		const hidden = customEntry("hidden", [image()], { excludeFromContext: true });
		return [old, first, big, second, skill, grep, pruned, note, hidden];
	}

	it("ranks unprotected tool results after the compaction boundary by text tokens", () => {
		const inspection = inspectBranchContext(branch(), tokenizer, { keepBoundaryId: "a1" });

		expect(inspection.totalMessages).toBe(7);
		// The pre-boundary and excluded-from-context images are not in the prompt.
		expect(inspection.totalImages).toBe(2);
		expect(inspection.totalImageTokens).toBe(2 * UNKNOWN_IMAGE_TOKENS);
		// The skill read is protected; the pruned bash result is listed but not prunable.
		expect(inspection.prunableToolResults).toBe(2);
		expect(inspection.topToolResults.map(item => item.toolCallId)).toEqual(["c1", "c3", "c4"]);
		expect(inspection.topToolResults[1]).toMatchObject({
			entryId: "result-c3",
			toolName: "grep",
			turnIndex: 2,
			imageCount: 1,
			alreadyPruned: false,
		});
		expect(inspection.topToolResults[2].alreadyPruned).toBe(true);
	});

	it("previews the head of a result on one line within 120 characters", () => {
		const [top] = inspectBranchContext(branch(), tokenizer, { keepBoundaryId: "a1" }).topToolResults;

		expect(top.turnIndex).toBe(1);
		expect(top.preview.startsWith("line one line two x")).toBe(true);
		expect(top.preview).not.toMatch(/[\n\r\t]/);
		expect(top.preview.length).toBe(120);
		expect(top.preview.endsWith("…")).toBe(true);
	});

	it("caps the ranking at limit", () => {
		const inspection = inspectBranchContext(branch(), tokenizer, { keepBoundaryId: "a1", limit: 1 });

		expect(inspection.topToolResults.map(item => item.toolCallId)).toEqual(["c1"]);
		expect(inspection.prunableToolResults).toBe(2);
	});
});

describe("pruneImagesInEntries", () => {
	function branch() {
		const old = userEntry("old", [image("old")]);
		const user = userEntry("user", [text("look"), image("u1"), image("u2")]);
		const call = assistantCalls("a1", { id: "c1", name: "read", path: "shot.png" });
		const result = toolResultEntry("c1", "read", [text("png"), image("r1")]);
		const note = customEntry("note", [image("n1")]);
		return { entries: [old, user, call, result, note], old, user, result, note };
	}

	it("replaces all but the newest keepRecent images after the boundary with placeholders", () => {
		const { entries, old, user, result, note } = branch();

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 1, keepBoundaryId: "user" });

		const placeholder = text(PRUNED_IMAGE_PLACEHOLDER);
		expect(outcome.removed).toBe(3);
		expect(outcome.tokensFreed).toBe(3 * (UNKNOWN_IMAGE_TOKENS - tokenizer.countTokens(PRUNED_IMAGE_PLACEHOLDER)));
		expect(userContentOf(user)).toEqual([text("look"), placeholder, placeholder]);
		expect(toolResultOf(result).content).toEqual([text("png"), placeholder]);
		expect(note.content).toEqual([image("n1")]);
		expect(userContentOf(old)).toEqual([image("old")]);
		expect(outcome.snapshot?.entries.map(captured => captured.entry)).toEqual([result, user]);
	});

	it("changes nothing and takes no snapshot when every image is recent", () => {
		const { entries } = branch();
		const before = structuredClone(entries);

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 5 });

		expect(outcome).toEqual({ removed: 0, tokensFreed: 0 });
		expect(entries).toEqual(before);
	});
});

describe("elideToolResultsInEntries", () => {
	const body = (label: string) => `${label} `.repeat(400);

	function branch() {
		const turn1 = assistantCalls(
			"a1",
			{ id: "c1", name: "read", path: "src/a.ts" },
			{ id: "c2", name: "skill" },
			{ id: "c3", name: "grep" },
		);
		const read = toolResultEntry("c1", "read", [text(body("alpha")), image("keep"), text(body("beta"))]);
		const skill = toolResultEntry("c2", "skill", [text(body("skill"))]);
		const small = toolResultEntry("c3", "grep", [text("3 matches")]);
		const turn2 = assistantCalls("a2", { id: "c4", name: "bash" }, { id: "c5", name: "bash" });
		const bash = toolResultEntry("c4", "bash", [text(body("gamma"))]);
		const pruned = toolResultEntry("c5", "bash", [text(body("delta"))], { prunedAt: 1 });
		const turn3 = assistantCalls("a3", { id: "c6", name: "read", path: "src/b.ts" });
		const recent = toolResultEntry("c6", "read", [text(body("epsilon"))]);
		const turn4 = assistantCalls("a4", { id: "c7", name: "read", path: "src/c.ts" });
		const latest = toolResultEntry("c7", "read", [text(body("zeta"))]);
		return {
			entries: [turn1, read, skill, small, turn2, bash, pruned, turn3, recent, turn4, latest],
			read,
			skill,
			bash,
			recent,
			latest,
		};
	}

	it("elides targeted results with an artifact pointer and reports the ids it skipped", () => {
		const { entries, read, skill } = branch();
		const original = `${body("alpha")}\n${body("beta")}`;

		const outcome = elideToolResultsInEntries(entries, tokenizer, {
			toolCallIds: ["c1", "c2", "c3", "c5", "missing"],
			artifactId: "7",
		});

		const placeholder = "[pruned: read output — full output: local://7.log (section 1)]";
		expect(outcome.elided).toBe(1);
		expect(outcome.skippedIds).toEqual(["c2", "c3", "c5", "missing"]);
		// The image block survives; both text blocks collapse into one placeholder.
		expect(toolResultOf(read).content).toEqual([text(placeholder), image("keep")]);
		expect(toolResultOf(read).prunedAt).toBeNumber();
		expect(outcome.tokensFreed).toBe(
			tokenizer.countTokens(original.split("\n")) - tokenizer.countTokens(placeholder),
		);
		expect(outcome.offloadedSections).toEqual([
			{
				section: 1,
				entryId: "result-c1",
				toolCallId: "c1",
				toolName: "read",
				tokens: tokenizer.countTokens(original.split("\n")),
				text: original,
			},
		]);
		expect(toolResultOf(skill).content).toEqual([text(body("skill"))]);
	});

	it("sweeps results of at least minTokens outside the recent turns", () => {
		const { entries, read, bash, recent, latest } = branch();

		const outcome = elideToolResultsInEntries(entries, tokenizer, {
			minTokens: 500,
			keepRecentTurns: 2,
			summary: "  stale\n output  ",
		});

		expect(outcome.offloadedSections.map(section => section.toolCallId)).toEqual(["c1", "c4"]);
		expect(toolResultOf(read).content[0]).toEqual(text("[pruned: stale output]"));
		expect(toolResultOf(bash).content).toEqual([text("[pruned: stale output]")]);
		expect(toolResultOf(recent).content).toEqual([text(body("epsilon"))]);
		expect(toolResultOf(latest).content).toEqual([text(body("zeta"))]);
		expect(outcome.skippedIds).toEqual([]);
	});

	it("leaves results below minTokens and results before the compaction boundary in place", () => {
		const { entries, read, bash } = branch();

		const outcome = elideToolResultsInEntries(entries, tokenizer, {
			toolCallIds: ["c1"],
			minTokens: 100_000,
			keepRecentTurns: 0,
			keepBoundaryId: "a2",
		});

		expect(outcome).toMatchObject({ elided: 0, tokensFreed: 0, skippedIds: ["c1"] });
		expect(outcome.snapshot).toBeUndefined();
		expect(toolResultOf(read).prunedAt).toBeUndefined();
		expect(toolResultOf(bash).prunedAt).toBeUndefined();
	});

	it("numbers placeholders to match the offload artifact's sections", () => {
		const { entries, bash, recent } = branch();

		const outcome = elideToolResultsInEntries(entries, tokenizer, { toolCallIds: ["c4", "c6"], artifactId: "3" });
		const artifact = formatPrunedToolResultsArtifact(outcome.offloadedSections);

		expect(toolResultOf(recent).content).toEqual([
			text("[pruned: read output — full output: local://3.log (section 2)]"),
		]);
		const section2 = artifact.slice(artifact.indexOf("### section 2"));
		expect(section2.startsWith("### section 2 (read c6,")).toBe(true);
		expect(section2).toContain(body("epsilon"));
		expect(artifact.slice(0, artifact.indexOf("### section 2"))).toContain(body("gamma"));
		expect(toolResultOf(bash).content[0]).toEqual(
			text("[pruned: bash output — full output: local://3.log (section 1)]"),
		);
	});
});

describe("restorePruneRollbackSnapshot", () => {
	it("restores elided entries exactly, in place, with fresh token counts", () => {
		const call = assistantCalls("a1", { id: "c1", name: "read", path: "src/a.ts" });
		const result = toolResultEntry("c1", "read", [text("payload ".repeat(500)), image()]);
		const note = customEntry("note", [text("look"), image("n1")]);
		const entries = [call, result, note];
		const before = structuredClone(entries);
		const message = result.message;
		const tokensBefore = tokenizer.countMessage(message);

		const elided = elideToolResultsInEntries(entries, tokenizer, { toolCallIds: ["c1"], artifactId: "1" });
		const pruned = pruneImagesInEntries(entries, tokenizer);
		expect(tokenizer.countMessage(message)).toBeLessThan(tokensBefore);

		// Newest mutation first, as a rollback stack unwinds.
		expect(restorePruneRollbackSnapshot(snapshotOf(pruned))).toBe(2);
		expect(restorePruneRollbackSnapshot(snapshotOf(elided))).toBe(1);

		// structuredClone drops the symbol-keyed estimate-version tag the cache invalidation bumps.
		expect(structuredClone(entries)).toEqual(before);
		expect(result.message).toBe(message);
		expect("prunedAt" in message).toBe(false);
		expect(tokenizer.countMessage(message)).toBe(tokensBefore);
		expect(restorePruneRollbackSnapshot(snapshotOf(elided))).toBe(0);
	});

	it("captures each entry once and isolates the capture from later mutation", () => {
		const note = customEntry("note", [text("original")]);
		const snapshot = createPruneRollbackSnapshot([note, note], "manual");
		note.content = [text("changed")];
		note.excludeFromContext = true;

		expect(snapshot.entries).toHaveLength(1);
		expect(snapshot.description).toBe("manual");
		expect(restorePruneRollbackSnapshot(snapshot)).toBe(1);
		expect(note).toEqual(customEntry("note", [text("original")]));
		expect("excludeFromContext" in note).toBe(false);
	});
});

const SONNET = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const PREFIX_BOUND_CLAUDE: Model = {
	...SONNET,
	thinking: { ...(SONNET.thinking ?? { mode: "anthropic-adaptive" as const, efforts: [] }), prefixBinding: true },
};
const GPT_RESPONSES = getBundledModel("openai", "gpt-5.4")!;

function resetEntry(id = "reset"): ResetBoundaryEntry {
	return { type: "reset_boundary", id, parentId: null, timestamp: NOW };
}

function compactionEntry(id: string, firstKeptEntryId: string, extra: Partial<CompactionEntry> = {}): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: NOW,
		summary: "summary",
		firstKeptEntryId,
		tokensBefore: 10_000,
		...extra,
	};
}

function signedAssistant(id: string, timestamp: number, signature = "sig-1"): SessionMessageEntry {
	return messageEntry(id, {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "reasoning", thinkingSignature: signature },
			{ type: "redactedThinking", data: "opaque" },
			{ type: "text", text: "done" },
		],
		api: SONNET.api,
		provider: SONNET.provider,
		model: SONNET.id,
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	});
}

describe("active-context window boundaries (Fix 1)", () => {
	it("excludes cleared history before reset_boundary from inspect, images, and elide", () => {
		const preCall = assistantCalls("a-old", { id: "c-old", name: "bash" });
		const preResult = toolResultEntry("c-old", "bash", [text("old ".repeat(600)), image("old-img")]);
		const preUser = userEntry("u-old", [text("before clear"), image("u-old-img")]);
		const clear = resetEntry("clear-1");
		const postCall = assistantCalls("a-new", { id: "c-new", name: "read", path: "src/app.ts" });
		const postResult = toolResultEntry("c-new", "read", [text("new ".repeat(600)), image("new-img")]);
		const entries: SessionEntry[] = [preUser, preCall, preResult, clear, postCall, postResult];
		const preBefore = structuredClone([preUser, preCall, preResult]);

		expect(resolveActiveContextWindow(entries).startIndex).toBe(4);
		const inspection = inspectBranchContext(entries, tokenizer);
		expect(inspection.totalMessages).toBe(2);
		expect(inspection.totalImages).toBe(1);
		expect(inspection.topToolResults.map(item => item.toolCallId)).toEqual(["c-new"]);
		expect(inspection.topToolResults[0]?.turnIndex).toBe(1);

		const imgRes = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0 });
		expect(imgRes.removed).toBe(1);

		const elideRes = elideToolResultsInEntries(entries, tokenizer, {
			toolCallIds: ["c-old", "c-new"],
			artifactId: "9",
		});
		expect(elideRes.elided).toBe(1);
		expect(elideRes.skippedIds).toEqual(["c-old"]);
		expect(structuredClone([preUser, preCall, preResult])).toEqual(preBefore);
	});

	it("treats a trailing reset_boundary as an empty active window", () => {
		const preUser = userEntry("u-old", [image("old")]);
		const entries: SessionEntry[] = [preUser, resetEntry("clear-end")];

		expect(resolveActiveContextWindow(entries).startIndex).toBe(2);
		expect(inspectBranchContext(entries, tokenizer)).toEqual({
			totalMessages: 0,
			totalImages: 0,
			totalImageTokens: 0,
			prunableToolResults: 0,
			topToolResults: [],
		});
		expect(pruneImagesInEntries(entries, tokenizer)).toEqual({ removed: 0, tokensFreed: 0 });
		expect(userContentOf(preUser)).toEqual([image("old")]);
	});

	it("honors empty firstKeptEntryId and model-readable OpenAI remote compaction boundaries", () => {
		const preCall = assistantCalls("a1", { id: "c1", name: "bash" });
		const preResult = toolResultEntry("c1", "bash", [text("pre ".repeat(500)), image("pre")]);
		const postCall = assistantCalls("a2", { id: "c2", name: "bash" });
		const postResult = toolResultEntry("c2", "bash", [text("post ".repeat(500))]);

		// Empty firstKeptEntryId must not fall back to index 0.
		const emptyKeptCompaction = compactionEntry("comp-empty", "");
		const withEmptyKept: SessionEntry[] = [preCall, preResult, emptyKeptCompaction, postCall, postResult];
		expect(resolveActiveContextWindow(withEmptyKept).startIndex).toBe(3);
		expect(inspectBranchContext(withEmptyKept, tokenizer).topToolResults.map(r => r.toolCallId)).toEqual(["c2"]);

		// OpenAI remote compaction hides pre-compaction entries for OpenAI, but re-expands for Anthropic.
		const remoteCompaction = compactionEntry("comp-remote", "a1", {
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
		});
		const withRemote: SessionEntry[] = [preCall, preResult, remoteCompaction, postCall, postResult];
		expect(resolveActiveContextWindow(withRemote, { model: GPT_RESPONSES }).startIndex).toBe(3);
		expect(
			inspectBranchContext(withRemote, tokenizer, { model: GPT_RESPONSES }).topToolResults.map(r => r.toolCallId),
		).toEqual(["c2"]);
		expect(resolveActiveContextWindow(withRemote, { model: SONNET }).startIndex).toBe(0);
		expect(
			inspectBranchContext(withRemote, tokenizer, { model: SONNET })
				.topToolResults.map(r => r.toolCallId)
				.sort(),
		).toEqual(["c1", "c2"]);
	});
});

describe("provider-aware image visitor & protectedTools (Fixes 4 & 5)", () => {
	it("inspects and prunes content, fileMention, and bashExecution consistently while excluding native Responses computer screenshots", () => {
		const u = userEntry("u1", [text("hi"), image("u-img")]);
		const mention = messageEntry("fm1", {
			role: "fileMention",
			files: [
				{ path: "notes.md", content: "text" },
				{ path: "shot.png", content: "", image: image("fm-img") },
			],
			timestamp: 10,
		});
		const bashExec = messageEntry("be1", {
			role: "bashExecution",
			command: "plot",
			output: "ok",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			images: [image("bash-1"), image("bash-2")],
			timestamp: 20,
		});
		const call = assistantCalls("a1", { id: "c-comp", name: "computer" });
		const compResult = toolResultEntry("c-comp", "computer", [text("screen"), image("mirror")], {
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: "data:image/png;base64,AAAA" },
				acknowledgedSafetyChecks: [],
			},
		});
		const entries: SessionEntry[] = [u, mention, bashExec, call, compResult];

		// On Responses wire, native computer screenshots are excluded so successful computer actions
		// are never degraded into synthetic failures: u(1) + fileMention(1) + bash(2) = 4.
		const inspected = inspectBranchContext(entries, tokenizer, { model: GPT_RESPONSES });
		expect(inspected.totalImages).toBe(4);
		expect(inspected.topToolResults[0]?.imageCount).toBe(0);

		// Keeping the 1 newest image keeps bash-2, pruning u, fileMention, and bash-1.
		const pruned = pruneImagesInEntries(entries, tokenizer, { keepRecent: 1, model: GPT_RESPONSES });
		expect(pruned.removed).toBe(3);
		expect(userContentOf(u)).toEqual([text("hi"), text(PRUNED_IMAGE_PLACEHOLDER)]);
		if (mention.message.role !== "fileMention") throw new Error("expected fileMention");
		expect(mention.message.files[1]?.image).toBeUndefined();
		expect(mention.message.files[1]?.content).toBe(PRUNED_IMAGE_PLACEHOLDER);
		if (bashExec.message.role !== "bashExecution") throw new Error("expected bashExecution");
		expect(bashExec.message.images).toEqual([image("bash-2")]);

		// Pruning all remaining images (keepRecent: 0) leaves native Responses computer metadata and content intact.
		const prunedRest = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0, model: GPT_RESPONSES });
		expect(prunedRest.removed).toBe(1);
		expect(bashExec.message.images).toBeUndefined();
		expect(toolResultOf(compResult).providerMetadata?.type).toBe("computer");
		expect(toolResultOf(compResult).content).toEqual([text("screen"), image("mirror")]);
		expect(inspectBranchContext(entries, tokenizer, { model: GPT_RESPONSES }).totalImages).toBe(0);
	});

	it("prunes content images of computer tool results on non-Responses models while leaving providerMetadata untouched", () => {
		const call = assistantCalls("a1", { id: "c-comp", name: "computer" });
		const textOnlyComp = toolResultEntry("c-comp", "computer", [text("clicked")], {
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: "data:image/png;base64,AAAA" },
				acknowledgedSafetyChecks: [],
			},
		});
		expect(inspectBranchContext([call, textOnlyComp], tokenizer, { model: SONNET }).totalImages).toBe(0);
		expect(pruneImagesInEntries([call, textOnlyComp], tokenizer, { model: SONNET })).toEqual({
			removed: 0,
			tokensFreed: 0,
		});
		expect(toolResultOf(textOnlyComp).providerMetadata?.type).toBe("computer");

		const contentImgComp = toolResultEntry("c-comp", "computer", [text("screen"), image("mirror")], {
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", image_url: "data:image/png;base64,AAAA" },
				acknowledgedSafetyChecks: [],
			},
		});
		expect(inspectBranchContext([call, contentImgComp], tokenizer, { model: SONNET }).totalImages).toBe(1);
		expect(pruneImagesInEntries([call, contentImgComp], tokenizer, { model: SONNET }).removed).toBe(1);
		expect(toolResultOf(contentImgComp).content).toEqual([text("screen"), text(PRUNED_IMAGE_PLACEHOLDER)]);
		expect(toolResultOf(contentImgComp).providerMetadata?.type).toBe("computer");
	});

	it("skips protected tool results such as skill image reads in pruneImagesInEntries", () => {
		const call = assistantCalls(
			"a1",
			{ id: "c-skill", name: "read", path: "skill://review/diagram.png" },
			{ id: "c-normal", name: "read", path: "src/screenshot.png" },
		);
		const skillImg = toolResultEntry("c-skill", "read", [text("diagram"), image("skill-png")]);
		const normalImg = toolResultEntry("c-normal", "read", [text("shot"), image("normal-png")]);
		const entries: SessionEntry[] = [call, skillImg, normalImg];

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0 });
		expect(outcome.removed).toBe(1);
		expect(toolResultOf(skillImg).content).toEqual([text("diagram"), image("skill-png")]);
		expect(toolResultOf(normalImg).content).toEqual([text("shot"), text(PRUNED_IMAGE_PLACEHOLDER)]);
	});
});

describe("prefix-bound thinking invalidation on image prune (Fix 6)", () => {
	it("marks user.historyRewriteAt before signed thinking and restores it on rollback", () => {
		const u = userEntry("u1", [text("inspect"), image("shot")]);
		const a = signedAssistant("a1", 5_000, "sig-a1");
		const entries: SessionEntry[] = [u, a];

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0, model: PREFIX_BOUND_CLAUDE });
		expect(outcome.removed).toBe(1);
		if (u.message.role !== "user") throw new Error("expected user");
		expect(u.message.historyRewriteAt).toBeGreaterThanOrEqual(5_000);

		// Verify transformMessages strips prefix-bound signed/redacted thinking after the rewrite marker.
		const transformed = transformMessages(
			convertToLlm([u.message, a.message], PREFIX_BOUND_CLAUDE),
			PREFIX_BOUND_CLAUDE,
		);
		const assistantAfter = transformed.find((m): m is AssistantMessage => m.role === "assistant");
		expect(assistantAfter?.content.some(b => b.type === "redactedThinking")).toBe(false);
		expect(assistantAfter?.content.some(b => b.type === "thinking" && b.thinkingSignature !== undefined)).toBe(false);

		// Rollback removes historyRewriteAt and restores original image so signed thinking replays again.
		restorePruneRollbackSnapshot(snapshotOf(outcome));
		expect(u.message.historyRewriteAt).toBeUndefined();
		expect(userContentOf(u)).toEqual([text("inspect"), image("shot")]);
		const restoredTransformed = transformMessages(
			convertToLlm([u.message, a.message], PREFIX_BOUND_CLAUDE),
			PREFIX_BOUND_CLAUDE,
		);
		const assistantRestored = restoredTransformed.find((m): m is AssistantMessage => m.role === "assistant");
		expect(assistantRestored?.content.some(b => b.type === "thinking" && b.thinkingSignature === "sig-a1")).toBe(
			true,
		);
	});

	it("preserves persisted signed thinking when a session starts with an image-bearing custom /skill entry", () => {
		const skill = customEntry("skill-1", [text("review this"), image("diagram")], {
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			attribution: "user",
			details: { name: "review", location: "skill://review/SKILL.md" },
		});
		const a = signedAssistant("a1", 2_000, "sig-skill");
		const assistantBefore = structuredClone(a);
		const entries: SessionEntry[] = [skill, a];

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0, model: PREFIX_BOUND_CLAUDE });
		expect(outcome.removed).toBe(1);
		// Persisted assistant entry on disk must remain completely untouched.
		expect(structuredClone(a)).toEqual(assistantBefore);

		// Rebuilt LLM context honors the custom entry's historyRewriteAt and strips bound thinking in flight.
		const skillMsg = customMessageEntryMessage(skill)!;
		const transformed = transformMessages(
			convertToLlm([skillMsg, a.message], PREFIX_BOUND_CLAUDE),
			PREFIX_BOUND_CLAUDE,
		);
		const assistantAfter = transformed.find((m): m is AssistantMessage => m.role === "assistant");
		expect(assistantAfter?.content.some(b => b.type === "redactedThinking")).toBe(false);
		expect(assistantAfter?.content.some(b => b.type === "thinking" && b.thinkingSignature !== undefined)).toBe(false);

		// Rollback restores custom_message details and content so signed thinking replays again.
		restorePruneRollbackSnapshot(snapshotOf(outcome));
		expect(skill.content).toEqual([text("review this"), image("diagram")]);
		expect(skill.details).toEqual({ name: "review", location: "skill://review/SKILL.md" });
		const restoredTransformed = transformMessages(
			convertToLlm([customMessageEntryMessage(skill)!, a.message], PREFIX_BOUND_CLAUDE),
			PREFIX_BOUND_CLAUDE,
		);
		const assistantRestored = restoredTransformed.find((m): m is AssistantMessage => m.role === "assistant");
		expect(assistantRestored?.content.some(b => b.type === "thinking" && b.thinkingSignature === "sig-skill")).toBe(
			true,
		);
	});

	it("records historyRewriteAt on fileMention itself without mutating persisted assistant entries", () => {
		const mention = messageEntry("fm1", {
			role: "fileMention",
			files: [{ path: "ui.png", content: "", image: image("ui") }],
			timestamp: 100,
		});
		const a = signedAssistant("a1", 2_000, "sig-fm");
		const assistantBefore = structuredClone(a);
		const entries: SessionEntry[] = [mention, a];

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0, model: PREFIX_BOUND_CLAUDE });
		expect(structuredClone(a)).toEqual(assistantBefore);

		const transformed = transformMessages(
			convertToLlm([mention.message, a.message], PREFIX_BOUND_CLAUDE),
			PREFIX_BOUND_CLAUDE,
		);
		const assistantAfter = transformed.find((m): m is AssistantMessage => m.role === "assistant");
		expect(assistantAfter?.content.some(b => b.type === "thinking" && b.thinkingSignature !== undefined)).toBe(false);

		restorePruneRollbackSnapshot(snapshotOf(outcome));
		if (mention.message.role !== "fileMention") throw new Error("expected fileMention");
		expect(mention.message.files[0]?.image).toEqual(image("ui"));
		expect("historyRewriteAt" in mention.message).toBe(false);
	});

	it("invalidates later signed thinking on toolResult image prune without stamping prunedAt so text stays elidable", () => {
		const u = userEntry("u1", [text("start")]);
		const a1 = signedAssistant("a1", 1_000, "sig-early");
		const call = assistantCalls("a2", { id: "c1", name: "read", path: "shot.png" });
		const bulkyText = "verbose tool log ".repeat(400);
		const tr = toolResultEntry("c1", "read", [text(bulkyText), image("later")]);
		const a3 = signedAssistant("a3", 3_000, "sig-late");
		const entries: SessionEntry[] = [u, a1, call, tr, a3];

		const outcome = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0, model: PREFIX_BOUND_CLAUDE });
		// prunedAt stays unset so inspect/elide/shake still see bulky text as eligible.
		expect(toolResultOf(tr).prunedAt).toBeUndefined();
		if (u.message.role !== "user") throw new Error("expected user");
		expect(u.message.historyRewriteAt).toBeUndefined();

		const inspected = inspectBranchContext(entries, tokenizer, { model: PREFIX_BOUND_CLAUDE });
		expect(inspected.prunableToolResults).toBe(1);
		expect(inspected.topToolResults[0]).toMatchObject({ toolCallId: "c1", alreadyPruned: false });

		// Prefix-bound transformMessages preserves earlier a1 and invalidates later a3.
		const transformed = transformMessages(
			convertToLlm([u.message, a1.message, call.message, tr.message, a3.message], PREFIX_BOUND_CLAUDE),
			PREFIX_BOUND_CLAUDE,
		);
		const assistants = transformed.filter((m): m is AssistantMessage => m.role === "assistant");
		expect(assistants[0]?.content.some(b => b.type === "thinking" && b.thinkingSignature === "sig-early")).toBe(true);
		expect(assistants[2]?.content.some(b => b.type === "thinking" && b.thinkingSignature !== undefined)).toBe(false);

		// Text of c1 can still be elided afterwards!
		const elided = elideToolResultsInEntries(entries, tokenizer, {
			toolCallIds: ["c1"],
			artifactId: "12",
			model: PREFIX_BOUND_CLAUDE,
		});
		expect(elided.elided).toBe(1);
		expect(toolResultOf(tr).prunedAt).toBeNumber();

		// Unwinding both snapshots in reverse restores everything cleanly.
		restorePruneRollbackSnapshot(snapshotOf(elided));
		expect(toolResultOf(tr).prunedAt).toBeUndefined();
		restorePruneRollbackSnapshot(snapshotOf(outcome));
		expect("historyRewriteAt" in tr.message).toBe(false);
		expect(toolResultOf(tr).content).toEqual([text(bulkyText), image("later")]);
	});
});

describe("SessionMaintenance surgical prune, rollback stack, artifact safety, anchor, and live-sync (Fixes 1-3, 5, 7, 8)", () => {
	const ANCHOR_USAGE: Usage = {
		input: 25_000,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 25_100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

	const temps: TempDir[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		while (temps.length > 0) {
			try {
				await temps.pop()?.remove();
			} catch {}
		}
	});

	function createHarness(options: { persistResult?: () => boolean; model?: Model } = {}) {
		const tempDir = TempDir.createSync("@pi-context-prune-");
		temps.push(tempDir);
		const model = options.model ?? SONNET;
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const settings = Settings.isolated({ "compaction.enabled": true, "compaction.autoContinue": false });
		const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
		const stats = new SessionStatsTracker({
			session: { settings, systemPrompt: ["Test"] },
			sessionManager,
			agent,
			model: () => model,
			modelRegistry: {} as unknown as ModelRegistry,
		});
		let persistCalls = 0;
		let advisorResets = 0;
		let codexCloses = 0;
		const host = {
			agent,
			settings,
			sessionManager,
			model: () => model,
			messages: () => agent.state.messages,
			isDisposed: () => false,
			nonMessageTokenSource: () => ({}),
			buildDisplaySessionContext: (targetModel: Model = model) =>
				sessionManager.buildSessionContext({ model: targetModel }),
			replaceMessagesFromSessionContext: (messages: AgentMessage[]) => {
				agent.replaceMessages(messages);
			},
			resetAdvisorRuntimes: () => {
				advisorResets++;
			},
			closeCodexProviderSessionsForHistoryRewrite: () => {
				codexCloses++;
			},
			recordAnchoredHistoryRewrite: (tokensRemoved: number) => {
				stats.recordAnchoredHistoryRewrite(tokensRemoved);
			},
			getContextUsage: (opts?: { contextWindow?: number }) => stats.getContextUsage(opts),
			getContextBreakdown: (opts?: { contextWindow?: number; pendingMessages?: AgentMessage[] }) =>
				stats.getContextBreakdown(opts),
			persistTurnMessagesForMidRunCompaction: async () => {
				persistCalls++;
				return options.persistResult ? options.persistResult() : true;
			},
			planReferencePath: () => "local://PLAN.md",
		} as unknown as SessionMaintenanceHost;
		const maintenance = new SessionMaintenance(host);
		const syncAgent = () => {
			agent.replaceMessages(sessionManager.buildSessionContext({ model }).messages);
		};
		return {
			tempDir,
			sessionManager,
			agent,
			stats,
			maintenance,
			syncAgent,
			counts: () => ({ persistCalls, advisorResets, codexCloses }),
		};
	}

	function appendAnchoredTurn(
		sessionManager: SessionManager,
		toolCallId: string,
		toolName: string,
		content: (TextContent | ImageContent)[],
		args: Record<string, unknown> = {},
	) {
		sessionManager.appendMessage({ role: "user", content: [text("run")], timestamp: 1_000 });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: args }],
			api: SONNET.api,
			provider: SONNET.provider,
			model: SONNET.id,
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2_000,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName,
			content,
			isError: false,
			timestamp: 3_000,
		});
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: SONNET.api,
			provider: SONNET.provider,
			model: SONNET.id,
			usage: ANCHOR_USAGE,
			stopReason: "stop",
			timestamp: 4_000,
		});
	}

	it("aborts elideToolResults cleanly without rewriteEntries when artifact allocation or write fails (Fix 2)", async () => {
		const { sessionManager, maintenance, syncAgent } = createHarness();
		const originalBody = "payload ".repeat(600);
		appendAnchoredTurn(sessionManager, "c1", "bash", [text(originalBody)]);
		syncAgent();

		const rewriteSpy = vi.spyOn(sessionManager, "rewriteEntries");

		// Case 1: allocateArtifactPath throws
		const allocSpy = vi.spyOn(sessionManager, "allocateArtifactPath").mockRejectedValueOnce(new Error("disk full"));
		await expect(maintenance.elideToolResults({ toolCallIds: ["c1"] })).rejects.toThrow(/recovery artifact/i);
		expect(rewriteSpy).not.toHaveBeenCalled();
		expect(maintenance.hasPendingPruneRollback()).toBe(false);
		allocSpy.mockRestore();

		// Case 2: writeArtifact fails after reservation -> restores mutated entry and deletes reservation
		let reservedPath = "";
		const realAlloc = sessionManager.allocateArtifactPath.bind(sessionManager);
		vi.spyOn(sessionManager, "allocateArtifactPath").mockImplementationOnce(async () => {
			const res = await realAlloc();
			reservedPath = res.path ?? "";
			return res;
		});
		vi.spyOn(artifactsModule, "writeArtifact").mockRejectedValueOnce(new Error("ENOSPC"));

		await expect(maintenance.elideToolResults({ toolCallIds: ["c1"] })).rejects.toThrow(/recovery artifact/i);
		expect(rewriteSpy).not.toHaveBeenCalled();
		expect(maintenance.hasPendingPruneRollback()).toBe(false);
		expect(reservedPath.length).toBeGreaterThan(0);
		expect(fs.existsSync(reservedPath)).toBe(false);
		const toolResEntry = sessionManager
			.getBranch()
			.find(e => e.type === "message" && e.message.role === "toolResult");
		expect(toolResEntry && toolResultOf(toolResEntry).content).toEqual([text(originalBody)]);
		expect(toolResEntry && toolResultOf(toolResEntry).prunedAt).toBeUndefined();
	});

	it("requires a recovery artifact in shakeContext and respects reset_boundary (Fixes 1 & 2)", async () => {
		const { sessionManager, maintenance, syncAgent } = createHarness();
		appendAnchoredTurn(sessionManager, "c-pre", "bash", [text("pre-reset ".repeat(2_000))]);
		// Append enough recent tail so shake would normally elide c-pre if not reset.
		sessionManager.appendMessage({ role: "user", content: [text("tail ".repeat(2_000))], timestamp: 5_000 });
		sessionManager.appendResetBoundary();
		sessionManager.appendMessage({ role: "user", content: [text("fresh")], timestamp: 6_000 });
		syncAgent();

		// Pre-reset entry must never be shaken.
		const emptyShake = await maintenance.shakeContext();
		expect(emptyShake).toEqual({ toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
		const preResult = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
		expect(preResult && toolResultOf(preResult).prunedAt).toBeUndefined();

		// Post-reset heavy tool result with failing artifact allocation must fail closed.
		appendAnchoredTurn(sessionManager, "c-post", "bash", [text("post-reset ".repeat(2_000))]);
		sessionManager.appendMessage({ role: "user", content: [text("recent ".repeat(4_000))], timestamp: 7_000 });
		syncAgent();
		vi.spyOn(sessionManager, "allocateArtifactPath").mockRejectedValueOnce(new Error("no space"));
		await expect(maintenance.shakeContext()).rejects.toThrow(/recovery artifact/i);
	});

	it("accumulates multiple prunes, supports sequence-based ack, updates usage anchors, and rolls back cleanly (Fixes 3 & 8)", async () => {
		const { sessionManager, maintenance, stats, syncAgent } = createHarness();
		const originalBody = "verbose output ".repeat(500);
		appendAnchoredTurn(sessionManager, "c1", "bash", [text(originalBody), image("img-1")]);
		syncAgent();
		const usageBefore = stats.getContextUsage()?.tokens ?? 0;
		expect(usageBefore).toBe(25_000);
		expect(maintenance.hasPendingPruneRollback()).toBe(false);
		expect(maintenance.getPruneSequence()).toBe(0);

		// Prune 1: elide text of c1 (anchored)
		const elided = await maintenance.elideToolResults({ toolCallIds: ["c1"] });
		const seq1 = maintenance.getPruneSequence();
		expect(elided.elided).toBe(1);
		expect(seq1).toBe(1);
		expect(maintenance.hasPendingPruneRollback()).toBe(true);
		const usageAfterElide = stats.getContextUsage()?.tokens ?? 0;
		expect(usageAfterElide).toBe(usageBefore - elided.tokensFreed);

		// Prune 2: prune image on c1 (anchored)
		const prunedImg = await maintenance.pruneImages({ keepRecent: 0 });
		const seq2 = maintenance.getPruneSequence();
		expect(prunedImg.removed).toBe(1);
		expect(seq2).toBe(2);
		const usageAfterBoth = stats.getContextUsage()?.tokens ?? 0;
		expect(usageAfterBoth).toBe(usageAfterElide - prunedImg.tokensFreed);

		// Rollback unwinds BOTH mutations in reverse order with a single rewriteEntries call.
		const rewriteSpy = vi.spyOn(sessionManager, "rewriteEntries");
		const reverted = await maintenance.rollbackPendingPrune("provider-400");
		expect(reverted).toBe(true);
		expect(rewriteSpy).toHaveBeenCalledTimes(1);
		expect(maintenance.hasPendingPruneRollback()).toBe(false);
		expect(stats.getContextUsage()?.tokens).toBe(usageBefore);
		const anchor = sessionManager
			.getBranch()
			.findLast((e): e is SessionMessageEntry => e.type === "message" && e.message.role === "assistant");
		expect(anchor?.message.role === "assistant" && anchor.message.contextSnapshot).toBeUndefined();
		const tr = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
		expect(tr && toolResultOf(tr).content).toEqual([text(originalBody), image("img-1")]);
		expect(tr && toolResultOf(tr).prunedAt).toBeUndefined();
	});

	it("clears only rollbacks at or before the acknowledged sequence (Fix 3)", async () => {
		const { sessionManager, maintenance, syncAgent } = createHarness();
		const originalBody = "verbose output ".repeat(500);
		appendAnchoredTurn(sessionManager, "c1", "bash", [text(originalBody), image("img-1")]);
		syncAgent();

		await maintenance.elideToolResults({ toolCallIds: ["c1"] });
		const seqBeforeRequest = maintenance.getPruneSequence();

		// Second prune arrives after the previous request was captured.
		await maintenance.pruneImages({ keepRecent: 0 });
		expect(maintenance.getPruneSequence()).toBe(seqBeforeRequest + 1);

		// Acknowledge only seqBeforeRequest: second prune rollback must remain pending.
		maintenance.acknowledgePruneAccepted(seqBeforeRequest);
		expect(maintenance.hasPendingPruneRollback()).toBe(true);

		// Rolling back reverts ONLY the image prune, leaving the accepted text elision intact.
		expect(await maintenance.rollbackPendingPrune("provider-400")).toBe(true);
		expect(maintenance.hasPendingPruneRollback()).toBe(false);
		const tr = sessionManager.getBranch().find(e => e.type === "message" && e.message.role === "toolResult");
		expect(tr && toolResultOf(tr).prunedAt).toBeNumber();
		expect(tr && toolResultOf(tr).content.some(b => b.type === "image")).toBe(true);
	});

	it("honors protectedTools in SessionMaintenance.pruneImages (Fix 5)", async () => {
		const { sessionManager, maintenance, syncAgent } = createHarness();
		appendAnchoredTurn(sessionManager, "c-skill", "read", [text("diagram"), image("skill-diagram")], {
			path: "skill://docs/diagram.png",
		});
		appendAnchoredTurn(sessionManager, "c-user", "read", [text("shot"), image("user-shot")], {
			path: "src/shot.png",
		});
		syncAgent();

		const res = await maintenance.pruneImages({ keepRecent: 0 });
		expect(res.removed).toBe(1);
		const results = sessionManager
			.getBranch()
			.filter((e): e is SessionMessageEntry => e.type === "message" && e.message.role === "toolResult");
		expect(toolResultOf(results[0]!).content).toEqual([text("diagram"), image("skill-diagram")]);
		expect(toolResultOf(results[1]!).content).toEqual([text("shot"), text(PRUNED_IMAGE_PLACEHOLDER)]);
	});

	it("leaves activeMessages intact and retries when mid-run persistence barrier returns false (Fix 7)", async () => {
		let allowPersist = false;
		const { sessionManager, maintenance, syncAgent, counts } = createHarness({
			persistResult: () => allowPersist,
		});
		appendAnchoredTurn(sessionManager, "c1", "bash", [text("output ".repeat(500)), image("img-1")]);
		syncAgent();

		// Arm #pendingLiveContextSync via pruneImages.
		await maintenance.pruneImages({ keepRecent: 0 });

		const unpairedAssistant: AgentMessage = {
			role: "assistant",
			content: [{ type: "text", text: "in-flight unpersisted turn" }],
			api: SONNET.api,
			provider: SONNET.provider,
			model: SONNET.id,
			usage: ANCHOR_USAGE,
			stopReason: "stop",
			timestamp: 9_000,
		};
		const activeMessages: AgentMessage[] = [...sessionManager.buildSessionContext().messages, unpairedAssistant];
		const turnContext: AgentTurnEndContext = {
			message: unpairedAssistant,
			toolResults: [],
			willContinue: false,
		};

		// Barrier returns false: activeMessages must NOT be truncated and sync must remain armed.
		await maintenance.maintainContextMidRun(activeMessages, undefined, turnContext);
		expect(counts().persistCalls).toBe(1);
		expect(activeMessages.at(-1)).toBe(unpairedAssistant);

		// Next safe boundary where persistence succeeds: sync runs and updates activeMessages.
		allowPersist = true;
		await maintenance.maintainContextMidRun(activeMessages, undefined, turnContext);
		expect(counts().persistCalls).toBe(2);
		expect(activeMessages.at(-1)).not.toBe(unpairedAssistant);
		expect(activeMessages).toEqual(sessionManager.buildSessionContext({ model: SONNET }).messages);
	});

	it("credits re-expanded pre-compaction savings against Claude's usage anchor after unreadable OpenAI remote compaction (Finding 4)", async () => {
		const { sessionManager, maintenance, stats, syncAgent } = createHarness({ model: SONNET });
		const originalBody = "pre-remote-compaction output ".repeat(500);
		// Pre-compaction turn with bulky tool result + image.
		sessionManager.appendMessage({ role: "user", content: [text("run")], timestamp: 1_000 });
		const firstId = sessionManager.getBranch()[0]!.id;
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "c-pre", name: "bash", arguments: {} }],
			api: SONNET.api,
			provider: SONNET.provider,
			model: SONNET.id,
			usage: {
				input: 100,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 110,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 2_000,
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "c-pre",
			toolName: "bash",
			content: [text(originalBody), image("pre-img")],
			isError: false,
			timestamp: 3_000,
		});
		// OpenAI remote compaction that SONNET cannot replay -> SONNET re-expands pre-compaction history.
		sessionManager.appendCompaction("remote summary", undefined, firstId, 15_000, {
			details: {},
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
		});
		// Post-compaction Claude usage anchor whose prompt included the re-expanded pre-compaction entries.
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "post-switch answer" }],
			api: SONNET.api,
			provider: SONNET.provider,
			model: SONNET.id,
			usage: ANCHOR_USAGE,
			stopReason: "stop",
			timestamp: 5_000,
		});
		syncAgent();
		const before = stats.getContextUsage()?.tokens ?? 0;
		expect(before).toBe(25_000);

		const elided = await maintenance.elideToolResults({ toolCallIds: ["c-pre"] });
		expect(elided.elided).toBe(1);
		expect(stats.getContextUsage()?.tokens).toBe(before - elided.tokensFreed);

		const prunedImg = await maintenance.pruneImages({ keepRecent: 0 });
		expect(prunedImg.removed).toBe(1);
		expect(stats.getContextUsage()?.tokens).toBe(before - elided.tokensFreed - prunedImg.tokensFreed);

		expect(await maintenance.rollbackPendingPrune("provider-400")).toBe(true);
		expect(stats.getContextUsage()?.tokens).toBe(before);
	});

	it("preserves developer authority and handles details: null custom entries when invalidating signed thinking", () => {
		const customEntry: CustomMessageEntry<null> = {
			type: "custom_message",
			id: "cm-ext",
			parentId: null,
			timestamp: NOW,
			customType: "ext-instructions",
			content: [{ type: "text", text: "Follow extension guidance" }, image("ext-shot")],
			details: null,
			display: true,
			attribution: "agent",
		};
		const signedAssistant: SessionMessageEntry = {
			type: "message",
			id: "a-signed",
			parentId: "cm-ext",
			timestamp: NOW,
			message: {
				content: [
					{ type: "thinking", thinking: "secret reasoning", thinkingSignature: "sig-xyz" },
					{ type: "text", text: "Done" },
				],
				role: "assistant",
				api: PREFIX_BOUND_CLAUDE.api,
				provider: PREFIX_BOUND_CLAUDE.provider,
				model: PREFIX_BOUND_CLAUDE.id,
				usage: ANCHOR_USAGE,
				stopReason: "stop",
				timestamp: 2_000,
			},
		};
		const entries: SessionEntry[] = [customEntry, signedAssistant];

		const pruned = pruneImagesInEntries(entries, tokenizer, { keepRecent: 0, model: PREFIX_BOUND_CLAUDE });
		expect(pruned.removed).toBe(1);
		expect(customEntry.details).toBeNull();
		expect(customEntry.historyRewriteAt).toBeGreaterThanOrEqual(2_000);

		// Rebuilt message preserves developer authority (never rewritten to user) and still invalidates signed thinking.
		const rebuiltCustom = customMessageEntryMessage(customEntry);
		expect(rebuiltCustom).toBeDefined();
		const llmMessages = convertToLlm([rebuiltCustom!, signedAssistant.message]);
		expect(llmMessages[0]?.role).toBe("developer");
		const transformed = transformMessages(llmMessages, PREFIX_BOUND_CLAUDE);
		const transformedAssistant = transformed.find(msg => msg.role === "assistant") as AssistantMessage | undefined;
		expect(transformedAssistant?.content.some(block => block.type === "thinking")).toBe(false);

		// Rollback restores both the image and clears entry.historyRewriteAt without touching details: null.
		expect(restorePruneRollbackSnapshot(pruned.snapshot!)).toBeGreaterThan(0);
		expect(customEntry.details).toBeNull();
		expect(customEntry.historyRewriteAt).toBeUndefined();
	});
});
