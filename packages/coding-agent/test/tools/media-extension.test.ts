/** `speech` and `mediaJobs` of `pi.registerProvider()` through eval's `media`: no real requests. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage, FetchImpl } from "@oh-my-pi/pi-ai";
import {
	ModelRegistry,
	type ModelRegistryOwner,
	type ProviderConfigInput,
} from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import type {
	ExtensionMediaJob,
	ExtensionSpeechRequest,
	MediaJobsDefinition,
	SpeechDefinition,
} from "@oh-my-pi/pi-coding-agent/tools/media/extension-definition";
import { runMediaJobAction } from "@oh-my-pi/pi-coding-agent/tools/media/job";
import { createMediaPrelude } from "@oh-my-pi/pi-coding-agent/tools/media/prelude-definition";
import { runMediaSpeechAction } from "@oh-my-pi/pi-coding-agent/tools/media/speech";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fromWireMirrorBatch, toWireMirrorBatch } from "../../src/thread/services/model-registry-mirror";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const PROMPT_SCHEMA = {
	type: "object",
	required: ["prompt"],
	properties: { prompt: { type: "string" }, image_url: { type: "string" } },
};

/** Jobs that finish at once with the bytes `clip`; `overrides` replaces parts of them. */
function clipJobs(overrides: Partial<MediaJobsDefinition> = {}): MediaJobsDefinition {
	return {
		models: [
			{ id: "clip", name: "Acme Clip", kind: "video", inputSchema: PROMPT_SCHEMA },
			{ id: "still", name: "Acme Still", kind: "image", inputSchema: PROMPT_SCHEMA },
		],
		submit: async ({ model }) => ({ id: "7", model, status: "queued" }),
		get: async id => ({
			id,
			model: "clip",
			status: "succeeded",
			outputs: [{ data: new TextEncoder().encode("clip"), contentType: "video/mp4", field: "video" }],
		}),
		...overrides,
	};
}

/** A provider with one speech model on an api omp has no transport for. */
function voiceProvider(speech: SpeechDefinition | undefined): ProviderConfigInput {
	return {
		baseUrl: "https://acme.invalid/v1",
		apiKey: "sk-acme",
		api: "acme-voice-api",
		...(speech && { speech }),
		models: [
			{
				id: "voice",
				name: "Acme Voice",
				kind: "tts",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		],
	};
}

let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;

beforeEach(() => {
	dir = TempDir.createSync("@omp-media-extension-");
	auth = createInMemoryAuthStorage();
	registry = new ModelRegistry(auth);
});

afterEach(() => {
	registry.clearSourceRegistrations("ext-acme");
	auth.close();
	dir.removeSync();
});

const register = (config: ProviderConfigInput, name = "acme") => registry.registerProvider(name, config, "ext-acme");

const offlineFetch: FetchImpl = async input => {
	throw new Error(`unexpected request to ${String(input)}`);
};

function context(overrides: Partial<MediaContext> = {}): MediaContext {
	return {
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: registry,
		model: undefined,
		settings: Settings.isolated(),
		fetch: offlineFetch,
		...overrides,
	};
}

describe("extension media jobs", () => {
	it("runs a job under public ids while the hooks see the provider's own", async () => {
		const submitted: unknown[] = [];
		const fetched: string[] = [];
		const keys: unknown[] = [];
		const base = clipJobs();
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				submit: async (request, options) => {
					submitted.push(request);
					keys.push(options.apiKey);
					return base.submit(request, options);
				},
				get: async (id, options) => {
					fetched.push(id);
					return base.get(id, options);
				},
			}),
		});
		const handle = await runMediaJobAction("submit", { model: "acme/clip", input: { Prompt: "waves" } }, context());
		expect(handle.details).toMatchObject({ jobId: "acme/7", model: "acme/clip", status: "queued" });
		const described = await runMediaJobAction("schema", { model: "acme/clip:high" }, context());
		expect(described.details).toMatchObject({ model: "acme/clip", kind: "video" });
		expect(submitted).toEqual([{ model: "clip", input: { prompt: "waves" } }]);
		expect(keys).toEqual(["sk-acme"]);

		const done = await runMediaJobAction("get", { id: "acme/7", outputPath: "out.mp4" }, context());
		expect(fetched).toEqual(["7"]);
		expect(done.details).toMatchObject({ provider: "acme", model: "acme/clip", jobId: "acme/7" });
		expect(await Bun.file(dir.join("out.mp4")).text()).toBe("clip");
	});

	it("fetches a schema only when a model is inspected, once, and prefers a static one", async () => {
		const asked: string[] = [];
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				schema: async model => {
					asked.push(model);
					return PROMPT_SCHEMA;
				},
			}),
		});
		await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		const listing = context({ fetch: async () => Response.json({ data: [], next_cursor: null }) });
		mediaAvailability(Settings.isolated(), registry, undefined, []);
		await runMediaJobAction("models", {}, listing);
		await runMediaJobAction("schema", { model: "acme/clip" }, context());
		expect(asked).toEqual([]);

		for (let n = 0; n < 2; n++) {
			const { details } = await runMediaJobAction("schema", { model: "acme/fal-ai/flux/dev" }, context());
			expect(details).toMatchObject({ model: "acme/fal-ai/flux/dev", required: ["prompt"] });
		}
		expect(asked).toEqual(["fal-ai/flux/dev"]);
	});

	it("refuses unlisted models without a schema hook, and local files without an upload hook", async () => {
		register({ apiKey: "sk-acme", mediaJobs: clipJobs() });
		await expect(runMediaJobAction("schema", { model: "acme/nope" }, context())).rejects.toThrow(/acme\/clip/);
		await Bun.write(dir.join("still.glb"), "glTF");
		const input = { prompt: "waves", image_url: "still.glb" };
		await expect(runMediaJobAction("submit", { model: "acme/clip", input }, context())).rejects.toThrow(
			/takes no local files/,
		);
		await expect(runMediaJobAction("cancel", { id: "acme/7" }, context())).rejects.toThrow(/cannot cancel/);
	});

	it("never repeats a submit that may have started a job, and says when nothing ran", async () => {
		let attempts = 0;
		let status = 500;
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				submit: async () => {
					attempts++;
					throw Object.assign(new Error("no luck"), { status });
				},
			}),
		});
		const submit = () =>
			runMediaJobAction("submit", { model: "acme/clip", input: { prompt: "waves" } }, context()).then(
				() => "ran",
				(error: Error) => error.message,
			);
		expect(await submit()).toMatch(/may still run and be billed: no luck/);
		expect(attempts).toBe(1);
		status = 400;
		expect(await submit()).toBe("acme: no luck");
		expect(attempts).toBe(2);
	});

	it("gives up on a submit that never answers, once, saying that the job may be billed", async () => {
		const sent = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<ExtensionMediaJob>();
		const signals: unknown[] = [];
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				submit: (_request, { signal }) => {
					signals.push(signal);
					sent.resolve();
					return answer.promise;
				},
			}),
		});
		vi.useFakeTimers();
		try {
			const outcome = runMediaJobAction(
				"submit",
				{ model: "acme/clip", input: { prompt: "waves" } },
				context(),
			).then(
				() => "ran",
				(error: Error) => error.message,
			);
			await sent.promise;
			vi.advanceTimersByTime(120_000);
			expect(await outcome).toMatch(/acme did not confirm the job, which may still run and be billed: .*120 s/);
			expect(signals).toEqual([undefined]);
			// Nobody waits for the late answer; its failure must not surface as an unhandled rejection.
			answer.reject(new Error("too late"));
			await Promise.resolve();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lists extension models with a note when hosted discovery fails", async () => {
		await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		register({ apiKey: "sk-acme", mediaJobs: clipJobs() });
		const down = context({
			fetch: async () => Response.json({ error: { type: "internal", message: "outage" } }, { status: 500 }),
		});
		const { content, details } = await runMediaJobAction("models", {}, down);
		expect(details).toMatchObject({
			models: [{ id: "acme/clip" }, { id: "acme/still" }],
			note: expect.stringContaining("outage"),
		});
		expect(content[0]).toMatchObject({ text: expect.stringMatching(/acme\/still[^]*Stencil Cloud[^]*outage/) });
		await expect(runMediaJobAction("models", { query: "nothing-matches" }, down)).rejects.toThrow(/outage/);
	});

	it("reports an abort during hosted discovery instead of a partial list", async () => {
		await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		register({ apiKey: "sk-acme", mediaJobs: clipJobs() });
		const abort = new AbortController();
		const aborting = context({
			fetch: async () => {
				abort.abort();
				throw abort.signal.reason;
			},
		});
		await expect(runMediaJobAction("models", {}, aborting, abort.signal)).rejects.toThrow(/abort/i);
	});

	it("leaves an unlisted id to the catalog model of that id, and its job ids to the extension", async () => {
		const asked: string[] = [];
		register(
			{
				apiKey: "sk-router",
				baseUrl: "https://router.invalid/v1",
				api: "openrouter-video",
				models: [
					{
						id: "acme/reel",
						name: "Reel",
						kind: "video",
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 0,
						maxTokens: 0,
					},
				],
			},
			"router",
		);
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				schema: async model => {
					asked.push(model);
					return PROMPT_SCHEMA;
				},
			}),
		});
		const run = (model: string) => runMediaJobAction("run", { model, input: { prompt: "waves" } }, context());
		await expect(run("acme/reel")).rejects.toThrow(/Stencil/);
		await expect(run("acme/reel:high")).rejects.toThrow(/Stencil/);
		expect(asked).toEqual([]);
		expect((await run("acme/unlisted")).details).toMatchObject({ provider: "acme" });
		expect(asked).toEqual(["unlisted"]);
		expect((await runMediaJobAction("get", { id: "acme/reel" }, context())).details).toMatchObject({
			provider: "acme",
		});
	});

	it("lists extension models before hosted ones across pages", async () => {
		await auth.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		register({ apiKey: "sk-acme", mediaJobs: clipJobs() });
		const hosted = { id: "fal/veo", name: "Veo", kind: "video", category: "video", description: "" };
		const ctx = context({ fetch: async () => Response.json({ data: [hosted], next_cursor: null }) });
		const ids: string[][] = [];
		let cursor: unknown;
		do {
			const { details } = await runMediaJobAction("models", { limit: 1, cursor }, ctx);
			ids.push(((details?.models ?? []) as Array<{ id: string }>).map(({ id }) => id));
			cursor = details?.nextCursor;
		} while (cursor !== undefined && ids.length < 5);
		expect(ids).toEqual([["acme/clip"], ["acme/still"], ["fal/veo"]]);
	});

	it.each(["fal", "Fal-AI", "stencil", "acme/video"])("refuses the provider name %s", name => {
		expect(() => register({ apiKey: "sk-acme", mediaJobs: clipJobs() }, name)).toThrow(/built-in ones/);
		expect(registry.getProviderMediaJobs(name)).toBeUndefined();
	});

	it("offers kinds only while the provider can run them", () => {
		const kinds = (settings = Settings.isolated()) =>
			mediaAvailability(settings, registry, undefined, []).extensionJobs;
		register({ mediaJobs: clipJobs() });
		expect(kinds()).toBeUndefined();
		register({ mediaJobs: clipJobs({ keyless: true }) });
		expect(kinds()).toEqual(["image", "video"]);
		expect(kinds(Settings.isolated({ "models.offline": true }))).toBeUndefined();
		registry.unregisterProvider("acme");
		expect(kinds()).toBeUndefined();
	});

	it("refuses the ids of a disabled provider instead of sending them elsewhere", async () => {
		registry = new ModelRegistry(auth, undefined, { settings: Settings.isolated({ disabledProviders: ["acme"] }) });
		register({ apiKey: "sk-acme", mediaJobs: clipJobs() });
		await expect(runMediaJobAction("schema", { model: "acme/clip" }, context())).rejects.toThrow(/disabled/);
	});

	it("offers matching actions and jobs when an extension is the only media source", () => {
		register({ apiKey: "sk-acme", mediaJobs: clipJobs() });
		const { extensionJobs } = mediaAvailability(Settings.isolated(), registry, undefined, []);
		const prelude = createMediaPrelude({
			available: () => ({
				image: undefined,
				speechTts: [],
				speechStt: [],
				openrouterVideo: false,
				kinds: [],
				extensionJobs,
			}),
			context,
		});
		expect(prelude.enabled?.()).toBe(true);
		expect(Object.keys(prelude.topics ?? {})).toEqual(["image", "video", "job"]);
		expect(prelude.topics?.job).toContain("image, video");
	});

	it("keeps the current registration when a replacement is invalid, and tells sessions of real changes", async () => {
		let changes = 0;
		const stop = registry.onCatalogLanded(() => changes++);
		const jobs = clipJobs();
		register({ apiKey: "sk-acme", mediaJobs: jobs });
		// Listeners run on a microtask queued by the change.
		await Promise.resolve();
		expect(changes).toBe(1);

		const invalid = clipJobs({ models: [{ id: "bare", name: "No schema", kind: "video" }] });
		expect(() => registry.registerProvider("acme", { mediaJobs: invalid }, "ext-other")).toThrow(/inputSchema/);
		expect(registry.getProviderMediaJobs("acme")).toBe(jobs);
		await Promise.resolve();
		expect(changes).toBe(1);

		registry.clearSourceRegistrations("ext-acme");
		expect(registry.getProviderMediaJobs("acme")).toBeUndefined();
		await Promise.resolve();
		expect(changes).toBe(2);
		stop();
	});

	it("fetches a schema again after the provider refuses an input with 422", async () => {
		let schemas = 0;
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				schema: async () => {
					schemas++;
					return PROMPT_SCHEMA;
				},
				submit: async () => {
					throw Object.assign(new Error("bad input"), { status: 422 });
				},
			}),
		});
		for (let n = 1; n <= 2; n++) {
			await expect(
				runMediaJobAction("submit", { model: "acme/flux", input: { prompt: "waves" } }, context()),
			).rejects.toThrow(/bad input/);
			expect(schemas).toBe(n);
		}
	});

	it("cancels the provider's job when a run is aborted while submitting", async () => {
		const controller = new AbortController();
		const cancelled: string[] = [];
		const signals: unknown[] = [];
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				submit: async ({ model }, { signal }) => {
					signals.push(signal);
					controller.abort();
					return { id: "7", model, status: "queued" };
				},
				cancel: async id => {
					cancelled.push(id);
					return { id, model: "clip", status: "cancelled" };
				},
			}),
		});
		await expect(
			runMediaJobAction("run", { model: "acme/clip", input: { prompt: "waves" } }, context(), controller.signal),
		).rejects.toThrow();
		expect(signals).toEqual([undefined]);
		expect(cancelled).toEqual(["7"]);
	});

	it("refuses outputs that are neither http(s) addresses nor bytes", async () => {
		register({
			apiKey: "sk-acme",
			mediaJobs: clipJobs({
				get: async id => ({ id, model: "clip", status: "succeeded", outputs: [{ url: "file:///tmp/clip.mp4" }] }),
			}),
		});
		await expect(runMediaJobAction("get", { id: "acme/7" }, context())).rejects.toThrow(/malformed media job/);
	});
});

describe("extension speech", () => {
	const available = () => mediaAvailability(Settings.isolated(), registry, undefined, []);
	const speak = (params: Record<string, unknown>, ctx = context()) =>
		runMediaSpeechAction("speak", { text: "Hello", model: "acme/voice", ...params }, available(), "call", ctx);

	it("sends only declared options and reports what it changed", async () => {
		const requests: ExtensionSpeechRequest[] = [];
		const keys: unknown[] = [];
		register(
			voiceProvider({
				capabilities: { formats: ["wav", "mp3"], options: ["voice", "speed"], speed: [0.5, 2], maxChars: 10 },
				synthesize: async (_model, request, { apiKey }) => {
					requests.push(request);
					keys.push(apiKey);
					return { audio: new Uint8Array([1, 2, 3]), format: request.format };
				},
			}),
		);
		expect(available().speechTts).toContain("extension");
		const { details } = await speak({
			voice: "nova",
			speed: 9,
			language: "de",
			pitch: 2,
			format: "opus",
			outputPath: "voices/",
		});
		expect(requests).toEqual([{ text: "Hello", format: "wav", voice: "nova", speed: 2 }]);
		expect(keys).toEqual(["sk-acme"]);
		expect(details).toMatchObject({ provider: "acme", model: "acme/voice" });
		expect(details.files[0]).toMatchObject({ size: 3, contentType: "audio/wav" });
		const notes = details.adjustments?.join("\n") ?? "";
		for (const option of ["speed clamped to 2", "language 'de'", "pitch", "format 'opus'"]) {
			expect(notes).toContain(option);
		}
		await expect(speak({ text: "longer than ten" })).rejects.toThrow(/accepts at most 10/);
		expect(requests).toHaveLength(1);
	});

	it("keeps the status of a failed synthesis so that the speech chain can go on", async () => {
		register(
			voiceProvider({
				capabilities: { formats: ["wav"] },
				synthesize: async () => {
					throw Object.assign(new Error("overloaded"), { status: 503 });
				},
			}),
		);
		await expect(speak({})).rejects.toThrow(/No speech model could speak: .*acme\/voice: overloaded/);
	});

	it("still refuses a speech model on an unknown api when the provider synthesizes nothing", () => {
		expect(() => register(voiceProvider(undefined))).toThrow(/kind "tts" does not match api/);
	});
});

it("runs both hooks from a worker's registry mirror, over the worker's fetch", async () => {
	register({
		...voiceProvider({
			capabilities: { formats: ["wav"] },
			synthesize: async () => ({ audio: new Uint8Array([1]), format: "wav" }),
		}),
		mediaJobs: clipJobs({
			schema: async (model, options) => {
				const response = await options.fetch(`https://acme.invalid/schema/${model}`);
				return (await response.json()) as Record<string, unknown>;
			},
		}),
	});
	const mirror = new ModelRegistry(auth, undefined, { owner: {} as ModelRegistryOwner });
	const { snapshot, unsubscribe } = registry.subscribeMirror(() => {});
	unsubscribe();
	mirror.applyMirrorBatch(fromWireMirrorBatch(toWireMirrorBatch(snapshot, registry)));

	const urls: string[] = [];
	const ctx = context({
		modelRegistry: mirror,
		fetch: async input => {
			urls.push(String(input));
			return Response.json(PROMPT_SCHEMA);
		},
	});
	const { details } = await runMediaJobAction("schema", { model: "acme/flux" }, ctx);
	expect(details).toMatchObject({ model: "acme/flux", required: ["prompt"] });
	expect(urls).toEqual(["https://acme.invalid/schema/flux"]);

	const spoken = await runMediaSpeechAction(
		"speak",
		{ text: "Hello", model: "acme/voice", outputPath: "mirror.wav" },
		mediaAvailability(Settings.isolated(), mirror, undefined, []),
		"call",
		ctx,
	);
	expect(spoken.details.files[0]?.size).toBe(1);
});
