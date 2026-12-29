import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaKind } from "@oh-my-pi/pi-coding-agent/stencil/media-roster";
import {
	type MediaAvailability,
	type MediaGenDetails,
	type MediaGenParams,
	mediaGenTool,
} from "@oh-my-pi/pi-coding-agent/tools/media-gen";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema/wire";
import { defaultPresenter } from "../../src/ui/tools/default";
import { mediaGenPresenter } from "../../src/ui/tools/media-gen";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { toolPresenter } from "../../src/ui/tools/registry";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { plainToolRows } from "../ui/tools/screens";

const PNG = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);
const MODEL = "fal/fal-ai/veo3.1";
const TOKEN = "sk-omp-test";

interface Seen {
	route: string;
	headers: Headers;
	bytes: Uint8Array;
}

/** A job answer with the contract's required fields. */
function job(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "job_1", object: "media.job", model: MODEL, kind: "video", status, outputs: [], error: null, ...extra };
}

function refusal(status: number, type: string, message: string, extra: Record<string, unknown> = {}): Response {
	return Response.json({ error: { type, message, ...extra } }, { status });
}

const ALL_KINDS: MediaKind[] = ["image", "video", "audio", "tts", "3d", "stt"];
const hostedTool = mediaGenTool({ image: undefined, speech: [], kinds: ALL_KINDS })!;

describe("generate_media shape", () => {
	/** Everything the model reads about the tool in this state. */
	function shape(available: MediaAvailability) {
		const tool = mediaGenTool(available);
		if (!tool) throw new Error("expected a tool");
		const schema = toolWireSchema({ name: tool.name, description: tool.description, parameters: tool.parameters });
		const properties = schema.properties as Record<string, { enum?: string[] }>;
		return {
			text: `${tool.description}\n${JSON.stringify(schema)}`,
			fields: Object.keys(properties).sort(),
			ops: properties.op?.enum,
			kinds: properties.kind?.enum,
			required: schema.required,
		};
	}
	const imageFields = (
		"action aspect_ratio changes composition image_size images " + "lighting model scene style subject text"
	).split(" ");
	const hostedFields = ["cursor", "id", "input", "kind", "model", "op", "output_path", "query"];

	it("is absent when nothing can be generated", () => {
		expect(mediaGenTool({ image: undefined, speech: [], kinds: [] })).toBeUndefined();
	});

	it("offers only the image request when only image models are available", () => {
		const { fields, required, text } = shape({ image: "default", speech: [], kinds: [] });
		expect(fields).toEqual(imageFields);
		expect(required).toEqual(["subject"]);
		expect(text).not.toMatch(/\bop\b|video|3d|audio|music|speech|transcript|\bfal\b|upload|\bjob|hosted|omp pass/i);
		expect(shape({ image: "explicit", speech: [], kinds: [] }).required).toEqual(["subject", "model"]);
	});

	it("offers only what each speech backend can use when speech is all there is", () => {
		const local = shape({ image: undefined, speech: ["local-inference"], kinds: [] });
		expect(local.fields).toEqual(["output_path", "text"]);
		expect(local.required).toEqual(["text"]);
		expect(local.text).not.toMatch(/\bop\b|image|video|xai|mp3|\bjob|hosted|omp pass/i);

		const cloud = shape({ image: undefined, speech: ["openai-speech"], kinds: [] });
		expect(cloud.fields).toEqual(["output_path", "text", "voice"]);
		expect(cloud.text).not.toMatch(/xai|on-device/i);

		const xai = shape({ image: undefined, speech: ["local-inference", "xai-tts"], kinds: [] });
		expect(xai.fields).toEqual(["bit_rate", "language", "output_path", "sample_rate", "text", "voice"]);
		expect(xai.text).toContain("eve (default)");
	});

	it("offers speech beside the other operations, sharing their fields", () => {
		const { fields, ops, required, text } = shape({
			image: "explicit",
			speech: ["local-inference"],
			kinds: ["video"],
		});
		expect(ops).toEqual(["image", "speech", "models", "schema", "run", "job"]);
		expect(fields).toEqual([...new Set([...imageFields, ...hostedFields])].sort());
		expect(required).toEqual(["op"]);
		expect(text).toContain("image: text to render; speech: what to say (required)");
		expect(shape({ image: "default", speech: ["local-inference"], kinds: [] }).ops).toEqual(["image", "speech"]);
	});

	it("offers only hosted models of the available kinds without an image model", () => {
		const { fields, ops, kinds, text } = shape({ image: undefined, speech: [], kinds: ["video", "3d"] });
		expect(fields).toEqual(hostedFields);
		expect(ops).toEqual(["models", "schema", "run", "job"]);
		expect(kinds).toEqual(["video", "3d"]);
		expect(text).toContain("video, 3D models");
		expect(text).not.toMatch(/image|audio|music|speech|transcript|subject/i);
	});

	it("offers images and hosted models under one op when both are available", () => {
		const { fields, ops, kinds, required, text } = shape({ image: "default", speech: [], kinds: ["video", "3d"] });
		expect(fields).toEqual([...new Set([...imageFields, ...hostedFields])].sort());
		expect(ops).toEqual(["image", "models", "schema", "run", "job"]);
		expect(kinds).toEqual(["video", "3d"]);
		expect(required).toEqual(["op"]);
		expect(text).not.toMatch(/audio|music|speech|transcript/i);
	});

	it("is the same tool, byte for byte, for the same availability", () => {
		const available: MediaAvailability = { image: "default", speech: ["xai-tts"], kinds: ["video", "tts"] };
		expect(mediaGenTool({ ...available, kinds: [...available.kinds] })).toBe(mediaGenTool(available));
		expect(shape(available).text).toBe(shape(available).text);
	});
});

describe("generate_media hosted models", () => {
	let dir: TempDir;
	let seen: Seen[];
	let answer: (route: string, url: URL) => Response | Promise<Response>;
	let server: Bun.Server<undefined>;
	let origin: string;
	const savedOrigin = Bun.env.STENCIL_CLOUD_URL;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-generate-media-");
		seen = [];
		server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				const route = `${request.method} ${url.pathname}`;
				seen.push({ route, headers: request.headers, bytes: await request.bytes() });
				return answer(route, url);
			},
		});
		origin = `http://127.0.0.1:${server.port}`;
		Bun.env.STENCIL_CLOUD_URL = origin;
	});

	afterEach(async () => {
		if (savedOrigin === undefined) delete Bun.env.STENCIL_CLOUD_URL;
		else Bun.env.STENCIL_CLOUD_URL = savedOrigin;
		await server.stop(true);
		dir.removeSync();
	});

	const sent = (route: string) => seen.filter(request => request.route === route);
	const bodyOf = (request: Seen | undefined) => JSON.parse(new TextDecoder().decode(request?.bytes));

	async function call(params: MediaGenParams, signal?: AbortSignal, logins: string[] = [TOKEN]) {
		const auth = createInMemoryAuthStorage();
		await auth.credentials.set(
			"stencil",
			logins.map(key => ({ type: "api_key" as const, key })),
		);
		const progress: string[] = [];
		const ctx: CustomToolContext = {
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: new ModelRegistry(auth),
			model: undefined,
			settings: Settings.isolated(),
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const onUpdate = (partial: { content: { type: string; text?: string }[] }) => {
			progress.push(partial.content[0]?.text ?? "");
		};
		const { content, details, isError } = await hostedTool.execute("call", params, onUpdate, ctx, signal);
		const result = { content, details: details as MediaGenDetails | undefined, isError };
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		return { result, text, progress };
	}

	it("lists models by search and kind, and reads one model's schema", async () => {
		const schema = { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] };
		const row = { id: MODEL, name: "Veo 3.1", kind: "video", category: "text-to-video", description: "Video" };
		answer = (_route, url) => {
			if (url.pathname !== "/v1/media/models") return Response.json({ ...row, input_schema: schema });
			expect(Object.fromEntries(url.searchParams)).toEqual({ q: "veo", kind: "video", limit: "20" });
			return Response.json({ data: [row], next_cursor: "p2" });
		};
		const listing = await call({ op: "models", query: "veo", kind: "video" });
		expect(listing.text).toContain(MODEL);
		expect(listing.text).toContain("cursor=p2");
		expect(JSON.parse((await call({ op: "schema", model: `stencil/${MODEL}` })).text)).toEqual(schema);
		expect(seen.at(-1)?.route).toBe(`GET /v1/media/models/${MODEL}`);
	});

	it("submits once, polls to the end, saves every output and shows images", async () => {
		let polls = 0;
		answer = route => {
			if (route === "POST /v1/media/jobs") {
				return Response.json(job("queued", { queue_position: 3 }), { status: 202 });
			}
			if (route === "GET /v1/media/jobs/job_1") {
				if (++polls === 1) return Response.json(job("running"));
				return Response.json(
					job("succeeded", {
						outputs: [
							{ url: `${origin}/files/a`, content_type: "video/mp4", file_name: null, field: "video" },
							{ url: `${origin}/files/b`, content_type: null, file_name: "../../thumb.png", field: "thumbnail" },
						],
					}),
				);
			}
			return route === "GET /files/a" ? new Response("mp4-bytes") : new Response(PNG);
		};
		const run = await call({ op: "run", model: MODEL, input: { prompt: "waves" }, output_path: "out/" });

		expect(run.progress).toEqual(["Queued (position 3)", "Running", "Job succeeded"]);
		expect(sent("POST /v1/media/jobs")).toHaveLength(1);
		const submit = sent("POST /v1/media/jobs")[0];
		expect(bodyOf(submit)).toEqual({ model: MODEL, input: { prompt: "waves" } });
		expect(submit?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
		expect(submit?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		expect(sent("GET /files/a")[0]?.headers.get("authorization")).toBeNull();
		expect(await Bun.file(dir.join("out/video.mp4")).text()).toBe("mp4-bytes");
		expect((await fs.readdir(dir.join("out"))).sort()).toEqual(["thumb.png", "video.mp4"]);
		expect(run.text).toContain(path.join("out", "video.mp4"));
		expect(run.result.content.slice(1).map(block => block.type)).toEqual(["image"]);
	});

	it("gives a named file the extension the model returned and leaves earlier files alone", async () => {
		await Bun.write(dir.join("chair.glb"), "earlier");
		answer = route =>
			route === "POST /v1/media/jobs"
				? Response.json(
						job("succeeded", {
							outputs: [{ url: `${origin}/f`, content_type: "model/gltf-binary", field: "m" }],
						}),
					)
				: new Response("glb-bytes");
		const { result } = await call({ op: "run", model: MODEL, input: {}, output_path: "chair.obj" });
		expect(result.details?.files?.map(file => path.basename(file.path))).toEqual(["chair-2.glb"]);
		expect(await Bun.file(dir.join("chair.glb")).text()).toBe("earlier");
	});

	it("uploads every local input, small or large, straight to storage without the login", async () => {
		const large = new Uint8Array(5 * 1024 * 1024);
		large.set(new TextEncoder().encode("\0\0\0\x20ftypisom"));
		await Bun.write(dir.join("small.png"), PNG);
		await Bun.write(dir.join("large.mp4"), large);
		let uploads = 0;
		answer = (route, url) => {
			if (route === "POST /v1/media/uploads") {
				const id = ++uploads;
				const { content_type } = bodyOf(seen.at(-1));
				return Response.json(
					{
						upload_url: `${origin}/bucket/${id}?signature=x`,
						headers: { "Content-Type": content_type, "X-Amz-Meta": "m" },
						url: `https://bucket.example/read/${id}?secret=y`,
						expires_at: 1,
					},
					{ status: 201 },
				);
			}
			if (url.pathname.startsWith("/bucket/")) return new Response(null);
			return Response.json(job("succeeded", { result: { text: "done" } }));
		};
		const input = {
			prompt: "small.png",
			image_url: "small.png",
			reference_image_urls: ["small.png", "https://example.com/remote.png"],
			clips: [{ video_url: "large.mp4" }],
			loras: [{ path: "owner/repo" }],
		};
		const { text } = await call({ op: "run", model: MODEL, input });

		expect(sent("POST /v1/media/uploads").map(bodyOf)).toEqual([
			{ content_type: "image/png", size: PNG.length },
			{ content_type: "video/mp4", size: large.length },
		]);
		const puts = [...sent("PUT /bucket/1"), ...sent("PUT /bucket/2")];
		expect(puts.map(put => [put.headers.get("content-type"), put.headers.get("content-length")])).toEqual([
			["image/png", String(PNG.length)],
			["video/mp4", String(large.length)],
		]);
		expect(Buffer.compare(puts[0]!.bytes, PNG)).toBe(0);
		expect(Buffer.compare(puts[1]!.bytes, large)).toBe(0);
		for (const { headers } of puts) {
			expect(headers.get("x-amz-meta")).toBe("m");
			for (const name of ["authorization", "x-stencil-client", "x-session-id"]) expect(headers.get(name)).toBeNull();
		}
		expect(bodyOf(sent("POST /v1/media/jobs")[0]).input).toEqual({
			...input,
			image_url: "https://bucket.example/read/1?secret=y",
			reference_image_urls: ["https://bucket.example/read/1?secret=y", "https://example.com/remote.png"],
			clips: [{ video_url: "https://bucket.example/read/2?secret=y" }],
		});
		expect(text).toContain("done");
		expect(text).not.toContain("secret");
	});

	it("rejects an input file it cannot send before anything is uploaded or billed", async () => {
		await Bun.write(dir.join("notes.txt"), "text");
		answer = () => new Response(null, { status: 500 });
		const run = (image_url: string) => call({ op: "run", model: MODEL, input: { image_url } });
		await expect(run("missing.png")).rejects.toThrow("Input file not found: missing.png (image_url)");
		await expect(run("notes.txt")).rejects.toThrow("Cannot send 'notes.txt'");
		await expect(run("data:image/png;base64,AAAA")).rejects.toThrow("pass its path instead");
		expect(seen).toEqual([]);
	});

	it("cancels the job when the call is aborted while polling", async () => {
		const abort = new AbortController();
		answer = route => {
			if (route === "GET /v1/media/jobs/job_1") abort.abort();
			return Response.json(job("running"));
		};
		await expect(call({ op: "run", model: MODEL, input: {} }, abort.signal)).rejects.toThrow();
		expect(sent("POST /v1/media/jobs/job_1/cancel")).toHaveLength(1);
	});

	it("cancels the job a submission makes after the call was aborted", async () => {
		const abort = new AbortController();
		// The abort lands before the answer that names the job.
		answer = route => {
			if (route === "POST /v1/media/jobs") abort.abort();
			return Response.json(job("queued"));
		};
		await expect(call({ op: "run", model: MODEL, input: {} }, abort.signal)).rejects.toThrow();
		expect(sent("POST /v1/media/jobs/job_1/cancel")).toHaveLength(1);
	});

	it("fetches a job started earlier, waiting for it to end, without submitting anything", async () => {
		let polls = 0;
		answer = route => {
			if (route === "GET /file") return new Response("mp4-bytes");
			return Response.json(
				++polls === 1
					? job("running")
					: job("succeeded", { outputs: [{ url: `${origin}/file`, content_type: "video/mp4", field: "video" }] }),
			);
		};
		const { result, progress } = await call({ op: "job", id: "job_1", output_path: "late.mp4" });
		expect(progress).toEqual(["Running", "Job succeeded"]);
		expect(await Bun.file(dir.join("late.mp4")).text()).toBe("mp4-bytes");
		expect(result.details).toMatchObject({ op: "job", model: MODEL, jobId: "job_1" });
		expect(new Set(seen.map(request => request.route))).toEqual(new Set(["GET /v1/media/jobs/job_1", "GET /file"]));
	});

	it("leaves a job it did not start running when the call is aborted", async () => {
		const abort = new AbortController();
		answer = route => {
			if (sent(route).length === 2) abort.abort();
			return Response.json(job("running"));
		};
		await expect(call({ op: "job", id: "job_1" }, abort.signal)).rejects.toThrow();
		expect(new Set(seen.map(request => request.route))).toEqual(new Set(["GET /v1/media/jobs/job_1"]));
	});

	it("finds a job another stored login started, and polls it as that login", async () => {
		answer = () => {
			if (seen.at(-1)?.headers.get("authorization") !== "Bearer owner")
				return refusal(404, "not_found", "No such job.");
			return Response.json(seen.length < 4 ? job("running") : job("succeeded", { result: { text: "done" } }));
		};
		expect((await call({ op: "job", id: "job_1" }, undefined, ["other", "owner"])).text).toContain("done");
		await expect(call({ op: "job", id: "job_1" }, undefined, ["other"])).rejects.toThrow("No such job.");
	});

	it("names the job op when it loses track of a job", async () => {
		answer = route =>
			route === "POST /v1/media/jobs" ? Response.json(job("running")) : refusal(403, "forbidden", "No access.");
		await expect(call({ op: "run", model: MODEL, input: {} })).rejects.toThrow("op=job id=job_1");
	});

	it("retries an unconfirmed submission under the same idempotency key", async () => {
		answer = route =>
			sent(route).length === 1
				? refusal(409, "idempotency_conflict", "still starting")
				: Response.json(job("succeeded", { result: { ok: true } }));
		await call({ op: "run", model: MODEL, input: {} });
		const keys = sent("POST /v1/media/jobs").map(request => request.headers.get("idempotency-key"));
		expect(keys).toHaveLength(2);
		expect(new Set(keys).size).toBe(1);
	});

	it("reports a failed job with the model's reason", async () => {
		answer = () => Response.json(job("failed", { error: { type: "model_error", message: "NSFW content" } }));
		await expect(call({ op: "run", model: MODEL, input: {} })).rejects.toThrow(
			`${MODEL} failed (job job_1): NSFW content`,
		);
	});

	it("explains refusals, naming when the media budget resets, and submits once", async () => {
		const run = () => call({ op: "run", model: MODEL, input: {} });
		answer = () => refusal(429, "plan_limit", "Over budget.", { window: "30d", resetsAt: "2027-01-05T09:30:00Z" });
		await expect(run()).rejects.toThrow("Over budget. The omp pass media budget resets at 2027-01-05 09:30 UTC.");
		answer = () => refusal(503, "billing_outcome_unknown", "Unknown.");
		await expect(run()).rejects.toThrow("Do not send this request again.");
		answer = () => refusal(422, "invalid_request", "prompt is required.");
		await expect(run()).rejects.toThrow("prompt is required. Check the input against op=schema.");
		expect(seen).toHaveLength(3);
	});

	it("hands over the link of a paid output that cannot be saved", async () => {
		answer = route =>
			route === "GET /gone"
				? new Response(null, { status: 410 })
				: Response.json(job("succeeded", { outputs: [{ url: `${origin}/gone`, field: "video" }] }));
		const { result, text } = await call({ op: "run", model: MODEL, input: {}, output_path: "clip.mp4" });
		expect(result.isError).toBe(true);
		expect(text).toContain(`${origin}/gone (HTTP 410)`);
		expect(await fs.readdir(dir.path())).toEqual([]);
	});

	it("asks for write approval only to run a model", () => {
		const { approval } = hostedTool;
		if (typeof approval !== "function") throw new Error("expected approval by op");
		const reads = ["models", "schema", "run", "job", "image"].filter(op => approval({ op }) === "read");
		expect(reads).toEqual(["models", "schema"]);
	});
});

describe("generate_media card", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	function rows(result: { text: string; details?: MediaGenDetails; isError?: boolean }): string {
		const call = new ToolCall({
			id: "media-1",
			name: "generate_media",
			presenter: mediaGenPresenter,
			args: { op: "run", model: "fal/\x1b[31mveo\tx" },
		});
		call.setExecutionStarted();
		call.updateResult(
			{ content: [{ type: "text", text: result.text }], details: result.details, isError: result.isError },
			false,
		);
		return plainToolRows(call, env, 160).join("\n");
	}

	it("shortens home paths and strips control characters from paths, errors and the head", () => {
		const home = process.env.HOME;
		if (!home) throw new Error("HOME is unset");
		const file = `${home}/clips/a\x1b[2J\tb.mp4`;
		const saved = rows({ text: "raw", details: { op: "run", files: [{ path: file, size: 2048 }] } });
		const failed = rows({ text: `Cannot send '${file}'\tnow`, isError: true });
		for (const drawn of [saved, failed]) {
			expect(drawn).toContain("~/clips/a");
			expect(drawn).not.toContain(home);
			expect(drawn).not.toContain("\t");
			expect(drawn).not.toContain("\x1b");
		}
	});

	it("draws a generate_image call from a saved session with its subject and result", () => {
		const presenter = toolPresenter("generate_image") ?? defaultPresenter;
		const call = new ToolCall({ id: "old", name: "generate_image", presenter, args: { subject: "alpine lake" } });
		const text = "Provider: xai\nGenerated 1 image(s):\n  /tmp/omp-image-1.png";
		call.updateResult({ content: [{ type: "text", text }], details: { provider: "xai", imageCount: 1 } }, false);
		const drawn = plainToolRows(call, env, 160).join("\n");
		expect(drawn).toContain("alpine lake");
		expect(drawn).toContain("/tmp/omp-image-1.png");
	});
});
