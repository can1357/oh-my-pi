import { expect, test } from "bun:test";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

test("a linear conversation stays flat when a bookkeeping entry hangs off a turn", () => {
	const entries = [
		messageEntry("u0", null, { role: "user", content: "hi" }, 1),
		messageEntry(
			"a0",
			"u0",
			{ role: "assistant", content: [{ type: "text", text: "reply 0" }], stopReason: "stop" },
			2,
		),
		messageEntry("u1", "a0", { role: "user", content: "hi" }, 3),
		messageEntry(
			"a1",
			"u1",
			{ role: "assistant", content: [{ type: "text", text: "reply 1" }], stopReason: "stop" },
			4,
		),
		messageEntry("u2", "a1", { role: "user", content: "hi" }, 5),
		messageEntry(
			"a2",
			"u2",
			{ role: "assistant", content: [{ type: "text", text: "reply 2" }], stopReason: "stop" },
			6,
		),
		messageEntry("u3", "a2", { role: "user", content: "hi" }, 7),
		messageEntry(
			"a3",
			"u3",
			{ role: "assistant", content: [{ type: "text", text: "reply 3" }], stopReason: "stop" },
			8,
		),
		// Composer-prediction usage recorded against the first prompt, off the active branch.
		{ type: "model_usage", id: "usage", parentId: "u0", timestamp: "2026-01-01T00:00:09.000Z" },
	];

	const { document } = renderExportViewer(entries, "a3");
	const prefixes = Array.from(
		document.querySelectorAll("#tree-container .tree-node .tree-prefix"),
		node => node.textContent ?? "",
	);
	expect(prefixes).toHaveLength(9);
	expect(prefixes).toEqual(Array(9).fill(""));
});

test("a real conversation fork still opens a branch", () => {
	const entries = [
		messageEntry("u0", null, { role: "user", content: "hi" }, 1),
		messageEntry(
			"a0",
			"u0",
			{ role: "assistant", content: [{ type: "text", text: "reply" }], stopReason: "stop" },
			2,
		),
		messageEntry("u1", "a0", { role: "user", content: "branch one" }, 3),
		messageEntry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "one" }], stopReason: "stop" }, 4),
		messageEntry("u2", "a0", { role: "user", content: "branch two" }, 5),
		messageEntry("a2", "u2", { role: "assistant", content: [{ type: "text", text: "two" }], stopReason: "stop" }, 6),
	];

	const { document } = renderExportViewer(entries, "a2");
	const rows = Array.from(document.querySelectorAll("#tree-container .tree-node"), node => ({
		text: node.textContent ?? "",
		prefix: node.querySelector(".tree-prefix")?.textContent ?? "",
	}));
	// The newest branch is active and renders first: it must take ├─, leaving └─ for the sibling below it.
	expect(rows.find(row => row.text.includes("branch two"))?.prefix).toBe("├─ ");
	expect(rows.find(row => row.text.includes("branch one"))?.prefix).toBe("└─ ");
});
