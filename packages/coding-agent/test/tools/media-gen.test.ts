import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MEDIA_KINDS } from "@oh-my-pi/pi-coding-agent/stencil/media-roster";
import type { SavedMedia } from "@oh-my-pi/pi-coding-agent/tools/media-files";
import { runMediaJobAction, type MediaJobAction } from "@oh-my-pi/pi-coding-agent/tools/media/job";
import { createMediaPrelude } from "@oh-my-pi/pi-coding-agent/tools/media/prelude-definition";
import type { MediaAvailability, MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { getEvalDocTopics } from "@oh-my-pi/pi-coding-agent/tools/eval-doc-topics";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { defaultPresenter } from "../../src/ui/tools/default";
import { mediaGenPresenter } from "../../src/ui/tools/media-gen";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { toolPresenter } from "../../src/ui/tools/registry";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { plainToolRows } from "../ui/tools/screens";

const PNG = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3);
const MODEL = "fal/veo3.1";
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

const EMPTY: MediaAvailability = { image: undefined, speechTts: [], speechStt: [], openrouterVideo: false, kinds: [] };
const HOSTED: MediaAvailability = { ...EMPTY, kinds: MEDIA_KINDS };

function prelude(available: MediaAvailability) {
	return createMediaPrelude({
		available: () => available,
		context: () => {
			throw new Error("no request expected");
		},
	});
}

describe("media guide", () => {
	it("publishes only the methods supported by the session", () => {
		const methods = prelude({ ...EMPTY, image: "explicit", speechStt: ["local-inference"], openrouterVideo: true });
		const topics = getEvalDocTopics({ preludes: [methods] });
		expect(topics.media).toContain("help://eval/media.image");
		expect(topics.media).not.toMatch(/media\.(job|audio|mesh)|removeBg|speak/);
		expect(topics["media.image"]).toContain("`model` is required");
		expect(topics["media.image"]).not.toContain("removeBg");
		expect(topics["media.video"]).toContain("media.video.gen");
		expect(topics["media.video"]).not.toContain("media.video.edit");
		expect(topics["media.speech"]).toContain("media.speech.transcribe");
		expect(topics["media.speech"]).not.toContain("media.speech.speak");
		expect(topics["media.job"]).toBeUndefined();
		expect(prelude(EMPTY).enabled?.()).toBe(false);
	});

	it("links every hosted namespace to instructions for each of its actions", () => {
		const full = prelude(HOSTED);
		const topics = getEvalDocTopics({ preludes: [full] });
		for (const match of full.documentation.matchAll(/`media\.(\w+)`: ([\w, ]+) → `help:\/\/eval\/media\.\1`/g)) {
			for (const method of match[2]!.split(", ")) {
				expect(topics[`media.${match[1]}`]).toContain(`media.${match[1]}.${method}(`);
			}
		}
		expect(topics.media).toContain("help://eval/media.job");
		expect(topics["media.job"]).toContain("media.job.submit(");
		expect(topics["media.mesh"]).toContain("media.mesh.rig(");
		expect(topics["media.image"]).toContain("media.image.removeBg(");
		expect(topics["media.audio"]).toContain("media.audio.fromVideo(");
	});
});

describe("hosted media models", () => {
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
				if (route === `GET /v1/media/models/${MODEL}`) {
					const file = { type: "string" };
					const properties = {
						prompt: { type: "string" },
						image_url: file,
						reference_image_urls: { type: "array", items: file },
						clips: { type: "array", items: { type: "object", properties: { video_url: file } } },
						loras: { type: "array", items: { type: "object", properties: { path: file } } },
					};
					return Response.json({ id: MODEL, input_schema: { type: "object", properties } });
				}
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

	async function call(
		{ op, ...params }: { op: MediaJobAction; [field: string]: unknown },
		signal?: AbortSignal,
		logins: string[] = [TOKEN],
	) {
		const auth = createInMemoryAuthStorage();
		await auth.credentials.set(
			"stencil",
			logins.map(key => ({ type: "api_key" as const, key })),
		);
		const ctx: MediaContext = {
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: new ModelRegistry(auth),
			model: undefined,
			settings: Settings.isolated(),
		};
		const result = await runMediaJobAction(op, params, ctx, signal);
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		return { result, text };
	}

	it.each<[string, unknown[], Record<string, unknown>]>([
		["audio.sfx", ["boom", { outputPath: "private/boom.wav" }], {}],
		["image.gen", ["rain"], { output_path: " private/rain.png " }],
		["job.get", [{ jobId: "job_1" }, { saveTo: "private/" }], {}],
		["job.run", [MODEL, { prompt: "rain" }], { out: "private" }],
		["speech.speak", ["hello", { model: "fal/gemini-tts" }], { file_path: "private/voice.wav" }],
		["mesh.gen", ["kettle"], { output: "private/kettle.glb" }],
		["video.gen", ["rain"], { save_to: "private/rain.mp4" }],
	])("%s requests approval before sending work with restricted output", async (op, args, kwargs) => {
		const cwd = dir.path();
		await fs.mkdir(dir.join("private"));
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": [dir.join("private")],
		});
		const auth = createInMemoryAuthStorage();
		await auth.credentials.set("stencil", [{ type: "api_key", key: TOKEN }]);
		const ctx: MediaContext = {
			settings,
			model: undefined,
			sessionManager: SessionManager.inMemory(cwd),
			modelRegistry: new ModelRegistry(auth),
		};
		const media = createMediaPrelude({ available: () => HOSTED, context: () => ctx });
		const session = {
			cwd,
			settings,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			getEvalPreludes: () => [media],
		};
		const invoke = (op: string, args: unknown[], kwargs = {}) =>
			invokeEvalPrelude("media", { op, args, kwargs }, { session, toolCallId: "media-test" });
		answer = () => refusal(400, "invalid", "unexpected submission");
		await expect(invoke(op, args, kwargs)).rejects.toThrow("requires approval");
		answer = () => Response.json(job("running"));
		expect(seen).toHaveLength(0);
		const allowed = await invoke("job.get", ["job_1", { outputPath: "public/", wait: false }]);
		expect(allowed.details).toMatchObject({ status: "running" });
	});

	it.each<[string, unknown[]]>([
		["job.submit", [MODEL, { prompt: "rain" }]],
		["job.cancel", ["job_1"]],
	])("%s saves nothing, so a restricted outputPath does not hold it up", async (op, args) => {
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"tools.restrictedFolders": [dir.join("private")],
		});
		const auth = createInMemoryAuthStorage();
		await auth.credentials.set("stencil", [{ type: "api_key", key: TOKEN }]);
		const ctx: MediaContext = {
			settings,
			model: undefined,
			sessionManager: SessionManager.inMemory(dir.path()),
			modelRegistry: new ModelRegistry(auth),
		};
		const media = createMediaPrelude({ available: () => HOSTED, context: () => ctx });
		answer = () => Response.json(job("queued"));
		const { details } = await invokeEvalPrelude(
			"media",
			{ op, args: [...args, { outputPath: "private/a.mp4" }] },
			{
				session: {
					cwd: dir.path(),
					settings,
					hasUI: false,
					getSessionFile: () => null,
					getSessionSpawns: () => null,
					getEvalPreludes: () => [media],
				},
				toolCallId: "media-test",
			},
		);
		expect(details).toMatchObject({ jobId: "job_1" });
	});

	it("refuses a missing input before making a billed request", async () => {
		await expect(call({ op: "run", model: MODEL })).rejects.toThrow("input");
		expect(seen).toEqual([]);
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
		expect(result.details).toMatchObject({ files: [{ path: dir.join("chair-2.glb") }] });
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
		expect(seen.map(request => request.route)).toEqual([`GET /v1/media/models/${MODEL}`]);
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

	it.each(["run", "submit"] as const)("cancels a job when abort interrupts %s before the handle arrives", async op => {
		const abort = new AbortController();
		// The abort lands before the answer that names the job.
		answer = route => {
			if (route === "POST /v1/media/jobs") abort.abort();
			return Response.json(job("queued"));
		};
		await expect(call({ op, model: MODEL, input: {} }, abort.signal)).rejects.toThrow();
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
		const { result } = await call({ op: "get", id: "job_1", output_path: "late.mp4" });
		expect(await Bun.file(dir.join("late.mp4")).text()).toBe("mp4-bytes");
		expect(result.details).toMatchObject({ status: "succeeded", model: MODEL, jobId: "job_1" });
		expect(new Set(seen.map(request => request.route))).toEqual(new Set(["GET /v1/media/jobs/job_1", "GET /file"]));
	});

	it("leaves a job it did not start running when the call is aborted", async () => {
		const abort = new AbortController();
		answer = route => {
			if (sent(route).length === 2) abort.abort();
			return Response.json(job("running"));
		};
		await expect(call({ op: "get", id: "job_1" }, abort.signal)).rejects.toThrow();
		expect(new Set(seen.map(request => request.route))).toEqual(new Set(["GET /v1/media/jobs/job_1"]));
	});

	it("finds a job another stored login started, and polls it as that login", async () => {
		answer = () => {
			if (seen.at(-1)?.headers.get("authorization") !== "Bearer owner")
				return refusal(404, "not_found", "No such job.");
			return Response.json(seen.length < 4 ? job("running") : job("succeeded", { result: { text: "done" } }));
		};
		expect((await call({ op: "get", id: "job_1" }, undefined, ["other", "owner"])).text).toContain("done");
		await expect(call({ op: "get", id: "job_1" }, undefined, ["other"])).rejects.toThrow("No such job.");
	});

	it("names the job op when it loses track of a job", async () => {
		answer = route =>
			route === "POST /v1/media/jobs" ? Response.json(job("running")) : refusal(403, "forbidden", "No access.");
		await expect(call({ op: "run", model: MODEL, input: {} })).rejects.toThrow('media.job.get("job_1")');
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
		await expect(run()).rejects.toThrow("prompt is required. Check the input against media.job.schema().");
		expect(sent("POST /v1/media/jobs")).toHaveLength(3);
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

	it("reads to look models up and writes for everything else", () => {
		const { approval } = prelude(HOSTED);
		if (typeof approval !== "function") throw new Error("expected approval by op");
		const operations = ["job.models", "job.schema", "job.run", "job.get", "job.submit", "job.cancel", "image.gen"];
		expect(operations.filter(op => approval({ op }) === "read")).toEqual(["job.models", "job.schema"]);
	});
});

describe("generate_media card", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	function rows(result: { text: string; details?: { files: SavedMedia[] }; isError?: boolean }): string {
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
		const saved = rows({ text: "raw", details: { files: [{ path: file, size: 2048 }] } });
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
