import { expect, it } from "bun:test";
import { convertAnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic";
import { transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai/types";
import { assistant } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";

const model = testModel("anthropic-messages", "anthropic", "claude-opus-4-7", { baseUrl: "https://api.anthropic.com" });
const user = (content: UserMessage["content"], timestamp = 0): UserMessage => ({ role: "user", content, timestamp });
const thinking = (signature: string) => ({
	type: "thinking" as const,
	thinking: "reasoning",
	thinkingSignature: signature,
});
const partial = (stopReason: AssistantMessage["stopReason"], text?: string) =>
	assistant(text ? [thinking("sig_partial"), { type: "text", text }] : [thinking("sig_partial")], {
		model: model.id,
		stopReason,
		timestamp: 1,
	});

it("drops length-truncated thinking-only replay so empty input cannot leave adjacent assistants", () => {
	const fresh = assistant(
		[
			thinking("sig_fresh"),
			{ type: "text", text: "answer" },
			{ type: "toolCall", id: "toolu_fresh", name: "read", arguments: { path: "x" } },
		],
		{ model: model.id, stopReason: "toolUse", timestamp: 3 },
	);
	const messages = [user("question"), partial("length"), user([{ type: "text", text: "" }], 2), fresh];
	expect(transformMessages(messages, model).filter(message => message.role === "assistant")).toEqual([fresh]);
	const wire = convertAnthropicMessages(messages, model, false);
	const assistants = wire.filter(turn => turn.role === "assistant");
	expect(assistants).toHaveLength(1);
	expect(assistants[0]?.content).toContainEqual({ type: "thinking", thinking: "reasoning", signature: "sig_fresh" });
});

it("drops an errored thinking-only turn without injecting a synthetic note", () => {
	const before = user("do a thing");
	const after = user("try again", 2);
	expect(transformMessages([before, partial("error"), after], model)).toEqual([before, after]);
});

it("keeps length-truncated answers that contain visible text", () => {
	const before = user("answer me");
	const answer = partial("length", "partial answer cut off mid-");
	expect(transformMessages([before, answer], model)).toEqual([before, answer]);
});
