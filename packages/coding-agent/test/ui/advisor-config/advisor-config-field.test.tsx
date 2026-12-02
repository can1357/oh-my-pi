/** @jsxImportSource @oh-my-pi/pi-tui */
/** The advisor config's open editors take dictation: found as the focused field, mic drawn at the caret. */
import { expect, it } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { batch, type EditableField, editableFieldOf, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { sendInput } from "../settings/harness";
import { buildAdvisorConfig } from "./fixture";

const ENTER = "\r";

/** Open the detail page of the first advisor, then the editor of `item`; returns the root and a painter. */
async function openEditor(item: string): Promise<{ root: UiNode; rows: () => string }> {
	const env = corpusEnvironment("dark");
	const { root } = buildAdvisorConfig("detail-editors", "dark");
	await nextTurn();
	const driven = { root, height: 40 };
	sendInput(env, driven, ENTER, 100);
	batch(() => bubbleEvent([root], { type: "select", key: "", item }));
	sendInput(env, driven, ENTER, 100);
	return { root, rows: () => paintNode(env, root, 100, 40).rows.join("\n") };
}

function dictate(root: UiNode, rows: () => string, kind: "editor" | "input", phrase: string, caret: string): void {
	const field: EditableField | null = editableFieldOf(() => [root], root);
	expect(field?.node.kind).toBe(kind);
	expect(field!.replace(field!.text().length, field!.text().length, phrase)).toBe(true);
	expect(rows()).toContain(phrase);
	field!.setCaretGlyph("◉");
	expect(rows()).toContain(`${phrase}◉`);
	field!.setCaretGlyph(undefined);
	expect(rows()).not.toContain("◉");
	expect(rows()).toContain(caret === "" ? phrase : `${phrase}${caret}`);
}

it("shows the mic in the instructions editor and types the dictated words into it", async () => {
	const { root, rows } = await openEditor("instructions");
	dictate(root, rows, "editor", "review the plan", "▏");
});

it("shows the mic in the review interval input and types the dictated words into it", async () => {
	const { root, rows } = await openEditor("reviewInterval");
	const field = editableFieldOf(() => [root], root);
	expect(field?.node.kind).toBe("input");
	const end = field!.text().length;
	expect(field!.replace(0, end, "")).toBe(true);
	dictate(root, rows, "input", "12", "");
});
