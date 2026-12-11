import { describe, expect, test } from "bun:test";
import type { Element } from "@oh-my-pi/pi-utils/dom";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

function renderMarkdown(source: string): Element {
	const { document } = renderExportViewer(
		[messageEntry("message-1", null, { role: "user", content: source })],
		"message-1",
	);
	const rendered = document.querySelector(".markdown-content");
	if (!rendered) throw new Error("Export viewer did not render Markdown content");
	return rendered;
}

describe("HTML export Markdown", () => {
	test("relabels stored compactions, handoffs and legacy idle markers in both the tree and transcript", () => {
		const details = { method: "spotlight", trigger: "cold-resume", tokensBefore: 900, tokensAfter: 500 };
		const timestamp = "2026-01-01T00:00:00.000Z";
		const entries = [
			{ type: "compaction", id: "legacy", parentId: null, timestamp, summary: "Old summary", tokensBefore: 1024 },
			{
				type: "compaction",
				id: "server",
				parentId: "legacy",
				timestamp,
				method: "remote",
				summary: "Server summary",
				tokensBefore: 2048,
			},
			{
				type: "custom_message",
				id: "handoff",
				parentId: "server",
				timestamp,
				customType: "handoff",
				display: true,
				content: "Continue here",
			},
			{
				type: "custom_message",
				id: "marker",
				parentId: "handoff",
				timestamp,
				customType: "idle-compaction-marker",
				display: true,
				content: "\uF017 stale label",
				details,
			},
			{
				type: "custom",
				id: "delta",
				parentId: "marker",
				timestamp,
				customType: "shake-delta-v1",
				data: { marker: { ...details, method: "shake", trigger: "idle-timer" } },
			},
		];
		const { document } = renderExportViewer(entries, "delta");
		for (const selector of ["#messages", "#tree-container"]) {
			const text = document.querySelector(selector)?.textContent;
			expect(text).toContain("📦 Compacted");
			expect(text).toContain("☁️ Server compacted");
			expect(text).toContain("🤝 Handed off");
			expect(text).toContain("Continue here");
			expect(text).toContain("🔦 Spotlighted ❄️ · 900 → 500 tokens");
			expect(text).toContain("🫨 Shaken · while idle · 900 → 500 tokens");
			expect(text).not.toContain("stale label");
		}
		expect(document.querySelector("#messages")?.textContent).toContain("Server summary");
	});

	test("renders inline Markdown in ordered, unordered, and nested list items", () => {
		const rendered = renderMarkdown("**outside**\n\n- **bold** and *italic* and `code`\n  1. **nested**");
		expect(rendered.querySelector("p strong")?.textContent).toBe("outside");
		expect(rendered.querySelector("ul > li > strong")?.textContent).toBe("bold");
		expect(rendered.querySelector("ul > li > em")?.textContent).toBe("italic");
		expect(rendered.querySelector("ul > li > code")?.textContent).toBe("code");
		expect(rendered.querySelector("ol > li > strong")?.textContent).toBe("nested");
	});

	test("renders bold inline code before indented code blocks in ordered lists", () => {
		const item = (n: number, name: string) =>
			`${n}. **\`${name}\`** — description\n   \`\`\`json\n   { "crew": "..." }\n   \`\`\``;
		const rendered = renderMarkdown(`${item(1, "Crew Ship")}\n\n${item(2, "Hover Ship")}`);
		const names = [...rendered.querySelectorAll("ol > li > p > strong > code")].map(element => element.textContent);
		expect(names).toEqual(["Crew Ship", "Hover Ship"]);
	});

	test("renders a deep valid conversation tree without overflowing the call stack", () => {
		const entries = [messageEntry("message-0", null, { role: "user", content: "root" })];
		for (let i = 1; i < 30_000; i++)
			entries.push(messageEntry(`message-${i}`, `message-${i - 1}`, { role: "assistant", content: [] }, i));
		const { document } = renderExportViewer(entries, "message-0");
		expect(document.querySelectorAll(".tree-node").length).toBe(1);
		expect(document.querySelector(".tree-node.active")?.getAttribute("data-id")).toBe("message-0");
		expect(document.querySelector("#messages")?.textContent).toContain("root");
	});
});
