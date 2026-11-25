import { afterEach, describe, expect, it, vi } from "bun:test";
import { decodeGatewayJobId, encodeGatewayJobId } from "@oh-my-pi/pi-ai/providers/video-server";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { type Gateway, startGateway, type UpstreamCall } from "./helpers/tai7";

const VIDEO_BYTES = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
const UPSTREAM_JOB = "https://openrouter.ai/api/v1/videos/job-upstream-123";

const videoModel = (id: string, api: Api = "openrouter-video", kind?: "video"): Model<Api> =>
	buildModel({
		id,
		name: id,
		api,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: null,
		maxTokens: null,
		...(kind && { kind }),
	} satisfies ModelSpec<Api>);

function answer({ url, method }: UpstreamCall): Response {
	if (url.endsWith("/videos") && method === "POST") {
		return Response.json({ id: "job-upstream-123", polling_url: UPSTREAM_JOB, status: "pending" }, { status: 202 });
	}
	if (url === UPSTREAM_JOB) {
		return Response.json({
			id: "job-upstream-123",
			generation_id: "generation-456",
			polling_url: UPSTREAM_JOB,
			status: "completed",
			unsigned_urls: [`${UPSTREAM_JOB}/content?index=0`],
			usage: { cost: 0.4, is_byok: false },
		});
	}
	if (url.endsWith("/videos/job-upstream-123/content")) {
		return new Response(VIDEO_BYTES, {
			headers: { "Content-Type": "video/mp4", "Content-Length": String(VIDEO_BYTES.byteLength) },
		});
	}
	return Response.json({ error: { message: "unexpected upstream request" } }, { status: 500 });
}

const SUBMISSION = {
	prompt: "A lighthouse in a storm",
	duration: 8,
	resolution: "1080p",
	aspect_ratio: "16:9",
	frame_images: [
		{ type: "image_url", image_url: { url: "https://example.com/first.png" }, frame_type: "first_frame" },
	],
	generate_audio: true,
	seed: 42,
};

describe("auth-gateway asynchronous video generation", () => {
	let gw: Gateway | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await gw?.close();
		gw = undefined;
	});
	const boot = async (failedModelFallback?: Model<Api>) => {
		gw = await startGateway({
			keys: { openrouter: "openrouter-secret" },
			models: [
				videoModel("google/veo-3.1", "openrouter-video", "video"),
				videoModel("openrouter/auto", "openrouter"),
			],
			fallbackModels: failedModelFallback && (() => [failedModelFallback]),
			upstream: call =>
				failedModelFallback && call.method === "POST" && call.json?.model === "google/veo-3.1"
					? new Response("unavailable", { status: 503 })
					: answer(call),
		});
		return gw;
	};
	/** Submits SUBMISSION and returns the stateless gateway job id. */
	async function submit(harness: Gateway): Promise<string> {
		const response = await harness.post("/v1/videos", { model: "openrouter/google/veo-3.1", ...SUBMISSION });
		expect(response.status).toBe(202);
		const { id } = (await response.json()) as { id: string };
		return id;
	}

	it("does not submit a fallback video job that the stateless poll route cannot resolve", async () => {
		const harness = await boot(videoModel("fallback-only", "openrouter-video", "video"));
		const response = await harness.post("/v1/videos", { model: "openrouter/google/veo-3.1", ...SUBMISSION });
		expect(response.status).toBe(503);
		expect(await response.json()).not.toHaveProperty("polling_url");
		expect(harness.calls).toHaveLength(1);
	});

	it("submits with the broker credential and returns a stateless gateway job id", async () => {
		const harness = await boot();
		const response = await harness.post("/v1/videos", { model: "openrouter/google/veo-3.1", ...SUBMISSION });
		expect(response.status).toBe(202);
		const body = (await response.json()) as { id: string };
		expect(decodeGatewayJobId(body.id)).toEqual({
			provider: "openrouter",
			modelId: "google/veo-3.1",
			upstreamId: "job-upstream-123",
		});
		expect(body).toMatchObject({ status: "pending", polling_url: `${harness.url}/v1/videos/${body.id}` });
		expect(harness.calls).toMatchObject([
			{
				url: "https://openrouter.ai/api/v1/videos",
				method: "POST",
				auth: "Bearer openrouter-secret",
				json: { model: "google/veo-3.1", ...SUBMISSION },
			},
		]);
	});

	it("polls upstream, rewrites content URLs, and records reported completion cost", async () => {
		const harness = await boot();
		const observed: object[] = [];
		vi.spyOn(harness.storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		const id = await submit(harness);
		const response = await harness.get(`/v1/videos/${id}`, { "x-omp-app": "video-client" });
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			id,
			status: "completed",
			polling_url: `${harness.url}/v1/videos/${id}`,
			generation_id: "generation-456",
			unsigned_urls: [`${harness.url}/v1/videos/${id}/content`],
			usage: { cost: 0.4 },
		});
		expect(harness.calls.at(-1)).toMatchObject({
			url: UPSTREAM_JOB,
			method: "GET",
			auth: "Bearer openrouter-secret",
		});
		expect(observed).toMatchObject([{ provider: "openrouter", model: "google/veo-3.1", costUsd: 0.4 }]);
	});

	it("streams content bytes and the upstream media type", async () => {
		const harness = await boot();
		const response = await harness.get(`/v1/videos/${await submit(harness)}/content`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("video/mp4");
		expect(response.headers.get("content-length")).toBe(String(VIDEO_BYTES.byteLength));
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(VIDEO_BYTES);
		expect(harness.calls.at(-1)).toMatchObject({ url: `${UPSTREAM_JOB}/content`, auth: "Bearer openrouter-secret" });
	});

	it("rejects garbage ids, unknown encoded models, and models on the wrong API before upstream dispatch", async () => {
		const harness = await boot();
		const garbage = await harness.get("/v1/videos/not-base64!");
		expect(garbage.status).toBe(400);
		expect(await garbage.json()).toMatchObject({ error: { code: 400, type: "invalid_request_error" } });
		const unknown = encodeGatewayJobId({ provider: "missing", modelId: "video", upstreamId: "job-1" });
		expect((await harness.get(`/v1/videos/${unknown}`)).status).toBe(404);
		const wrongApi = encodeGatewayJobId({ provider: "openrouter", modelId: "openrouter/auto", upstreamId: "job-1" });
		const response = await harness.get(`/v1/videos/${wrongApi}`);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { message: expect.stringContaining("does not support video") },
		});
		expect(harness.calls).toHaveLength(0);
	});
});
