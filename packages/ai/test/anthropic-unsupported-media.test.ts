import { expect, it } from "bun:test";
import { convertAnthropicMessages, streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { AssistantMessage, DeveloperMessage, Message } from "@oh-my-pi/pi-ai/types";
import { testModel, userMessage } from "./helpers/uai7";
import { assistantTurn } from "./helpers/uai8";

const model = testModel({
	id: "claude-haiku-5-5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	input: ["text", "image"],
});
const data = "AAAAIGZ0eXBpc29t";
const image = (mimeType: string) => ({ type: "image" as const, data, mimeType });
const attachment = (mimeType: string) => userMessage([{ type: "text", text: "describe" }, image(mimeType)]);
const user = userMessage("continue", 2);
const answer = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") =>
	assistantTurn({
		api: model.api,
		provider: model.provider,
		model: model.id,
		content,
		stopReason,
		timestamp: 1,
	});
const developer = (content: DeveloperMessage["content"], options?: Partial<DeveloperMessage>): DeveloperMessage => ({
	role: "developer",
	content,
	attribution: "agent",
	timestamp: 2,
	...options,
});
const kickoff = () => developer([image("image/heic")], { synthetic: true });
const marker = (mimeType: string) => ({ type: "text" as const, text: `[unsupported image: ${mimeType}]` });
const warning = (mimeType: string) => `${mimeType} attachments are not supported here`;
const encode = (messages: Message[], compact = false) =>
	convertAnthropicMessages(messages, model, false, compact ? { compactionRequest: { filesDueBefore: 0 } } : undefined);

it.each(["video/mp4", "application/pdf", "image/heic"])(
	"rejects an unsupported attachment on the live turn: %s",
	mime => {
		expect(() => encode([attachment(mime)])).toThrow(warning(mime));
	},
);

it.each([
	["first guided-goal kickoff", () => [kickoff()]],
	["later guided-goal kickoff", () => [user, answer([{ type: "text", text: "ok" }]), kickoff()]],
	[
		"user followed by a reminder",
		() => [attachment("image/heic"), developer("<system-reminder>todo updated</system-reminder>")],
	],
] as const)("still rejects HEIC during %s", (_case, messages) => {
	expect(() => encode(messages())).toThrow(warning("image/heic"));
});

it("sends JPEG bytes and normalizes the JPG alias", () => {
	expect(encode([attachment("image/jpg")]).at(-1)?.content).toContainEqual({
		type: "image",
		source: { type: "base64", media_type: "image/jpeg", data },
	});
});

it("demotes attachments only outside the live turn, including during compaction and user-initiated continue", () => {
	expect(encode([attachment("video/mp4"), answer([{ type: "text", text: "ok" }]), user])[0]?.content).toContainEqual(
		marker("video/mp4"),
	);
	expect(encode([attachment("video/mp4")], true)[0]?.content).toContainEqual(marker("video/mp4"));
	const failed = { ...answer([], "error"), errorMessage: warning("image/heic") };
	const resume = developer("continue", { synthetic: true, userInitiated: true });
	expect(encode([attachment("image/heic"), failed, resume])[0]?.content).toContainEqual(marker("image/heic"));
});

it("puts the omission marker inside a tool result carrying unsupported media", () => {
	const call = answer([{ type: "toolCall", id: "toolu_1", name: "read", arguments: {} }], "toolUse");
	const wire = encode([
		user,
		call,
		{
			role: "toolResult",
			toolCallId: "toolu_1",
			toolName: "read",
			content: [image("video/mp4")],
			isError: false,
			timestamp: 2,
		},
	]);
	expect(wire.at(-1)?.content).toContainEqual(
		expect.objectContaining({ type: "tool_result", content: [marker("video/mp4")] }),
	);
});

it("surfaces validation as a stream error without dispatching", async () => {
	let sent = false;
	const reply = await streamAnthropic(
		model,
		{ messages: [attachment("video/mp4")] },
		{
			apiKey: "sk-ant-api-test",
			fetch: async () => {
				sent = true;
				return new Response(null, { status: 400 });
			},
		},
	).result();
	expect(reply.stopReason).toBe("error");
	expect(reply.errorMessage).toContain(warning("video/mp4"));
	expect(sent).toBe(false);
});
