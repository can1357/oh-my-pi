import { expect, it } from "bun:test";
import {
	composeMentionedText,
	mentionTokensForBtwConversation,
	mentionTokensForBtwTurn,
	renderSideQuestion,
} from "@oh-my-pi/pi-coding-agent/session/mention-submission";
import { BTW_INJECT_MESSAGE_TYPE, convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { readMessageRichText } from "@oh-my-pi/pi-coding-agent/session/queued-messages";

const anyModel = () => true;

it("keeps only question selectors across topic replay, preserving modifiers, punctuation and repeated references", () => {
	const turn = {
		question: "ask ^a/x:high, ^a/x:high",
		answer: "^invented",
		status: "complete" as const,
		createdAt: 1,
		updatedAt: 2,
	};
	const record = { ...turn, id: "topic", leafId: null, followUps: [{ ...turn, question: "also ^a/x:low!" }] };
	expect(mentionTokensForBtwTurn(record, -1, anyModel).map(m => m.selector)).toEqual(["a/x:low"]);
	const result = composeMentionedText(
		"use ^a/x:high, ^invented ^a/x:high.",
		mentionTokensForBtwConversation(record, undefined, anyModel),
	);
	expect(result.content).toBe("use ^a/x:high, ^invented ^a/x:high.\n\n^a/x:low");
	expect(result.richText?.filter(part => typeof part !== "string")).toEqual([
		{ type: "model", selector: "a/x:high", name: "a/x:high" },
		{ type: "model", selector: "a/x:high", name: "a/x:high" },
		{ type: "model", selector: "a/x:low", name: "a/x:low" },
	]);
	expect(composeMentionedText("^invented", []).richText).toBeUndefined();
});

it("appends only the current turn's mentions while recognising earlier turns' selectors", () => {
	const turn = {
		question: "have ^a/x review the parser",
		answer: "",
		status: "complete" as const,
		createdAt: 1,
		updatedAt: 2,
	};
	const record = {
		...turn,
		id: "topic",
		leafId: null,
		followUps: [{ ...turn, question: "rename foo to bar", createdAt: 3, updatedAt: 4 }],
	};
	const isModel = (selector: string) => selector === "a/x";
	const current = mentionTokensForBtwTurn(record, -1, isModel);
	expect(current).toEqual([]);
	const known = mentionTokensForBtwConversation(record, current, isModel);
	expect(known.map(m => m.selector)).toEqual(["a/x"]);
	expect(composeMentionedText("rename foo to bar", known, current).content).toBe("rename foo to bar");
	const steer = composeMentionedText("tell ^a/x to rename foo", known, current);
	expect(steer.content).toBe("tell ^a/x to rename foo");
	expect(steer.richText).toEqual(["tell ", { type: "model", selector: "a/x", name: "a/x" }, " to rename foo"]);
});

it("never turns a prose caret into a model mention unless the selector resolves or came from a chip", () => {
	const question = "the regex ^\\d+$ is wrong, fix it";
	const turn = { question, answer: "", status: "complete" as const, createdAt: 1, updatedAt: 2 };
	const record = { ...turn, id: "topic", leafId: null };
	const isModel = (selector: string) => selector === "a/x";
	expect(mentionTokensForBtwTurn(record, -1, isModel)).toEqual([]);
	expect(
		composeMentionedText("fix the digit regex", mentionTokensForBtwConversation(record, undefined, isModel)).content,
	).toBe("fix the digit regex");
	const chip = { type: "model", selector: "stale/chip", name: "Chip" } as const;
	const side = renderSideQuestion(["the regex ^\\d+$ is wrong, ask ", chip, " ^a/x"], { resolveModel: isModel });
	expect(side.question).toBe("the regex ^\\d+$ is wrong, ask ^stale/chip ^a/x");
	expect(side.mentions).toEqual([
		{ selector: "stale/chip", token: "^stale/chip", name: "Chip" },
		{ selector: "a/x", token: "^a/x" },
	]);
});

it("restores chips from a user BTW message and projects the steering envelope with its image", () => {
	const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
	const richText = ["ask ", { type: "model", selector: "a/x", name: "X", agent: "m2" }] as const;
	const message: CustomMessage = {
		role: "custom",
		customType: BTW_INJECT_MESSAGE_TYPE,
		attribution: "user",
		display: true,
		content: [{ type: "text", text: "ask ^a/x" }, image],
		timestamp: 1,
		details: { richText },
	};
	expect(readMessageRichText(message)).toEqual(richText);
	expect(readMessageRichText({ ...message, attribution: "agent" })).toBeUndefined();
	expect(renderSideQuestion(richText).question).toBe("ask ^a/x");
	const content = convertToLlm([message])[0]!.content;
	expect(content).toContainEqual(image);
	expect(content).toContainEqual({ type: "text", text: expect.stringContaining('ask <MDL id="2" agent="m2"') });
});
