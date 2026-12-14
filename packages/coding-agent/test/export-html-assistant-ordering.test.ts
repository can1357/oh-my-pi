import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as vm from "node:vm";
import { Element } from "@oh-my-pi/pi-utils/dom";
import type { SessionEntry } from "../src/session/session-entries";
import type { SubSession } from "../src/session/sub-sessions";
import { messageEntry, type RenderedViewer, renderExportViewer } from "./helpers/codingagen-18";

const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
let lastScrolledId: string | null = null;

beforeEach(() => {
	lastScrolledId = null;
	Object.defineProperty(Element.prototype, "scrollIntoView", {
		value(this: Element) {
			lastScrolledId = this.id || null;
		},
		configurable: true,
	});
});

afterEach(() => {
	if (originalScrollIntoView) Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
	else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
});

interface AssistantBlock {
	type: "text" | "thinking" | "image" | "toolCall";
	text?: string;
	thinking?: string;
	mimeType?: string;
	data?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
}

const text = (text: string): AssistantBlock => ({ type: "text", text });
const call = (id: string, name: string, args: Record<string, unknown>): AssistantBlock => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});

/** Renders one assistant message; tool results chain after it (newest last, or reversed) when requested. */
function renderAssistant(
	content: AssistantBlock[],
	{
		stopReason = "stop",
		results = false,
		reversed = false,
	}: { stopReason?: string; results?: boolean; reversed?: boolean } = {},
): RenderedViewer {
	const calls = content.filter(block => block.type === "toolCall");
	const resultId = (index: number) => `result-${calls[index]!.id}`;
	const resultEntries = calls.map((block, index) => {
		const parentIndex = reversed ? index + 1 : index - 1;
		const parentId = parentIndex < 0 || parentIndex >= calls.length ? "assistant-1" : resultId(parentIndex);
		const message = {
			role: "toolResult",
			toolCallId: block.id,
			toolName: block.name,
			content: [{ type: "text", text: `${block.name} result` }],
			isError: false,
		};
		return messageEntry(resultId(index), parentId, message, index + 2);
	});
	const assistant = messageEntry("assistant-1", null, { role: "assistant", content, stopReason }, 1);
	if (!results) return renderExportViewer([assistant], "assistant-1", { immediateTimers: true });
	return renderExportViewer([assistant, ...resultEntries], resultId(reversed ? 0 : calls.length - 1), {
		immediateTimers: true,
	});
}

function toolName(element: Element, context: vm.Context): string {
	const key = element.getAttribute("data-key")!;
	const payload = vm.runInContext(`globalThis.__OMP_TOOL_VIEW_DATA.get(${JSON.stringify(key)})`, context) as {
		name: string;
	};
	return payload.name;
}

function renderedBlockOrder({ document, context }: RenderedViewer): string[] {
	const order: string[] = [];
	for (const child of Array.from(document.querySelector(".assistant-message")!.children)) {
		if (child.classList.contains("assistant-text") || child.classList.contains("error-text")) {
			order.push(child.textContent?.trim() ?? "");
		} else if (child.classList.contains("thinking-block")) {
			order.push(child.querySelector(".thinking-text")?.textContent?.trim() ?? "");
		} else if (child.classList.contains("message-images")) {
			order.push("image");
		} else if (child.tagName.toLowerCase() === "omp-tool-view") {
			order.push(toolName(child, context));
		}
	}
	return order;
}

const sidebar = ({ document }: RenderedViewer) =>
	Array.from(document.querySelectorAll("#tree-container .tree-content")).map(node => node.textContent?.trim() ?? "");
const rows = ({ document }: RenderedViewer) => Array.from(document.querySelectorAll("#tree-container .tree-node"));
const inPath = (rendered: RenderedViewer) => rows(rendered).map(row => row.classList.contains("in-path"));
const treeStatus = ({ document }: RenderedViewer) => document.getElementById("tree-status")?.textContent;

const INTERLEAVED: AssistantBlock[] = [
	text("before-read"),
	call("tool-1", "read", { path: "README.md" }),
	text("between-tools"),
	call("tool-2", "task", { agent: "ExploreCompletion", prompt: "Inspect completion handling" }),
	{ type: "thinking", thinking: "thinking-after-task" },
	{ type: "image", mimeType: "image/png", data: "aa" },
	text("final-answer"),
];

describe("HTML export assistant content ordering", () => {
	test("switches nested transcripts without leaking entries or cached cards with the same IDs", () => {
		const transcript = (label: string) =>
			[
				messageEntry("shared-entry", null, { role: "user", content: label }, 1),
				messageEntry(
					"answer",
					"shared-entry",
					{
						role: "assistant",
						content: [{ type: "text", text: `${label} response` }],
						model: "test-model",
						provider: "test",
						api: "openai-completions",
						stopReason: "stop",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
					2,
				),
			] as SessionEntry[];
		const sub = (key: string, parent: string | null): SubSession => ({
			agentId: key.split("/").at(-1)!,
			parent,
			header: null,
			entries: transcript(key),
			leafId: "answer",
			aborted: false,
			malformedRecords: 0,
		});
		const rendered = renderExportViewer(transcript("Main"), "answer", {
			subSessions: { Alpha: sub("Alpha", null), "Alpha/Child": sub("Alpha/Child", "Alpha") },
			immediateTimers: true,
		});
		const { document } = rendered;
		for (const [key, label] of [
			["Alpha", "Alpha"],
			["Alpha/Child", "Alpha/Child"],
			["", "Main"],
		]) {
			document.querySelector(`.session-link[data-session="${key}"]`)!.click();
			expect(document.querySelector("#messages .assistant-text")?.textContent?.trim()).toBe(`${label} response`);
			expect(sidebar(rendered)).toEqual([`user: ${label}`, `assistant: ${label} response`]);
			expect(document.querySelector('.session-link[aria-current="page"]')?.getAttribute("data-session")).toBe(key);
			rows(rendered)[0]!.click();
			expect(lastScrolledId).toBe("entry-shared-entry");
		}
	});

	test("preserves interleaved text, tool calls, thinking, images, and the terminal stop reason", () => {
		expect(renderedBlockOrder(renderAssistant(INTERLEAVED, { stopReason: "aborted" }))).toEqual([
			"before-read",
			"read",
			"between-tools",
			"task",
			"thinking-after-task",
			"image",
			"final-answer",
			"Aborted",
		]);
	});

	test("projects interleaved assistant blocks into pi-style sidebar timeline rows", () => {
		const rendered = renderAssistant(INTERLEAVED, { results: true });
		expect(sidebar(rendered)).toEqual([
			"assistant: before-read",
			"[read: README.md]",
			"assistant: between-tools",
			'[task: {"agent":"ExploreCompletion","prompt":"I...]',
			"assistant: final-answer",
		]);
		expect(treeStatus(rendered)).toBe("5 / 5 rows");
		rows(rendered)[2]!.click();
		expect(inPath(rendered)).toEqual([true, true, true, false, false]);
		for (const [i, block] of [0, 1, 2, 3, 6].entries()) {
			rows(rendered)[i]!.click();
			expect(lastScrolledId).toBe(`entry-assistant-1-block-${block}`);
		}
	});

	test("collapses projected sidebar assistant text the same way as other tree rows", () => {
		const rendered = renderAssistant(
			[text("first\nline"), call("tool-1", "read", { path: "one.ts" }), text("after")],
			{
				results: true,
			},
		);
		expect(sidebar(rendered)[0]).toBe("assistant: first line");
	});

	test("clicking a pi-style tool result row locates its assistant tool card", () => {
		const rendered = renderAssistant([text("before-tool"), call("tool-1", "read", { path: "one.ts" })], {
			results: true,
		});
		expect(rows(rendered)).toHaveLength(2);
		rows(rendered)[1]!.click();
		expect(lastScrolledId).toBe("entry-assistant-1-block-1");
		expect(
			rendered.document.getElementById("entry-assistant-1-block-1")?.classList.contains("highlight"),
		).toBeFalse();
	});

	test("keeps a pending tool call in the projected sidebar without a tool result", () => {
		const rendered = renderAssistant([
			text("before-tool"),
			call("tool-1", "read", { path: "pending.ts" }),
			text("after-tool"),
		]);
		expect(sidebar(rendered)).toEqual(["assistant: before-tool", "[read: pending.ts]", "assistant: after-tool"]);
		expect(treeStatus(rendered)).toBe("3 / 3 rows");
		rows(rendered)[1]!.click();
		expect(lastScrolledId).toBe("entry-assistant-1-block-1");
	});

	test("hides projected tool calls when the No-tools filter is active", () => {
		const rendered = renderAssistant(
			[text("before-tool"), call("tool-1", "read", { path: "hidden.ts" }), text("after-tool")],
			{
				results: true,
			},
		);
		rendered.document.querySelector('.filter-btn[data-filter="no-tools"]')!.click();
		expect(sidebar(rendered)).toEqual(["assistant: before-tool", "assistant: after-tool"]);
		expect(treeStatus(rendered)).toBe("2 / 3 rows");
	});

	test("uses projected timeline order when tool result ancestry is reversed", () => {
		const rendered = renderAssistant(
			[
				text("before-read"),
				call("tool-1", "read", { path: "one.ts" }),
				text("after-read"),
				call("tool-2", "custom_tool", { op: "jobs" }),
				text("after-custom"),
			],
			{ results: true, reversed: true },
		);
		rows(rendered)[1]!.click();
		expect(sidebar(rendered)).toEqual([
			"assistant: before-read",
			"[read: one.ts]",
			"assistant: after-read",
			'[custom_tool: {"op":"jobs"}]',
			"assistant: after-custom",
		]);
		expect(inPath(rendered)).toEqual([true, true, false, false, false]);
	});

	test("rebuilds cached sidebar rows when navigation reprioritizes a sibling branch", () => {
		const rendered = renderExportViewer(
			[
				messageEntry(
					"root",
					null,
					{ role: "assistant", content: [{ type: "text", text: "root" }], stopReason: "stop" },
					1,
				),
				messageEntry("branch-a", "root", { role: "user", content: "branch-a" }, 2),
				messageEntry("branch-b", "root", { role: "user", content: "branch-b" }, 3),
			],
			"branch-a",
			{ immediateTimers: true },
		);
		expect(sidebar(rendered)).toEqual(["assistant: root", "user: branch-a", "user: branch-b"]);
		rows(rendered)[2]!.click();
		expect(sidebar(rendered)).toEqual(["assistant: root", "user: branch-b", "user: branch-a"]);
		expect(inPath(rendered)).toEqual([true, true, false]);
	});

	test("shows billed empty and aborted attempts with their costs in the export", () => {
		const entries = [
			messageEntry("prompt", null, { role: "user", content: "continue" }),
			messageEntry("empty", "prompt", {
				role: "assistant",
				content: [],
				stopReason: "stop",
				usage: { input: 1, cost: { total: 0.03 } },
			}),
			messageEntry("premium", "empty", {
				role: "assistant",
				content: [],
				stopReason: "stop",
				usage: { premiumRequests: 1, cost: { total: 0 } },
			}),
			messageEntry("aborted", "premium", {
				role: "assistant",
				content: [text("partial answer")],
				stopReason: "aborted",
				usage: { output: 1, cost: { total: 0.018 } },
			}),
			messageEntry("unbilled", "aborted", {
				role: "assistant",
				content: [],
				stopReason: "stop",
				usage: { input: 0, output: 0, cost: { total: 0 } },
			}),
			messageEntry("follow-up", "unbilled", { role: "user", content: "next" }),
		];
		const rendered = renderExportViewer(entries, "follow-up", { immediateTimers: true });
		const cardText = (id: string) => rendered.document.getElementById(`entry-${id}`)?.textContent;
		expect(treeStatus(rendered)).toBe("5 / 6 rows");
		expect(cardText("empty")).toContain("No visible response");
		expect(cardText("empty")).toContain("$0.030000");
		expect(cardText("premium")).toContain("No visible response");
		expect(cardText("premium")).not.toContain("$0.000000");
		expect(cardText("aborted")).toContain("partial answer");
		expect(cardText("aborted")).toContain("Aborted attempt");
		expect(cardText("aborted")).toContain("$0.018000");
		expect(cardText("unbilled")).not.toContain("No visible response");
	});

	test("marks a billed attempt below the display precision instead of showing zero", () => {
		const rendered = renderExportViewer(
			[
				messageEntry("tiny", null, {
					role: "assistant",
					content: [],
					stopReason: "stop",
					usage: { input: 1, cost: { total: 0.0000001 } },
				}),
				messageEntry("follow-up", "tiny", { role: "user", content: "next" }),
			],
			"follow-up",
			{ immediateTimers: true },
		);
		const card = rendered.document.getElementById("entry-tiny")?.textContent;
		expect(card).toContain("< $0.000001");
		expect(card).not.toContain("$0.000000");
	});

	test.each([
		{ name: "token-limited", stopReason: "length", content: [] },
		{ name: "redacted-only", stopReason: "stop", content: [{ type: "redactedThinking", data: "opaque" }] },
	])("labels billed $name attempts with no rendered content", ({ stopReason, content }) => {
		const rendered = renderExportViewer(
			[
				messageEntry("attempt", null, {
					role: "assistant",
					content,
					stopReason,
					usage: { output: 1, cost: { total: 0.03 } },
				}),
				messageEntry("follow-up", "attempt", { role: "user", content: "next" }),
			],
			"follow-up",
			{ immediateTimers: true },
		);
		const card = rendered.document.getElementById("entry-attempt")?.textContent;
		expect(card).toContain("No visible response");
		expect(card).toContain("$0.030000");
		expect(treeStatus(rendered)).toBe("2 / 2 rows");
	});

	test("labels billed empty tool-use attempts and leaves billed thinking-only and cost-only turns unlabelled", () => {
		const rendered = renderExportViewer(
			[
				messageEntry("prompt", null, { role: "user", content: "go" }),
				messageEntry("tool-use", "prompt", {
					role: "assistant",
					content: [],
					stopReason: "toolUse",
					usage: { input: 5, cost: { total: 0.03 } },
				}),
				messageEntry("thinking", "tool-use", {
					role: "assistant",
					content: [{ type: "thinking", thinking: "pondering" }],
					stopReason: "stop",
					usage: { output: 1, cost: { total: 0.01 } },
				}),
				messageEntry("cost-only", "thinking", {
					role: "assistant",
					content: [],
					stopReason: "stop",
					usage: { input: 0, output: 0, cost: { total: 0.02 } },
				}),
				messageEntry("follow-up", "cost-only", { role: "user", content: "next" }),
			],
			"follow-up",
			{ immediateTimers: true },
		);
		const cardText = (id: string) => rendered.document.getElementById(`entry-${id}`)?.textContent;
		expect(cardText("tool-use")).toContain("No visible response");
		expect(cardText("thinking")).not.toContain("No visible response");
		expect(cardText("cost-only")).not.toContain("No visible response");
		expect(cardText("cost-only")).not.toContain("$0.020000");
	});

	test("shows empty attempts billed only for provider orchestration tokens", () => {
		const rendered = renderExportViewer(
			[
				messageEntry("prompt", null, { role: "user", content: "go" }),
				messageEntry("empty", "prompt", {
					role: "assistant",
					content: [],
					stopReason: "stop",
					usage: { orchestration: { input: 3 }, cost: { total: 0.04 } },
				}),
				messageEntry("aborted", "empty", {
					role: "assistant",
					content: [],
					stopReason: "aborted",
					usage: { orchestration: { cacheRead: 2 }, cost: { total: 0.05 } },
				}),
				messageEntry("follow-up", "aborted", { role: "user", content: "next" }),
			],
			"follow-up",
			{ immediateTimers: true },
		);
		const cardText = (id: string) => rendered.document.getElementById(`entry-${id}`)?.textContent;
		expect(treeStatus(rendered)).toBe("4 / 4 rows");
		expect(cardText("empty")).toContain("No visible response");
		expect(cardText("empty")).toContain("$0.040000");
		expect(cardText("aborted")).toContain("Aborted attempt");
		expect(cardText("aborted")).toContain("$0.050000");
	});

	test("keeps the error style on billed aborted attempts", () => {
		const rendered = renderExportViewer(
			[
				messageEntry("prompt", null, { role: "user", content: "go" }),
				messageEntry("aborted", "prompt", {
					role: "assistant",
					content: [text("partial")],
					stopReason: "aborted",
					usage: { output: 1, cost: { total: 0.018 } },
				}),
			],
			"aborted",
			{ immediateTimers: true },
		);
		const label = rendered.document.querySelector("#entry-aborted .error-text");
		expect(label?.textContent).toContain("Aborted attempt");
	});
});
