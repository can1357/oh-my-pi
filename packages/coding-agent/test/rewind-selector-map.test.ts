/**
 * The rewind selector's map of branches: the session's conversation tree drawn under the head, the row the
 * outlined rewind would part from behind a `›`, and fork column heads counting the branches under them.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { signal } from "@oh-my-pi/pi-tui";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { buildConversationTree, conversationStep } from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
import { RewindSelector } from "../src/ui/overlays/pickers/rewind-selector";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const UP = "\x1b[A";

function entry(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionMessageEntry {
	const message =
		role === "user"
			? { role, content: text, timestamp: 1 }
			: {
					role,
					content: [{ type: "text", text }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					stopReason: "stop",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 2,
				};
	return { type: "message", id, parentId, timestamp: "2024-01-01T00:00:00Z", message: message as AgentMessage };
}

// The current branch asks `second` after the first reply; another branch asked `other` there instead.
const u1 = entry("u1", null, "user", "first");
const a1 = entry("a1", "u1", "assistant", "first answer");
const u2 = entry("u2", "a1", "user", "second");
const u3 = entry("u3", "a1", "user", "other");
const a3 = entry("a3", "u3", "assistant", "other answer");

const mounted: LayerTerminal[] = [];
afterEach(() => {
	for (const selector of mounted.splice(0)) selector.dispose();
});

function mount() {
	const conversation = signal(
		buildConversationTree([
			{ key: "u2", steps: [u1, a1, u2].map(conversationStep) },
			{ key: "a3", steps: [u1, a1, u3, a3].map(conversationStep) },
		]),
	);
	const selector = mountLayer(
		() =>
			RewindSelector({
				entries: [u1, a1, u2],
				siblingPaths: id => (id === "u2" ? [{ rootId: "u3", entries: [u3, a3] }] : []),
				conversation,
				branchCount: id => (id === "u3" ? 2 : 1),
				onSelect: () => {},
				onCancel: () => {},
			}),
		{ columns: 120, rows: 40, fullscreen: true },
	);
	mounted.push(selector);
	const lines = (): string[] => Bun.stripANSI(selector.render(120).join("\n")).split("\n");
	const press = (key: string): void => {
		selector.handleInput(key);
		selector.render(120);
	};
	return { lines, press };
}

describe("rewind map", () => {
	it("marks the split a rewind would part from, and the current branch's end before any split", () => {
		const rewind = mount();
		const here = (): string | undefined => rewind.lines().find(line => line.includes("› "));
		// On `second`, after the split: the rewind parts from it. A regression draws no map or marks the wrong row.
		expect(here()).toContain("after “first”");
		expect(rewind.lines().some(line => line.includes("other") && line.includes("other answer"))).toBe(true);
		// On `first`, above the split: the rewind parts from the current branch itself.
		rewind.press(UP);
		rewind.press(UP);
		expect(here()).toContain("second");
	});

	it("counts the branches under a fork column's turn in its head", () => {
		const rewind = mount();
		// A regression heads the column `⑂ 2/2 · other` only, hiding that two branches go on from it.
		expect(rewind.lines().some(line => line.includes("other") && line.includes("2 branches"))).toBe(true);
	});
});
