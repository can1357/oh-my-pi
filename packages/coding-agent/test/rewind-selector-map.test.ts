/** The rewind selector's fork column heads, counting the branches under them. */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { signal } from "@oh-my-pi/pi-tui";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { buildConversationTree, conversationStep } from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
import { RewindSelector } from "../src/ui/overlays/pickers/rewind-selector";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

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
	it("counts the branches under a fork column's turn in its head", () => {
		const rewind = mount();
		// A regression heads the column `⑂ 2/2 · other` only, hiding that two branches go on from it.
		expect(rewind.lines().some(line => line.includes("other") && line.includes("2 branches"))).toBe(true);
	});

	it("shows the branch columns around the one moved into when more part than fit, the rest behind `…`", () => {
		// Twelve retries of the second prompt: more columns than 120 cells hold.
		const retries = Array.from({ length: 12 }, (_, at) => entry(`r${at}`, "a1", "user", `retry ${at}`));
		const selector = mountLayer(
			() =>
				RewindSelector({
					entries: [u1, a1, u2],
					siblingPaths: id => (id === "u2" ? retries.map(retry => ({ rootId: retry.id, entries: [retry] })) : []),
					onSelect: () => {},
					onCancel: () => {},
				}),
			{ columns: 120, rows: 40, fullscreen: true },
		);
		mounted.push(selector);
		const head = (): string =>
			Bun.stripANSI(selector.render(120).join("\n"))
				.split("\n")
				.find(line => line.includes("/13"))!;
		for (let step = 0; step < 11; step++) {
			selector.handleInput("\x1b[C");
			selector.render(120);
		}
		// A regression draws all 13 columns at their minimum width, the one moved into far past the right edge.
		expect(head()).toContain("12/13");
		expect(head()).not.toMatch(/\s1\/13/);
		expect(head()).toMatch(/…[^⑂]*⑂/);
	});
});
