import { describe, expect, test } from "bun:test";
import { journalCompletion } from "../src/session/model-usage-journal";
import { SessionManager } from "../src/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { renderExportViewer } from "./helpers/codingagen-18";

/** A chat of 24 prompts whose fourth was sent twice, grouped every 8 prompts when `topics` is set. */
function chat({ topics, fork }: { topics: boolean; fork: boolean }): SessionManager {
	const manager = SessionManager.inMemory();
	const prompts: string[] = [];
	const send = (text: string): string => {
		const id = manager.appendMessage({ role: "user", content: text, timestamp: 1 });
		manager.appendMessage(createAssistantMessage(`reply to ${text}`));
		return id;
	};
	for (let i = 1; i <= 24; i++) {
		const before = manager.getLeafId();
		if (fork && i === 4) {
			send("first try");
			manager.branch(before!);
		}
		prompts.push(send(`prompt ${i}`));
		if (!topics || i % 8 !== 0) continue;
		const first = prompts[i - 8];
		journalCompletion(manager, { purpose: "topics", usageOnly: true, under: first })?.(createAssistantMessage(""));
		manager.appendTopics([{ startId: first, name: `Topic ${i / 8}` }], prompts[i - 1]);
	}
	return manager;
}

/** The sidebar's rows as drawn: tree guides, path marker and text. */
function sidebar(manager: SessionManager, filter?: string): string[] {
	const { document } = renderExportViewer(manager.getEntries(), manager.getLeafId()!);
	if (filter) {
		const button = document.querySelector(`.filter-btn[data-filter="${filter}"]`)!;
		button.dispatchEvent(new document.defaultView!.Event("click"));
	}
	return Array.from(document.querySelectorAll("#tree-container .tree-node"), row => row.textContent ?? "");
}

describe("HTML export sidebar", () => {
	test.each([
		["never branched", false],
		["branched", true],
	])("draws a chat that %s the same with topics as without", (_what, fork) => {
		const rows = sidebar(chat({ topics: true, fork }));
		expect(rows).toEqual(sidebar(chat({ topics: false, fork })));
		expect(rows.some(row => /[├└]/.test(row))).toBe(fork);
	});

	test("lists topics under their prompt when everything is shown, and goes on at the same depth", () => {
		const rows = sidebar(chat({ topics: true, fork: false }), "all");
		expect(rows.filter(row => row.includes("[topics]"))).toEqual(Array(3).fill("└─  [topics]"));
		expect(rows.at(-1)).toBe("•assistant: reply to prompt 24");
	});
});
