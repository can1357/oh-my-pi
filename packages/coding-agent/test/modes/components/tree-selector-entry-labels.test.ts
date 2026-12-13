import { afterAll, describe, expect, it } from "bun:test";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mountTreeSelector } from "../../helpers/tree-selector";
import { messageNode, treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const zero = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };

/** `user: start` followed by one of every entry type the tree used to render as an empty string. */
function bookkeepingChain(): { root: SessionTreeNode; leaf: SessionTreeNode } {
	const root = messageNode("user", "start");
	const leaf = [
		{ type: "title_change", title: "fork cleanup", source: "user" },
		{ type: "credential_pin", provider: "anthropic", hash: "abc123" },
		{ type: "mode_change", mode: "plan" },
		{ type: "persona_change", personaName: "reviewer" },
		{ type: "service_tier_change", serviceTier: { claude: "priority" } },
		{ type: "service_tier_change", serviceTier: null },
		{ type: "ttsr_injection", injectedRules: ["prefer-bun"] },
		{ type: "reset_boundary" },
		{ type: "session_init", systemPrompt: "sys", task: "task", tools: ["bash"] },
		{
			type: "model_usage",
			purpose: "auto\nthinking",
			role: "smol\trole",
			api: "anthropic-messages",
			provider: "\x1b[31manthropic\x1b[0m",
			model: "claude\nhaiku",
			usage: { ...zero, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		},
	].reduce((tail, entry) => treeNode(entry as { type: "reset_boundary" }, tail), root);
	return { root, leaf };
}

/** The plain screen over the bookkeeping chain after `keys` (`alt+…` pressed, the rest typed). */
function visibleRows(...keys: string[]): string {
	const { root, leaf } = bookkeepingChain();
	const term = mountTreeSelector({ roots: [root], currentLeafId: leaf.entry.id }, { columns: 100, rows: 40 });
	try {
		for (const key of keys) {
			if (key.startsWith("alt+")) term.press(key);
			else term.type(key);
		}
		return term.screen().join("\n");
	} finally {
		term.dispose();
	}
}

describe("tree selector entry labels", () => {
	it("shows and searches a structured Spotlight delta in the default tree rather than hiding it as bookkeeping", () => {
		const root = messageNode("user", "start");
		const delta = treeNode(
			{
				type: "custom",
				customType: "shake-delta-v1",
				data: {
					marker: { method: "spotlight", trigger: "model-switch", tokensBefore: 710, tokensAfter: 220 },
				},
			},
			root,
		);
		const leaf = messageNode("user", "continue", delta);
		const term = mountTreeSelector(
			{ roots: [root], currentLeafId: leaf.entry.id, initialFilterMode: "default" },
			{ columns: 120, rows: 24 },
		);
		try {
			term.type("spotlight");
			const rows = term.screen().join("\n");
			expect(rows).toContain("Spotlighted · on model switch · 710 → 220 tokens");
			expect(rows).not.toContain("shake-delta-v1");
		} finally {
			term.dispose();
		}
	});

	it("labels each bookkeeping entry with what it recorded, or its type when there is nothing to spell out", () => {
		const rows = visibleRows("alt+a");
		for (const label of [
			"[title: fork cleanup]",
			"[credential pin: anthropic]",
			"[mode: plan]",
			"[persona: reviewer]",
			"[service tier: claude:priority]",
			// A cleared tier is a real transition, so it says so rather than "null".
			"[service tier: (default)]",
			"[model usage: auto thinking smol role anthropic/claude haiku]",
			"[ttsr injection]",
			"[reset boundary]",
			"[session init]",
		]) {
			expect(rows).toContain(label);
		}
		expect(rows).not.toContain("\x1b[31m");
	});

	it.each([
		["fork", "[title: fork cleanup]"],
		["anthropic", "[credential pin: anthropic]"],
		["priority", "[service tier: claude:priority]"],
		["reviewer", "[persona: reviewer]"],
	])("searches bookkeeping entries by their rendered content (%s)", (query, expected) => {
		expect(visibleRows("alt+a", query)).toContain(expected);
	});

	it("hides bookkeeping entries in the default view", () => {
		const rows = visibleRows();
		expect(rows).toContain("user: start");
		for (const label of [
			"[title:",
			"[credential pin:",
			"[mode:",
			"[persona:",
			"[service tier:",
			"[ttsr",
			"[reset",
			"[session init",
		]) {
			expect(rows).not.toContain(label);
		}
	});
});
