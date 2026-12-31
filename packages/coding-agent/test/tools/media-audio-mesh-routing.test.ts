/** Which backend `media.audio.*` and `media.mesh.*` run on, and what an extension's model receives: no real requests. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaKind } from "@oh-my-pi/pi-coding-agent/stencil/media-roster";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { type MediaAudioAction, runMediaAudioAction } from "@oh-my-pi/pi-coding-agent/tools/media/audio";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import type { MediaJobsDefinition } from "@oh-my-pi/pi-coding-agent/tools/media/extension-definition";
import { type MediaMeshAction, runMediaMeshAction } from "@oh-my-pi/pi-coding-agent/tools/media/mesh";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const text = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
	type: "object",
	properties,
	required,
});

const MODELS: MediaJobsDefinition["models"] = [
	{
		id: "song",
		name: "Acme Song",
		kind: "audio",
		inputSchema: object(
			{
				prompt: text,
				is_instrumental: { type: "boolean" },
				duration_ms: { type: "integer", minimum: 5000, maximum: 60000 },
				output_format: { type: "string", enum: ["url", "hex"] },
				format: { type: "string", enum: ["mp3", "wav"] },
				bitrate: { type: "integer", enum: [128, 192, 320] },
			},
			["prompt"],
		),
	},
	{ id: "noise", name: "Acme Noise", kind: "audio", inputSchema: object({ text }, ["text"]) },
	{ id: "split", name: "Acme Split", kind: "audio", inputSchema: object({ source: text }, ["source"]) },
	{
		id: "shape",
		name: "Acme Shape",
		kind: "3d",
		inputSchema: object({
			prompt: text,
			front_image: text,
			back_image: text,
			bbox: { type: "array", items: { type: "integer" } },
			polycount: { type: "integer" },
		}),
	},
	{ id: "words", name: "Acme Words", kind: "3d", inputSchema: object({ prompt: text }, ["prompt"]) },
	{
		id: "rigger",
		name: "Acme Rigger",
		kind: "3d",
		inputSchema: object({ mesh: text, animation_id: { type: "integer" } }, ["mesh"]),
	},
];

let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
/** Jobs the extension got. */
let submitted: { model: string; input: Record<string, unknown> }[];
let uploaded: string[];
/** Jobs Stencil Cloud got, and every request sent to it. */
let hostedJobs: { model: string; input: Record<string, unknown> }[];
let requests: string[];

const jobs = (overrides: Partial<MediaJobsDefinition> = {}): MediaJobsDefinition => ({
	models: MODELS,
	submit: async request => {
		submitted.push(request);
		return {
			id: "7",
			model: request.model,
			status: "succeeded",
			outputs: [{ data: new TextEncoder().encode("made"), contentType: "audio/mpeg", field: "vocals" }],
		};
	},
	get: async () => {
		throw new Error("the job had already ended");
	},
	upload: async file => {
		uploaded.push(file.path);
		return `https://acme.invalid/${uploaded.length}`;
	},
	...overrides,
});

const register = (mediaJobs = jobs()) =>
	registry.registerProvider("acme", { apiKey: "sk-acme", mediaJobs }, "ext-acme");

const hostedFetch: FetchImpl = async (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	requests.push(url.pathname);
	if (url.pathname.startsWith("/v1/media/models/")) {
		return Response.json({
			id: url.pathname.slice("/v1/media/models/".length),
			name: "Hosted",
			kind: "audio",
			category: "",
			description: "",
			input_schema: object({ prompt: text, image_url: text }),
		});
	}
	if (url.pathname === "/v1/media/jobs") {
		const job = JSON.parse(String(init?.body)) as (typeof hostedJobs)[number];
		hostedJobs.push(job);
		return Response.json({
			id: "job_1",
			model: job.model,
			status: "succeeded",
			outputs: [],
			result: {},
			error: null,
		});
	}
	throw new Error(`unexpected request to ${url}`);
};

beforeEach(() => {
	dir = TempDir.createSync("@omp-media-routing-");
	auth = createInMemoryAuthStorage();
	registry = new ModelRegistry(auth);
	submitted = [];
	uploaded = [];
	hostedJobs = [];
	requests = [];
});

afterEach(() => {
	registry.clearSourceRegistrations("ext-acme");
	auth.close();
	dir.removeSync();
});

interface Session {
	roles?: Record<string, string>;
	/** Kinds the Stencil login has; none: no login. */
	hosted?: readonly MediaKind[];
}

async function session({ roles = {}, hosted = [] }: Session) {
	if (hosted.length > 0) await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
	const settings = Settings.isolated({ modelRoles: roles });
	const ctx: MediaContext = {
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: registry,
		model: undefined,
		settings,
		fetch: hostedFetch,
	};
	return { ctx, available: mediaAvailability(settings, registry, undefined, hosted) };
}

async function audio(action: MediaAudioAction, params: Record<string, unknown>, options: Session = {}) {
	const { ctx, available } = await session(options);
	return (await runMediaAudioAction(action, params, available, "call", ctx)).details;
}

async function mesh(action: MediaMeshAction, params: Record<string, unknown>, options: Session = {}) {
	const { ctx, available } = await session(options);
	return (await runMediaMeshAction(action, params, available, "call", ctx)).details;
}

describe("backend selection", () => {
	it("runs the first usable role entry without a Stencil login and names its provider", async () => {
		register();
		const details = await audio(
			"music",
			{ prompt: "slow waltz" },
			{ roles: { music: "fal/elevenlabs/music, gone/song, acme/song", audio: "acme/noise" } },
		);
		expect(details).toMatchObject({ provider: "acme", model: "acme/song", jobId: "acme/7" });
		expect(submitted).toEqual([{ model: "song", input: { prompt: "slow waltz" } }]);
		expect(requests).toEqual([]);
	});

	it("gives sound effects the audio role and meshes the mesh role", async () => {
		register();
		const roles = { music: "acme/song", audio: "acme/noise", mesh: "acme/words" };
		expect((await audio("sfx", { prompt: "rain" }, { roles })).model).toBe("acme/noise");
		expect((await mesh("gen", { input: "a teapot" }, { roles })).model).toBe("acme/words");
	});

	it("puts an explicit model before the role, whichever backend either names", async () => {
		register();
		const hosted = ["audio", "3d"] as const;
		await audio("music", { prompt: "a waltz", model: "fal/custom" }, { roles: { music: "acme/song" }, hosted });
		expect(submitted).toEqual([]);
		expect(hostedJobs.map(job => job.model)).toEqual(["fal/custom"]);

		await audio("music", { prompt: "a waltz", model: "acme/song" }, { roles: { music: "fal/custom" }, hosted });
		// The model may also sit in the options object that is the action's only argument.
		await mesh(
			"gen",
			{ input: { prompt: "a teapot", model: "acme/words" } },
			{ roles: { mesh: "fal/custom" }, hosted },
		);
		expect(submitted.map(job => job.model)).toEqual(["song", "words"]);
		expect(hostedJobs).toHaveLength(1);
	});

	it("keeps the hosted defaults when no role is set, though an extension offers the kind", async () => {
		register();
		const hosted = ["audio", "3d"] as const;
		await audio("music", { prompt: "a waltz" }, { hosted });
		await mesh("gen", { prompt: "a teapot" }, { hosted });
		expect(hostedJobs.map(job => job.model)).toEqual(["fal/elevenlabs/music", "fal/hyper3d/rodin/v2.5/text-to-3d"]);
		expect(submitted).toEqual([]);
	});

	it("does not give other actions the role of the generation model", async () => {
		register();
		const roles = { music: "acme/song", audio: "acme/noise", mesh: "acme/shape" };
		await expect(audio("isolate", { input: "https://x.invalid/a.mp3" }, { roles })).rejects.toThrow("not available");
		await expect(mesh("rig", { mesh: "https://x.invalid/a.glb" }, { roles })).rejects.toThrow("Stencil login");
		expect(submitted).toEqual([]);
	});

	it("refuses an id of a provider that is not registered, without asking Stencil Cloud", async () => {
		const hosted = ["audio", "3d"] as const;
		await expect(audio("music", { prompt: "a waltz", model: "gone/song" }, { hosted })).rejects.toThrow("gone/song");
		await expect(mesh("gen", { prompt: "a teapot", model: "gone/shape" }, { hosted })).rejects.toThrow("gone/shape");
		expect(requests).toEqual([]);
	});

	it("never tries the next role entry once a job was sent", async () => {
		for (const status of [400, 500]) {
			let attempts = 0;
			register(
				jobs({
					submit: async () => {
						attempts++;
						throw Object.assign(new Error("no luck"), { status });
					},
				}),
			);
			const roles = { music: "acme/song, acme/noise, fal/elevenlabs/music" };
			await expect(audio("music", { prompt: "a waltz" }, { roles, hosted: ["audio"] })).rejects.toThrow("no luck");
			expect(attempts).toBe(1);
		}
		expect(requests).toEqual([]);
	});
});

describe("input of an extension's model", () => {
	it("restates audio options in the fields and units of its schema", async () => {
		register();
		const { adjustments } = await audio("music", {
			prompt: "a waltz",
			model: "acme/song",
			duration: "1:30",
			instrumental: true,
			format: "wav",
			bitrate: "200k",
			lyrics: "la la",
		});
		expect(submitted[0]?.input).toEqual({
			prompt: "a waltz",
			is_instrumental: true,
			duration_ms: 60000,
			// `output_format` picks how the result is returned here, not the container.
			format: "wav",
			bitrate: 192,
		});
		expect(adjustments?.join("\n")).toContain("ignored lyrics");
	});

	it("uploads a file even when the field's name does not tell it holds one", async () => {
		register();
		await Bun.write(dir.join("mix.mp3"), "ID3");
		const details = await audio("separate", { input: "mix.mp3", model: "acme/split" });
		expect(uploaded).toEqual([dir.join("mix.mp3")]);
		expect(submitted[0]?.input).toEqual({ source: "https://acme.invalid/1" });
		expect(Object.keys(details.stems ?? {})).toEqual(["vocals"]);
		await expect(audio("separate", { input: "gone.mp3", model: "acme/split" })).rejects.toThrow("not found");
		expect(submitted).toHaveLength(1);
	});

	it("gives each view its field and every mesh option the shape the schema wants", async () => {
		register();
		await Bun.write(dir.join("front.png"), encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3));
		await mesh("gen", {
			model: "acme/shape",
			views: { front: "front.png", back: "https://x.invalid/back.png" },
			bbox: { width: 1, height: 2, length: 3 },
			polycount: "500k",
		});
		expect(submitted[0]?.input).toEqual({
			front_image: "https://acme.invalid/1",
			back_image: "https://x.invalid/back.png",
			bbox: [1, 2, 3],
			polycount: 500_000,
		});
	});

	it("does not apply the limits of the hosted rigging models", async () => {
		register();
		await mesh("rig", { mesh: "https://x.invalid/hero.fbx", model: "acme/rigger", animation: 9000 });
		expect(submitted[0]?.input).toEqual({ mesh: "https://x.invalid/hero.fbx", animation_id: 9000 });
	});

	it("refuses a call whose main input the model cannot take, before sending anything", async () => {
		register();
		const image = "https://x.invalid/cup.png";
		await expect(mesh("gen", { model: "acme/words", prompt: "a cup", image })).rejects.toThrow("no input for image");
		await expect(mesh("gen", { model: "acme/words", prompt: "a cup", format: "stl" })).rejects.toThrow(
			"no input for format",
		);
		await expect(
			audio("edit", { model: "acme/split", audio: "https://x.invalid/a.mp3", prompt: "calmer" }),
		).rejects.toThrow("no input for prompt");
		expect(submitted).toEqual([]);
		expect(uploaded).toEqual([]);
	});
});
