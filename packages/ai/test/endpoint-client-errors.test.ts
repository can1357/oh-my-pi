import { expect, it } from "bun:test";
import { embed } from "@oh-my-pi/pi-ai/embeddings";
import { transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import { pollVideo } from "@oh-my-pi/pi-ai/video";
import type { Api, FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { captureFetch, modelFixture } from "./helpers/uai9";

function model(api: Api, id: string, kind: "embedding" | "stt" | "video") {
	return modelFixture({
		id,
		api,
		kind,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		contextWindow: null,
		maxTokens: null,
	});
}

const embedding = model("openai-embeddings", "text-embedding-3-small", "embedding");
const input = { input: "hi", encodingFormat: "float" } as const;
const failing =
	(body: string): FetchImpl =>
	async () =>
		new Response(body, { status: 400, statusText: "Bad Request" });

it.each([
	['{"error":{"message":"quota exceeded","code":"insufficient_quota"}}', "quota exceeded", "insufficient_quota"],
	['{"error":"model overloaded"}', "model overloaded", undefined],
	['{"error":{"message":"","type":"server_error"}}', "Bad Request", undefined],
	['{"error":{"code":"bad_input","message":null},"message":"bad file"}', "bad file", "bad_input"],
	["upstream timed out", "upstream timed out", undefined],
] as const)("normalizes embeddings failure %s", async (body, detail, code) => {
	await expect(embed(embedding, input, { apiKey: "k", fetch: failing(body) })).rejects.toMatchObject({
		message: `openrouter/text-embedding-3-small embeddings API error (400): ${detail}`,
		status: 400,
		...(code ? { code } : {}),
	});
});

it("uses a top-level message for transcription and status text for an empty video error", async () => {
	await expect(
		transcribeAudio(
			model("openai-transcriptions", "whisper-1", "stt"),
			{ audio: new Uint8Array([1, 2, 3]), mimeType: "audio/wav", responseFormat: "json" },
			{ apiKey: "k", fetch: failing('{"message":"unsupported audio"}') },
		),
	).rejects.toThrow("transcription API error (400): unsupported audio");
	await expect(
		pollVideo(model("openrouter-video", "veo", "video"), "job-1", {
			apiKey: "k",
			fetch: failing('{"error":""}'),
		}),
	).rejects.toThrow("video API error (400): Bad Request");
});

it("uses a flat quota error's code to retry with a sibling credential", async () => {
	const { fetch, requests } = captureFetch(({ headers }) =>
		headers.get("authorization") === "Bearer exhausted"
			? Response.json({ message: "Request rejected", code: "insufficient_quota" }, { status: 429 })
			: Response.json({
					model: embedding.id,
					data: [{ index: 0, embedding: [0.5] }],
					usage: { prompt_tokens: 1, total_tokens: 1 },
				}),
	);
	const result = await embed(embedding, input, {
		apiKey: info => (info.error === undefined ? "exhausted" : "sibling"),
		fetch,
	});
	expect(result.embeddings).toEqual([{ index: 0, embedding: [0.5] }]);
	expect(requests.map(request => request.headers.get("authorization"))).toEqual([
		"Bearer exhausted",
		"Bearer sibling",
	]);
});
