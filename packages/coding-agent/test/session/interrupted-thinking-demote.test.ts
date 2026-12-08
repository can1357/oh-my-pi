import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { demoteInterruptedThinking } from "@oh-my-pi/pi-coding-agent/session/messages";

type Content = AssistantMessage["content"];
const signed = { type: "thinking", thinking: "Complete signed reasoning", thinkingSignature: "sig" } as const;
const text = (text: string) => ({ type: "text", text }) as const;
const thinking = (thinking: string) => ({ type: "thinking", thinking }) as const;

it.each<[string, Content, Content, string, number]>([
	[
		"a trailing run of non-empty thinking, dropping trailing empty text",
		[text("Visible answer."), thinking(" First thought "), thinking("Second thought\n"), text(" \n\t")],
		[text("Visible answer.")],
		"First thought\n\nSecond thought",
		2,
	],
	[
		"only the final contiguous thinking run",
		[thinking("Earlier reasoning"), text("A visible checkpoint."), thinking("Interrupted tail")],
		[thinking("Earlier reasoning"), text("A visible checkpoint.")],
		"Interrupted tail",
		1,
	],
	[
		"only the unsigned tail after a signed block",
		[signed, thinking("Interrupted tail")],
		[signed],
		"Interrupted tail",
		1,
	],
])("demoteInterruptedThinking demotes %s", (_, content, strippedContent, reasoning, blockCount) => {
	expect(demoteInterruptedThinking({ content })).toEqual({ reasoning, strippedContent, blockCount });
});

it.each<[string, Content]>([
	["a text tail", [thinking("Do not demote"), text("Visible final text")]],
	["a tool-call tail", [thinking("x"), { type: "toolCall", id: "call-1", name: "read", arguments: {} }]],
	["empty content", []],
	["whitespace text", [text("\n\t ")]],
	["an encrypted-only tail", [{ type: "thinking", thinking: "", thinkingSignature: "opaque" }]],
	["an encrypted tail over visible reasoning", [thinking("Preserve"), { ...signed, thinking: "" }, text("\n")]],
	["whitespace thinking", [thinking(" \n\t")]],
	["redacted thinking", [{ type: "redactedThinking", data: "encrypted" }]],
	// Native replayable reasoning stays as-is.
	["a non-empty signed tail", [text("Visible answer."), signed]],
])("demoteInterruptedThinking leaves %s alone", (_, content) => {
	expect(demoteInterruptedThinking({ content })).toBeUndefined();
});
