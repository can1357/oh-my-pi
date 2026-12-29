import { afterEach, describe, expect, it } from "bun:test";
import { generateImage } from "@oh-my-pi/pi-ai";
import { isModelScopedLimit, MediaJobUnsettledError } from "@oh-my-pi/pi-ai/error";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { downloadVideo, pollVideo, submitVideo } from "@oh-my-pi/pi-ai/video";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { stencilModelBaseUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";

interface Seen {
	route: string;
	headers: Headers;
	body: unknown;
}

const servers: { stop(force?: boolean): unknown }[] = [];

afterEach(() => {
	for (const server of servers.splice(0)) server.stop(true);
});

/** A local HTTP server recording each request before `answer` responds. */
function serve(answer: (route: string) => Response): { origin: string; seen: Seen[] } {
	const seen: Seen[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const route = `${request.method} ${new URL(request.url).pathname}`;
			const text = await request.text();
			seen.push({ route, headers: request.headers, body: text ? JSON.parse(text) : undefined });
			return answer(route);
		},
	});
	servers.push(server);
	return { origin: `http://127.0.0.1:${server.port}`, seen };
}

function falModel(api: Api, id: string, origin: string, provider = "stencil"): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: stencilModelBaseUrl(api, origin),
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
	});
}

const options = { apiKey: "omp-token", sessionId: "session-1" };

function expectCloudHeaders(headers: Headers): void {
	expect(headers.get("authorization")).toBe("Bearer omp-token");
	expect(headers.get("x-stencil-client")).toBe(CLIENT_IDENTITY);
	expect(headers.get("x-session-id")).toBe("session-1");
}

const WAV = new Uint8Array(Buffer.from("RIFF\0\0\0\0WAVEfmt "));

describe("fal models over Stencil Cloud", () => {
	it("generates an image and keeps the type Cloud names", async () => {
		const cloud = serve(() =>
			Response.json({ created: 1, model: "m", data: [{ b64_json: "aW1hZ2U=", mime_type: "image/webp" }] }),
		);
		const model = falModel("openai-images", "fal/fal-ai/flux-2", cloud.origin);
		const { images } = await generateImage(model, { prompt: "a lighthouse" }, options);
		expect(images).toEqual([{ data: "aW1hZ2U=", mimeType: "image/webp" }]);
		expect(cloud.seen[0]).toMatchObject({
			route: "POST /v1/images/generations",
			body: { model: "fal/fal-ai/flux-2", prompt: "a lighthouse" },
		});
		expectCloudHeaders(cloud.seen[0].headers);
	});

	it("sends a fal image model only the controls the caller chose", async () => {
		const cloud = serve(() => Response.json({ data: [{ b64_json: "aW1hZ2U=" }] }));
		const model = falModel("openai-images", "fal/fal-ai/flux-2", cloud.origin);
		await generateImage(model, { prompt: "x" }, options);
		await generateImage(model, { prompt: "x", aspectRatio: "16:9" }, options);
		await generateImage(model, { prompt: "x", imageSize: "1536x1024" }, options);
		const base = { model: model.id, prompt: "x", n: 1, response_format: "b64_json" };
		expect(cloud.seen.map(request => request.body)).toEqual([
			base,
			{ ...base, aspect_ratio: "16:9" },
			{ ...base, size: "1536x1024" },
		]);
	});

	it("names a job that outlived its request, and sends the request once", async () => {
		const cloud = serve(() =>
			Response.json({ error: { type: "job_running", message: "still running", jobId: "job_9" } }, { status: 504 }),
		);
		const requests = [
			generateImage(falModel("openai-images", "fal/i", cloud.origin), { prompt: "x" }, options),
			synthesizeSpeech(falModel("openai-speech", "fal/s", cloud.origin), { text: "x", format: "mp3" }, options),
		];
		for (const result of await Promise.allSettled<unknown>(requests)) {
			const error = result.status === "rejected" ? result.reason : undefined;
			expect(error).toBeInstanceOf(MediaJobUnsettledError);
			expect(error).toMatchObject({ status: 504, code: "job_running", jobId: "job_9" });
			expect(error.message).toContain("job_9");
		}
		expect(cloud.seen).toHaveLength(2);
	});

	it("treats a video submit of unknown billing outcome as unsettled", async () => {
		const cloud = serve(() =>
			Response.json({ error: { type: "billing_outcome_unknown", message: "unknown" } }, { status: 503 }),
		);
		const submit = submitVideo(falModel("openrouter-video", "fal/v", cloud.origin), { prompt: "x" }, options);
		await expect(submit).rejects.toBeInstanceOf(MediaJobUnsettledError);
		expect(cloud.seen).toHaveLength(1);
	});

	it("synthesizes speech and reports the container the model returned", async () => {
		const cloud = serve(() => new Response(WAV, { headers: { "content-type": "audio/wav" } }));
		const model = falModel("openai-speech", "fal/fal-ai/gemini-tts", cloud.origin);
		const speech = await synthesizeSpeech(model, { text: "hello", format: "mp3", voice: "Kore" }, options);
		expect(speech.audio).toEqual(WAV);
		expect(speech).toMatchObject({ format: "wav", mimeType: "audio/wav" });
		expect(cloud.seen[0]).toMatchObject({
			route: "POST /v1/audio/speech",
			body: { model: "fal/fal-ai/gemini-tts", input: "hello", response_format: "mp3", voice: "Kore" },
		});
		expectCloudHeaders(cloud.seen[0].headers);
	});

	it("submits, polls and downloads a video without sending the login to the file host", async () => {
		const files = serve(() => new Response("mp4-bytes", { headers: { "content-type": "video/mp4" } }));
		const cloud = serve(route => {
			if (route === "POST /v1/videos") return Response.json({ id: "job_1", status: "pending" }, { status: 202 });
			if (route === "GET /v1/videos/job_1") return Response.json({ id: "job_1", status: "completed" });
			return new Response(null, { status: 302, headers: { location: `${files.origin}/out.mp4` } });
		});
		const model = falModel("openrouter-video", "fal/fal-ai/veo3.1", cloud.origin);
		const job = await submitVideo(model, { prompt: "waves", duration: 8 }, options);
		expect(await pollVideo(model, job.id, options)).toMatchObject({ status: "completed" });
		const content = await downloadVideo(model, job.id, options);
		expect(await new Response(content.body).text()).toBe("mp4-bytes");
		expect(content.contentType).toBe("video/mp4");

		expect(cloud.seen.map(request => request.route)).toEqual([
			"POST /v1/videos",
			"GET /v1/videos/job_1",
			"GET /v1/videos/job_1/content",
		]);
		expect(cloud.seen[0].body).toEqual({ model: "fal/fal-ai/veo3.1", prompt: "waves", duration: 8 });
		for (const request of cloud.seen) expectCloudHeaders(request.headers);
		expect(files.seen[0].headers.get("authorization")).toBeNull();
	});

	it("scopes a spent media budget to the media model, on Stencil only", async () => {
		const cloud = serve(() =>
			Response.json(
				{ error: { type: "plan_limit", message: "Media usage limit reached", window: "30d" } },
				{ status: 429 },
			),
		);
		const calls = (provider: string): Promise<unknown>[] => [
			generateImage(falModel("openai-images", "fal/i", cloud.origin, provider), { prompt: "x" }, options),
			synthesizeSpeech(
				falModel("openai-speech", "fal/s", cloud.origin, provider),
				{ text: "x", format: "mp3" },
				options,
			),
			submitVideo(falModel("openrouter-video", "fal/v", cloud.origin, provider), { prompt: "x" }, options),
		];
		const scoped = async (provider: string) =>
			(await Promise.allSettled(calls(provider))).map(
				result => result.status === "rejected" && isModelScopedLimit(result.reason),
			);
		expect(await scoped("stencil")).toEqual([true, true, true]);
		expect(await scoped("deepinfra")).toEqual([false, false, false]);
	});
});
