import { describe, expect, it } from "bun:test";
import { convertInteractionSteps } from "@oh-my-pi/pi-ai/providers/google-interactions";
import { convertMessages as convertGoogle } from "@oh-my-pi/pi-ai/providers/google-shared";
import { convertMessages as convertCompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { NON_AUDIO_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { Api, Context, Model, UserContentBlock } from "@oh-my-pi/pi-ai/types";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

const AUDIO: UserContentBlock = { type: "audio", mimeType: "audio/mpeg", data: "QVVESU8=" };
const VIDEO: UserContentBlock = {
	type: "video",
	videoId: "vid_1",
	sourcePath: "local://clip.mp4",
	mimeType: "video/mp4",
	preview: { type: "image", mimeType: "image/png", data: "U0hFRVQ=" },
	data: "VklERU8=",
};

function model<T extends Api>(api: T, input: Model["input"]): Model<T> {
	return { ...testModel(api, "host", "m", { baseUrl: "https://example.com", reasoning: false }), input };
}

/** Two parallel tool calls whose first result carries `media`, after a user turn that carries it too. */
function context(target: Model, media: UserContentBlock[]): Context {
	const call = (id: string) => ({ type: "toolCall" as const, id, name: "read", arguments: {} });
	const origin = { api: target.api, provider: target.provider, model: target.id };
	return {
		messages: [
			{ role: "user", content: [{ type: "text", text: "look" }, ...media], timestamp: 1 },
			assistantMessage([call("call_1"), call("call_2")], origin),
			toolResultMessage("call_1", "", { toolName: "read", content: media }),
			toolResultMessage("call_2", "done", { toolName: "read" }),
		],
	};
}

describe("inline audio and video on the wire", () => {
	it("Gemini gets clips inline, those of tool results after the whole batch", () => {
		const target = model("google-generative-ai", ["text", "image", "audio", "video"]);
		const contents = convertGoogle(target, context(target, [AUDIO, VIDEO]));
		const clips = [
			{ inlineData: { mimeType: "audio/mpeg", data: "QVVESU8=" } },
			{ inlineData: { mimeType: "video/mp4", data: "VklERU8=" } },
		];
		expect(contents[0]?.parts).toEqual([{ text: "look" }, ...clips]);
		expect(contents.at(-2)?.parts?.map(part => part.functionResponse?.response)).toEqual([
			{ output: "(see attached media)" },
			{ output: "done" },
		]);
		expect(contents.at(-1)).toEqual({ role: "user", parts: [{ text: "Tool result media:" }, ...clips] });
	});

	it("Interactions gets the same as user input steps", () => {
		const target = model("google-interactions", ["text", "image", "audio", "video"]);
		const steps = convertInteractionSteps(target, context(target, [AUDIO, VIDEO]));
		const clips = [
			{ type: "audio", mime_type: "audio/mpeg", data: "QVVESU8=" },
			{ type: "video", mime_type: "video/mp4", data: "VklERU8=" },
		];
		expect(steps[0]).toEqual({ type: "user_input", content: [{ type: "text", text: "look" }, ...clips] } as never);
		expect(steps.slice(-3).map(step => step.type)).toEqual(["function_result", "function_result", "user_input"]);
		expect(steps.at(-1)).toEqual({
			type: "user_input",
			content: [{ type: "text", text: "Tool result media:" }, ...clips],
		} as never);
	});

	it("Chat Completions gets video_url and input_audio", () => {
		const target = model("openai-completions", ["text", "image", "audio", "video"]);
		const messages = convertCompletions(target, context(target, [AUDIO, VIDEO]), target.compat);
		const clips = [
			{ type: "input_audio", input_audio: { data: "QVVESU8=", format: "mp3" } },
			{ type: "video_url", video_url: { url: "data:video/mp4;base64,VklERU8=" } },
		];
		expect(messages[0]?.content).toEqual([{ type: "text", text: "look" }, ...clips] as never);
		expect(messages.at(-1)?.content).toEqual([
			{ type: "text", text: "Attached media from tool result:" },
			...clips,
		] as never);
	});

	it("OpenRouter's Responses API gets input_video and input_audio, those of tool results after the whole batch", () => {
		const target = model("openrouter", ["text", "image", "audio", "video"]);
		const input = buildResponsesInput({
			model: target,
			context: context(target, [AUDIO, VIDEO]),
			strictResponsesPairing: true,
			supportsImageDetailOriginal: false,
		});
		const audio = { type: "input_audio", audio_url: "data:audio/mpeg;base64,QVVESU8=" };
		const video = { type: "input_video", video_url: "data:video/mp4;base64,VklERU8=" };
		expect(input[0]).toMatchObject({ role: "user", content: [{ type: "input_text", text: "look" }, audio, video] });
		expect(input.slice(-3)).toMatchObject([
			{ type: "function_call_output" },
			{ type: "function_call_output" },
			{ role: "user", content: [{ type: "input_text" }, audio, { type: "input_text" }, video] },
		]);
	});

	it("a Responses model or route that takes no inline video gets the contact sheet of a loaded clip", () => {
		for (const target of [
			model("openrouter", ["text", "image"]),
			model("openai-responses", ["text", "image", "video"]),
			model("openai-codex-responses", ["text", "image", "video"]),
		]) {
			const sent = buildResponsesInput({
				model: target,
				context: context(target, [VIDEO]),
				strictResponsesPairing: true,
				supportsImageDetailOriginal: false,
			});
			// Once from the user's message, once from the tool result.
			expect(JSON.stringify(sent).split("U0hFRVQ=")).toHaveLength(3);
			expect(JSON.stringify(sent)).not.toContain("VklERU8=");
		}
	});

	it("a model without audio or video gets the contact sheet and a note, never the bytes", () => {
		for (const api of ["google-generative-ai", "openai-completions"] as const) {
			const target = model(api, ["text", "image"]);
			const sent = JSON.stringify(
				target.api === "openai-completions"
					? convertCompletions(
							target as Model<"openai-completions">,
							context(target, [AUDIO, VIDEO]),
							(target as Model<"openai-completions">).compat,
						)
					: convertGoogle(target as Model<"google-generative-ai">, context(target, [AUDIO, VIDEO])),
			);
			expect(sent).toContain("U0hFRVQ=");
			expect(sent).toContain(JSON.stringify(NON_AUDIO_PLACEHOLDER).slice(1, -1));
			expect(sent).not.toContain("VklERU8=");
			expect(sent).not.toContain("QVVESU8=");
		}
	});
});
