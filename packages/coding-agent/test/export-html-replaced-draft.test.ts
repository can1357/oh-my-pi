import { describe, expect, it } from "bun:test";
import { messageEntry, renderExportViewer } from "./helpers/codingagen-18";

const text = (t: string) => [{ type: "text", text: t }];
const user = (t: string) => ({ role: "user", content: t });
const reply = (t: string, stopReason = "stop") => ({ role: "assistant", content: text(t), stopReason });
const note = { type: "custom_message", customType: "advisor", content: "blocker", display: true };

/** Chains `items` (message bodies, or whole entries for other types) into a linear path ending at the last one. */
function chainEntries(items: Array<Record<string, unknown>>): Array<{ type?: unknown; id: string }> {
	return items.map((item, i) => {
		const id = `e${i}`;
		const parentId = i ? `e${i - 1}` : null;
		if (typeof item.type === "string") {
			return { ...item, id, parentId, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() };
		}
		return messageEntry(id, parentId, item, i);
	});
}

/** The draft's rendered row: whether it is folded behind its label and whether its text is in the page. */
function renderDraft(items: Array<Record<string, unknown>>) {
	const entries = chainEntries(items);
	const draftIndex = entries.findIndex(entry => entry.type === "replaced_draft");
	const { document } = renderExportViewer(entries, entries.at(-1)!.id);
	const row = document.getElementById(`entry-e${draftIndex}`);
	expect(row).not.toBeNull();
	return {
		folded: row!.classList.contains("replaced-draft"),
		label: row!.querySelector(".replaced-draft-label")?.textContent ?? null,
		text: row!.textContent ?? "",
	};
}

const draft = { type: "replaced_draft", message: { ...reply("DRAFT"), timestamp: 1 } };

describe("HTML export replaced draft folding", () => {
	it("folds the draft behind its label once a complete rewrite follows in the same turn", () => {
		const shown = renderDraft([user("go"), draft, note, reply("rewrite")]);
		expect(shown.folded).toBe(true);
		expect(shown.label).toBe("Draft replaced after review");
		// Folded, not removed: the label expands it in place.
		expect(shown.text).toContain("DRAFT");
	});

	it("shows the draft as the reply when the path ends at it", () => {
		const shown = renderDraft([user("go"), draft]);
		expect(shown.folded).toBe(false);
		expect(shown.label).toBeNull();
		expect(shown.text).toContain("DRAFT");
	});

	it.each(["error", "aborted"])(
		"shows the draft as the reply after an %s rewrite, even when a later turn completes",
		stopReason => {
			const shown = renderDraft([
				user("go"),
				draft,
				note,
				reply("partial rewrite", stopReason),
				user("next"),
				reply("unrelated reply"),
			]);
			expect(shown.folded).toBe(false);
			expect(shown.text).toContain("DRAFT");
		},
	);

	it("shows the draft as the reply after an errored rewrite when a later /skill: request's reply completes", () => {
		const skillPrompt = {
			type: "custom_message",
			customType: "skill-prompt",
			content: "run the skill",
			display: true,
			attribution: "user",
		};
		const shown = renderDraft([
			user("go"),
			draft,
			note,
			reply("partial rewrite", "error"),
			skillPrompt,
			reply("skill reply"),
		]);
		expect(shown.folded).toBe(false);
		expect(shown.text).toContain("DRAFT");
	});
});
