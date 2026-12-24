import { afterEach, describe, expect, it, vi } from "bun:test";
import { decodeGatewayJobId, encodeGatewayJobId } from "@oh-my-pi/pi-ai/providers/video-server";
import { pollVideo, submitVideo } from "@oh-my-pi/pi-ai/video";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { isRecord } from "@oh-my-pi/pi-utils";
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
	const boot = async () => {
		gw = await startGateway({
			keys: { openrouter: "openrouter-secret" },
			models: [
				videoModel("google/veo-3.1", "openrouter-video", "video"),
				videoModel("openrouter/auto", "openrouter"),
			],
			upstream: answer,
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

	it.each(["completed", "failed"])("handles a %s OpenAI-compatible gateway video job", async status => {
		const baseUrl = "https://gateway.example.com/v1";
		const upstreamId = "video_opaque";
		const upstreamJob = `${baseUrl}/videos/${upstreamId}`;
		const failure = { code: "generation_failed", message: "The video could not be generated" };
		await using harness = await startGateway({
			keys: { "compat-gateway": "gateway-secret" },
			models: [{ ...videoModel("movie", "openrouter-video", "video"), provider: "compat-gateway", baseUrl }],
			upstream: ({ url, method, json }) => {
				if (url === `${baseUrl}/videos` && method === "POST") {
					expect(json).toEqual({ model: "movie", prompt: "A lighthouse in a storm" });
					return Response.json({ id: upstreamId, object: "video", status: "queued", error: null, usage: null });
				}
				if (url === upstreamJob && method === "GET") {
					return Response.json({
						id: upstreamId,
						object: "video",
						status,
						error: status === "failed" ? failure : null,
						usage: { duration_seconds: 4 },
					});
				}
				if (url === `${upstreamJob}/content` && method === "GET") {
					return new Response(VIDEO_BYTES, { headers: { "Content-Type": "video/mp4" } });
				}
				return new Response(null, { status: 404 });
			},
		});
		const response = await harness.post("/v1/videos", {
			model: "compat-gateway/movie",
			prompt: "A lighthouse in a storm",
		});
		expect(response.status).toBe(202);
		const submitted = await response.json();
		if (!isRecord(submitted) || typeof submitted.id !== "string") throw new Error("Missing gateway video job id");
		const { id } = submitted;
		const polled = await harness.get(`/v1/videos/${id}`);
		expect(polled.status).toBe(200);
		if (status === "failed") {
			expect(await polled.json()).toMatchObject({ status, error: failure.message });
		} else {
			expect(await polled.json()).toMatchObject({ status });
			const content = await harness.get(`/v1/videos/${id}/content`);
			expect(new Uint8Array(await content.arrayBuffer())).toEqual(VIDEO_BYTES);
		}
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

describe("video request headers", () => {
	it("sends one Authorization and one Content-Type when the model configures them in lowercase", async () => {
		const sent: Headers[] = [];
		const fetchImpl: FetchImpl = async (_input, init) => {
			sent.push(new Headers(init?.headers));
			return Response.json({ id: "job-1", status: "queued" });
		};
		const model: Model<Api> = {
			...videoModel("movie", "openrouter-video", "video"),
			headers: { authorization: "Bearer configured", "content-type": "application/json" },
		};
		const options = { apiKey: "k", fetch: fetchImpl };
		await submitVideo(model, { prompt: "A lighthouse" }, options);
		await pollVideo(model, "job-1", options);

		expect(sent.map(headers => headers.get("authorization"))).toEqual(["Bearer configured", "Bearer configured"]);
		expect(sent[0]?.get("content-type")).toBe("application/json");
	});
});
