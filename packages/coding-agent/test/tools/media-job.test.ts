import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createContext, runInContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import {
	mediaJobCancel,
	mediaJobGet,
	mediaJobModels,
	mediaJobRun,
	mediaJobSchema,
	mediaJobSubmit,
	runMediaJobAction,
} from "@oh-my-pi/pi-coding-agent/tools/media/job";
import { createMediaPrelude } from "@oh-my-pi/pi-coding-agent/tools/media/prelude-definition";
import { mediaSchemaCache } from "@oh-my-pi/pi-coding-agent/tools/media/schema-cache";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MODEL = "fal/veo3.1";
const TOKEN = "sk-omp-test";
const PNG = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);

const RUN_SCHEMA: Record<string, unknown> = {
	type: "object",
	required: ["prompt", "image_url"],
	properties: {
		prompt: { type: "string" },
		image_url: { type: "string" },
		sync_mode: { type: "boolean", default: false },
		duration: { type: "string", enum: ["4s", "8s"], default: "8s" },
		seed: { anyOf: [{ type: "integer" }, { type: "null" }] },
	},
};

const ROW = {
	id: MODEL,
	name: "Test Video",
	kind: "video",
	category: "image-to-video",
	description: "A test video model",
};

function detail(schema: Record<string, unknown> = RUN_SCHEMA): Record<string, unknown> {
	return { ...ROW, input_schema: schema };
}

function job(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "job_1", object: "media.job", model: MODEL, kind: "video", status, outputs: [], error: null, ...extra };
}

function refusal(status: number, type: string, message: string): Response {
	return Response.json({ error: { type, message } }, { status });
}

function textOf(result: AgentToolResult<Record<string, unknown>>): string {
	const parts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

describe("media.job", () => {
	let dir: TempDir;
	let seen: Array<{ route: string; url: URL; headers: Headers; bytes: Uint8Array }>;
	let answer: (route: string, url: URL) => Response | Promise<Response>;
	let server: Bun.Server<undefined>;
	let origin: string;
	let ctx: MediaContext;
	const savedOrigin = Bun.env.STENCIL_CLOUD_URL;

	beforeEach(async () => {
		dir = TempDir.createSync("@omp-media-job-");
		seen = [];
		server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const route = `${request.method} ${url.pathname}`;
				seen.push({ route, url, headers: request.headers, bytes: await request.bytes() });
				return answer(route, url);
			},
		});
		origin = `http://127.0.0.1:${server.port}`;
		Bun.env.STENCIL_CLOUD_URL = origin;
		mediaSchemaCache.invalidate(MODEL);
		const auth = createInMemoryAuthStorage();
		await auth.credentials.set("stencil", [{ type: "api_key" as const, key: TOKEN }]);
		ctx = {
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: new ModelRegistry(auth),
			model: undefined,
			settings: Settings.isolated(),
		};
	});

	afterEach(async () => {
		mediaSchemaCache.invalidate(MODEL);
		if (savedOrigin === undefined) delete Bun.env.STENCIL_CLOUD_URL;
		else Bun.env.STENCIL_CLOUD_URL = savedOrigin;
		await server.stop(true);
		dir.removeSync();
	});

	const sent = (route: string) => seen.filter(request => request.route === route);
	const bodyOf = (request: { bytes: Uint8Array } | undefined): Record<string, unknown> => {
		if (!request) return {};
		return JSON.parse(new TextDecoder().decode(request.bytes)) as Record<string, unknown>;
	};

	it("collects a job in the generated JS prelude and previews only saved non-raster media when silent", async () => {
		const files = ["scene.glb", "clip.mp4", "voice.wav", "still.png", "captions.txt"];
		answer = (_route, url) => {
			if (url.pathname === "/v1/media/jobs/job_1") {
				const outputs = files.map(file => ({ url: `${origin}/${file}`, file_name: file }));
				return Response.json(job("succeeded", { outputs }));
			}
			return new Response(url.pathname.endsWith(".png") ? PNG : "output");
		};
		const definition = createMediaPrelude({
			available: () => ({
				image: undefined,
				speechTts: [],
				speechStt: [],
				openrouterVideo: false,
				kinds: ["video"],
			}),
			context: () => ctx,
		});
		const paths: string[] = [];
		const logs: string[] = [];
		const session = {
			cwd: dir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
		};
		const kernel = createContext({
			__omp_log__: (_level: string, value: string) => logs.push(value),
			__omp_prelude__: async (_name: string, parameters: unknown) => {
				const result = await definition.invoke(parameters, {
					session,
					toolCallId: "collect",
					onMedia: path => paths.push(path),
				});
				expect(result.content.map(block => block.type)).toEqual(["image"]);
				return { details: result.details, text: "" };
			},
		});
		runInContext(definition.javascript, kernel);
		const result = await runInContext(`media.job.get({jobId:"job_1"}, {outputPath:"results/", silent:true})`, kernel);
		expect(result).toMatchObject({ status: "succeeded", jobId: "job_1" });
		expect(paths).toEqual(["scene.glb", "clip.mp4", "voice.wav"].map(file => dir.join("results", file)));
		expect(logs).toEqual([]);
		expect(sent("POST /v1/media/jobs")).toHaveLength(0);
	});

	it("lists models with healed kind/category/limit and dispatches actions", async () => {
		answer = (route, url) => {
			if (route === "GET /v1/media/models") {
				if (url.searchParams.get("limit") === "20") return Response.json({ data: [], next_cursor: "next" });
				return Response.json({ data: [ROW], next_cursor: null });
			}
			return refusal(404, "model_not_found", "missing");
		};

		const result = await runMediaJobAction(
			"models",
			{ query: "veo", kind: "vid", category: "image_to_video", limit: 999 },
			ctx,
		);
		const first = seen[0]?.url;
		expect(first?.searchParams.get("q")).toBe("veo");
		expect(first?.searchParams.get("kind")).toBe("video");
		expect(first?.searchParams.get("category")).toBe("image-to-video");
		expect(first?.searchParams.get("limit")).toBe("200");
		const details = result.details ?? {};
		expect((details.models as Array<{ id: string }>)[0]?.id).toBe(MODEL);
		expect(details.nextCursor).toBeUndefined();
		expect(textOf(result)).toContain("fal/veo3.1: Test Video (video, image-to-video)");

		const silent = await mediaJobModels({ kind: "speech", category: "Text To Speech", silent: true }, ctx);
		const second = seen[1]?.url;
		expect(second?.searchParams.get("kind")).toBe("tts");
		expect(second?.searchParams.get("category")).toBe("text-to-speech");
		expect(second?.searchParams.get("limit")).toBe("20");
		expect(silent.content).toEqual([]);
		expect(silent.details?.nextCursor).toBe("next");
		expect(textOf(silent)).toBe("");

		await expect(mediaJobModels({ kind: "nonsense" }, ctx)).rejects.toThrow("Unknown media kind");
		await expect(runMediaJobAction("bogus", {}, ctx)).rejects.toThrow("Unknown media.job action");
	});

	it("returns schema metadata, summary, and caches repeated requests", async () => {
		let modelGets = 0;
		const withAlternatives: Record<string, unknown> = {
			...RUN_SCHEMA,
			anyOf: [{ required: ["image_url"], properties: { image_url: {} } }],
		};
		answer = route => {
			if (route === `GET /v1/media/models/${MODEL}`) {
				modelGets++;
				return Response.json(detail(withAlternatives));
			}
			return refusal(404, "model_not_found", "missing");
		};
		const first = await mediaJobSchema({ model: "stencil/fal-ai/veo3.1" }, ctx);
		const second = await mediaJobSchema({ model: MODEL, silent: true }, ctx);
		expect(modelGets).toBe(1);
		const details = first.details!;
		expect(details.model).toBe(MODEL);
		expect(details.name).toBe("Test Video");
		expect(details.kind).toBe("video");
		expect(details.category).toBe("image-to-video");
		expect(details.required).toEqual(["prompt", "image_url"]);
		expect(details.requiredAlternatives).toEqual([["image_url"]]);
		expect(details.schema).toEqual(withAlternatives);
		expect(String(details.summary)).toContain("Fields (* = required):");
		expect(String(details.summary)).toContain("- prompt*: string");
		expect(String(details.summary)).toContain("Requires one of: image_url");
		expect(textOf(first)).toBe(String(details.summary));
		expect(second.content).toEqual([]);
		expect(second.details?.summary).toBe(details.summary);
	});

	it("runs a healed job with a local upload, extracts deliverables and inlines images", async () => {
		await fs.writeFile(path.join(dir.path(), "in.png"), PNG);
		let submittedInput: Record<string, unknown> | undefined;
		answer = (route, url) => {
			if (route === "GET /v1/media/models/fal/veo3.1") return Response.json(detail());
			if (route === "POST /v1/media/uploads") {
				const body = bodyOf(seen.find(request => request.route === route));
				expect(body.content_type).toBe("image/png");
				return Response.json({
					upload_url: `${origin}/upload/ticket`,
					headers: { "X-Upload": "yes" },
					url: `${origin}/files/uploaded.png`,
				});
			}
			if (route === "PUT /upload/ticket") return new Response(null, { status: 200 });
			if (route === "POST /v1/media/jobs") {
				const body = bodyOf(seen.filter(request => request.route === route).at(-1));
				submittedInput = body.input as Record<string, unknown>;
				return Response.json(
					job("succeeded", {
						outputs: [
							{
								url: `${origin}/files/frame.png`,
								content_type: "image/png",
								file_name: "frame.png",
								field: "images[0]",
							},
						],
					}),
				);
			}
			if (route === "GET /files/frame.png") return new Response(PNG, { headers: { "Content-Type": "image/png" } });
			return refusal(404, "model_not_found", `unexpected ${route} ${url.pathname}`);
		};

		const result = await mediaJobRun(
			{
				model: "stencil/fal-ai/veo3.1",
				input: { prompt: "waves", imageUrl: "in.png", sync_mode: true, duration: "4s", seed: "42" },
				outputPath: "out/",
			},
			ctx,
		);
		expect(submittedInput).toEqual({
			prompt: "waves",
			image_url: `${origin}/files/uploaded.png`,
			duration: "4s",
			seed: 42,
		});
		const details = result.details!;
		expect(details.provider).toBe("fal");
		expect(details.model).toBe(MODEL);
		expect(details.jobId).toBe("job_1");
		expect(details.status).toBe("succeeded");
		const files = details.files;
		expect(files).toHaveLength(1);
		expect(files[0]?.path).toBe(path.join(dir.path(), "out", "frame.png"));
		expect(files[0]?.contentType).toBe("image/png");
		expect(files[0]?.size).toBe(PNG.length);
		expect(files[0]?.field).toBe("images[0]");
		expect(Array.isArray(details.adjustments)).toBe(true);
		expect((details.adjustments as string[]).some(note => note.includes("stripped boolean 'sync_mode'"))).toBe(true);
		expect(result.content.some(block => block.type === "image")).toBe(true);
		expect(textOf(result)).toContain("Saved 1 file(s):");
		expect(textOf(result)).toContain("Adjusted:");
		expect(await fs.stat(path.join(dir.path(), "out", "frame.png"))).toBeDefined();
	});

	it("submits without waiting, reports status, errors and cancellation", async () => {
		let current: Record<string, unknown> = job("running", { queue_position: 1 });
		answer = route => {
			if (route === `GET /v1/media/models/${MODEL}`) return Response.json(detail());
			if (route === "POST /v1/media/jobs")
				return Response.json(job("queued", { queue_position: 3 }), { status: 202 });
			if (route === "GET /v1/media/jobs/job_1") return Response.json(current);
			if (route === "POST /v1/media/jobs/job_1/cancel") return Response.json(job("cancelled"));
			return refusal(404, "model_not_found", `unexpected ${route}`);
		};

		const submitted = await mediaJobSubmit(
			{ model: MODEL, input: { prompt: "waves", image_url: "https://example.com/x.png" } },
			ctx,
		);
		expect(submitted.details).toEqual({ jobId: "job_1", model: MODEL, status: "queued", queuePosition: 3 });
		expect(textOf(submitted)).toContain("Status: queued");

		const running = await mediaJobGet({ id: "job_1", wait: "false" }, ctx);
		expect(running.details).toEqual({
			jobId: "job_1",
			model: MODEL,
			status: "running",
			files: [],
			queuePosition: 1,
		});

		current = job("failed", { error: { type: "upstream_error", message: "boom" } });
		const failed = await mediaJobGet({ id: "job_1", wait: false }, ctx);
		expect(failed.details?.status).toBe("failed");
		expect(failed.details?.error).toBe("boom");
		expect(failed.details?.files).toEqual([]);

		const cancelled = await mediaJobCancel({ id: "job_1" }, ctx);
		expect(cancelled.details).toEqual({ jobId: "job_1", model: MODEL, status: "cancelled" });
		expect(textOf(cancelled)).toContain("cancelled");
	});

	it("waits for a running job and delivers non-file text and raw details", async () => {
		let polls = 0;
		answer = route => {
			if (route === "GET /v1/media/jobs/job_text") {
				polls++;
				if (polls === 1) return Response.json({ ...job("running", { id: "job_text" }), queue_position: 0 });
				return Response.json(
					job("succeeded", {
						id: "job_text",
						outputs: [],
						result: { text: "hello transcript" },
					}),
				);
			}
			return refusal(404, "model_not_found", `unexpected ${route}`);
		};

		const result = await mediaJobGet({ id: "job_text", wait: true }, ctx);
		expect(polls).toBe(2);
		const details = result.details ?? {};
		expect(details.files).toEqual([]);
		expect(details.text).toBe("hello transcript");
		expect(details.raw).toEqual({ text: "hello transcript" });
		expect(details.status).toBe("succeeded");
		expect(details.provider).toBe("fal");
		expect(textOf(result)).toContain("hello transcript");
	});

	it("invalidates the schema cache after a 422 invalid_request refusal", async () => {
		let modelGets = 0;
		let submitAttempts = 0;
		answer = route => {
			if (route === `GET /v1/media/models/${MODEL}`) {
				modelGets++;
				return Response.json(detail());
			}
			if (route === "POST /v1/media/jobs") {
				submitAttempts++;
				return refusal(422, "invalid_request", "bad input");
			}
			return refusal(404, "model_not_found", `unexpected ${route}`);
		};

		await expect(
			mediaJobRun({ model: MODEL, input: { prompt: "waves", image_url: "https://example.com/x.png" } }, ctx),
		).rejects.toThrow("bad input");
		expect(submitAttempts).toBe(1);
		expect(modelGets).toBe(1);

		await mediaJobSchema({ model: MODEL }, ctx);
		expect(modelGets).toBe(2);
		await mediaJobSchema({ model: MODEL }, ctx);
		expect(modelGets).toBe(2);
	});

	it("honors heal:false while still stripping boolean sync_mode", async () => {
		answer = route => {
			if (route === `GET /v1/media/models/${MODEL}`) return Response.json(detail());
			if (route === "POST /v1/media/jobs") return Response.json(job("queued"));
			return refusal(404, "model_not_found", `unexpected ${route}`);
		};
		await mediaJobSubmit(
			{
				model: MODEL,
				input: { prompt: "waves", image_url: "https://example.com/x.png", sync_mode: true, extra_knob: 5 },
				heal: false,
			},
			ctx,
		);
		const body = bodyOf(sent("POST /v1/media/jobs")[0]);
		expect(body.input).toEqual({
			prompt: "waves",
			image_url: "https://example.com/x.png",
			extra_knob: 5,
		});
	});

	it("cancels a submitted job when the waiting caller aborts", async () => {
		const submitted = Promise.withResolvers<void>();
		answer = route => {
			if (route === `GET /v1/media/models/${MODEL}`) return Response.json(detail());
			if (route === "POST /v1/media/jobs") {
				submitted.resolve();
				return Response.json(job("queued"));
			}
			if (route === "GET /v1/media/jobs/job_1") return Response.json(job("running"));
			if (route === "POST /v1/media/jobs/job_1/cancel") return Response.json(job("cancelled"));
			return refusal(404, "model_not_found", `unexpected ${route}`);
		};
		const controller = new AbortController();
		const run = mediaJobRun(
			{
				model: MODEL,
				input: { prompt: "waves", image_url: "https://example.com/x.png" },
			},
			ctx,
			controller.signal,
		);
		await submitted.promise;
		controller.abort();
		await expect(run).rejects.toThrow();
		expect(sent("POST /v1/media/jobs/job_1/cancel")).toHaveLength(1);
	});
});
