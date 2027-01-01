import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import { createMediaPrelude } from "@oh-my-pi/pi-coding-agent/tools/media/prelude-definition";
import { resolveMediaRoute } from "@oh-my-pi/pi-coding-agent/tools/media/role-routing";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;

beforeEach(() => {
	dir = TempDir.createSync("@omp-role-routing-");
	auth = createInMemoryAuthStorage();
	registry = new ModelRegistry(auth);
	registry.registerProvider(
		"studio",
		{
			mediaJobs: {
				keyless: true,
				models: [
					{ id: "audio/song", kind: "audio", name: "Composer", inputSchema: { type: "object" } },
					{ id: "audio/foley", kind: "audio", name: "Effects", inputSchema: { type: "object" } },
					{ id: "object", kind: "3d", name: "Mesh", inputSchema: { type: "object" } },
				],
				submit: async () => {
					throw new Error("routing must not submit a job");
				},
				get: async () => {
					throw new Error("routing must not poll a job");
				},
			},
		},
		"test-media-role",
	);
});

afterEach(() => {
	registry.clearSourceRegistrations("test-media-role");
	auth.close();
	dir.removeSync();
});

function session(settings: Settings) {
	const ctx: MediaContext = {
		modelRegistry: registry,
		sessionManager: SessionManager.inMemory(dir.path()),
		settings,
		model: undefined,
		fetch: async () => {
			throw new Error("no requests during discovery");
		},
	};
	const available = mediaAvailability(settings, registry, undefined, []);
	return {
		select: (op: string, model?: string) => resolveMediaRoute(op, { model }, available, ctx),
		prelude: createMediaPrelude({ available: () => available, context: () => ctx }),
	};
}

describe("media role dispatch", () => {
	it("offers extension-only actions without a hosted login and keeps music separate from effects", () => {
		const { select, prelude } = session(
			Settings.isolated({
				modelRoles: {
					music: "@composer",
					composer: "studio/audio/song",
					sfx: "studio/audio/foley",
					mesh: "studio/object",
				},
			}),
		);
		expect(prelude.documentation).toContain("media.audio");
		expect(prelude.documentation).toContain("music");
		expect(prelude.documentation).toContain("media.mesh");
		expect(select("audio.music")).toMatchObject({
			kind: "extension",
			provider: "studio",
			model: "studio/audio/song",
		});
		expect(select("audio.sfx")?.model).toBe("studio/audio/foley");
		expect(select("mesh.gen")?.model).toBe("studio/object");
		expect(select("audio.music", "studio/audio/foley")?.model).toBe("studio/audio/foley");
		expect(select("mesh.rig")).toBeUndefined();
		expect(select("audio.separate")).toBeUndefined();
	});

	it("tries only listed selectors before dispatch, including a retry-chain fallback", () => {
		const { select } = session(
			Settings.isolated({
				modelRoles: { music: ["missing/music", "studio/object"] },
				"retry.fallbackChains": { music: ["studio/audio/song"] },
			}),
		);
		expect(select("audio.music")?.model).toBe("studio/audio/song");
		expect(() => select("audio.music", "studio/object")).toThrow(/audio/);
	});

	it("uses the fallback chain of a role that is unset", () => {
		const { select } = session(
			Settings.isolated({
				"retry.fallbackChains": {
					music: ["Studio/audio/song"],
					sfx: ["absent/foley", "studio/audio/foley"],
					mesh: ["absent/object"],
					videoEdit: ["@smol"],
				},
			}),
		);
		expect(select("audio.music")).toMatchObject({ kind: "extension", model: "studio/audio/song" });
		expect(select("audio.sfx")?.model).toBe("studio/audio/foley");
		expect(() => select("mesh.gen")).toThrow(/retry\.fallbackChains\.mesh/);
		expect(select("video.edit")).toBeUndefined();
		expect(select("video.gen")).toBeUndefined();
	});

	describe("selector forms", () => {
		const row = {
			name: "Row",
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000,
			maxTokens: 1000,
		};
		const never = async () => {
			throw new Error("routing must not run a job");
		};
		const song = (id: string) => ({ id, kind: "audio" as const, name: id, inputSchema: { type: "object" } });

		/** `router` only chats; `both` chats and runs jobs, with a `schema` hook for unlisted ids if `hook`. */
		function register(hook: boolean): void {
			const api = { apiKey: "sk-test", baseUrl: "https://chat.invalid/v1", api: "openai-completions" as const };
			registry.registerProvider(
				"router",
				{
					...api,
					models: [
						{ id: "talk", ...row },
						{ id: "both/remote", ...row },
						{ id: "elsewhere/remote", ...row },
					],
				},
				"test-media-role",
			);
			registry.registerProvider(
				"both",
				{
					...api,
					models: [
						{ id: "chat", ...row },
						{ id: "chat:high", ...row },
						{ id: "talker", ...row },
					],
					mediaJobs: {
						models: [song("song"), song("take:high"), song("song:v2"), song("chat:max")],
						submit: never,
						get: never,
						...(hook && { schema: never }),
					},
				},
				"test-media-role",
			);
		}

		type Value = string | string[];
		const UNSET = "unset";
		const FAILS = "fails";
		// The role's value, its fallback chain, and what runs: nothing of the role, a job model, or an error.
		// A fourth value is what runs when `both` also has a schema hook.
		const forms: Array<[Value, string[], string, string?]> = [
			// Chat models, in every spelling.
			["talk", [], UNSET],
			["talk:high", [], UNSET],
			["router/talk", [], UNSET],
			["router/talk:high", [], UNSET],
			["router/talk:auto", [], UNSET],
			["elsewhere/remote", [], UNSET],
			["elsewhere/remote:high", [], UNSET],
			["both/talker", [], UNSET],
			["both/talker:high", [], UNSET],
			["both/talker:max", [], UNSET],
			["both/talker:fast", [], UNSET],
			["both/talker:high:fast", [], UNSET],
			["both/chat:high", [], UNSET],
			["both/remote", [], UNSET],
			["both/remote:low", [], UNSET],
			["default", [], UNSET],
			["*", [], UNSET],
			["*:high", [], UNSET],
			["ROUTER/TALK:HIGH", [], UNSET],
			["Talk", [], UNSET],
			// Part of an id: only without a provider, and a vendor that is no known provider is part of the id.
			["elsewhere/rem", [], UNSET],
			["Elsewhere/Rem:high", [], UNSET],
			["both/rem", [], FAILS, "both/rem"],
			["both/talk", [], FAILS, "both/talk"],
			["both/son", [], FAILS, "both/son"],
			["both/song:v9", [], FAILS, "both/song:v9"],
			// A whole provider is no model. In a chain it moves a failing chat model there.
			["router/*", [], FAILS],
			["both/*", [], FAILS],
			["router/talk", ["both/*"], UNSET],
			["router/talk", ["router/vendor/*"], UNSET],
			["both/song", ["router/*"], "both/song"],
			["router/talk", ["router/*", "both/song"], "both/song"],
			["router/talk", ["router/*", "absent/song"], FAILS],
			// The chain of an unset role.
			["", ["both/song:high"], "both/song"],
			["", ["Both/Talker"], UNSET],
			["", ["router/*"], UNSET],
			["", ["absent/song"], FAILS],
			// Job models: a level means nothing to them, a colon in a listed id does.
			["both/song", [], "both/song"],
			["both/song:high", [], "both/song"],
			["both/take:high", [], "both/take:high"],
			["both/song:v2", [], "both/song:v2"],
			["both/song:v2:low", [], "both/song:v2"],
			["both/chat:max", [], "both/chat:max"],
			// Any case, for both.
			["Router/Talk:high", [], UNSET],
			["Both/talker", [], UNSET],
			["Both/Chat:High", [], UNSET],
			["Both/song", [], "both/song"],
			["both/Song:high", [], "both/song"],
			["both/Take:High", [], "both/take:high"],
			// Nothing known: meant for the job, so it never moves to a default another account pays for.
			["no-such-song", [], FAILS],
			["absent/song", [], FAILS],
			["absent/song:high", [], FAILS],
			["router/undiscovered", [], FAILS],
			["router/tal", [], FAILS],
			["both/undiscovered", [], FAILS, "both/undiscovered"],
			["both/undiscovered:v3", [], FAILS, "both/undiscovered:v3"],
			["both/talker:v3", [], UNSET, "both/talker:v3"],
			["fal/some-model", [], FAILS],
			// Aliases, also of roles that are unset or refer to themselves.
			["@smol", [], UNSET],
			["@vision", [], UNSET],
			["pi/slow:high", [], UNSET],
			["@chatty", [], UNSET],
			["@nested:high", [], UNSET],
			["@singer", [], "both/song"],
			["@singer:high", [], "both/song"],
			["@singers", [], "both/song"],
			["@lost", [], FAILS],
			["@music", [], FAILS],
			["@sfx", [], FAILS],
			// Lists and fallback chains.
			["router/talk, both/talker:high", [], UNSET],
			["router/talk, both/song:high", [], "both/song"],
			[["both/talker:high", "both/song"], [], "both/song"],
			[["router/talk", "absent/song"], [], FAILS],
			["@smol, absent/song", [], FAILS],
			["router/talk", ["both/talker:low"], UNSET],
			["router/talk", ["both/song"], "both/song"],
			["absent/song", ["@singer"], "both/song"],
			["both/talker:high", ["absent/song"], FAILS],
		];
		const aliases = {
			chatty: "both/talker:high",
			nested: "@chatty",
			singer: "both/song",
			singers: "@chatty, @singer",
			lost: "absent/song",
		};

		it.each([false, true])("tells job models, chat models and unknown ones apart (schema hook: %p)", hook => {
			register(hook);
			const outcome = (value: Value, chain: string[]) => {
				const { select } = session(
					Settings.isolated({
						modelRoles: { ...aliases, music: value },
						"retry.fallbackChains": { music: chain },
					}),
				);
				try {
					return select("audio.music")?.model ?? UNSET;
				} catch {
					return FAILS;
				}
			};
			const label = (value: Value, chain: string[]) => JSON.stringify([value, ...chain]);
			expect(
				Object.fromEntries(forms.map(([value, chain]) => [label(value, chain), outcome(value, chain)])),
			).toEqual(
				Object.fromEntries(
					forms.map(([value, chain, expected, hooked]) => [label(value, chain), (hook && hooked) || expected]),
				),
			);
		});

		it("applies to every media job role, and to an explicit model", () => {
			register(false);
			const route = (op: string, role: string, value: string) =>
				session(Settings.isolated({ modelRoles: { [role]: value } })).select(op);
			for (const [op, role] of [
				["video.gen", "video"],
				["video.edit", "videoEdit"],
				["audio.music", "music"],
				["audio.sfx", "sfx"],
				["mesh.gen", "mesh"],
			] as const) {
				expect(route(op, role, "both/talker:high")).toBeUndefined();
				expect(() => route(op, role, "both/talker:high, absent/model")).toThrow(role);
			}
			const [video] = registry.getAll("video");
			expect(() => route("video.gen", "video", `${video!.provider}/${video!.id}:high`)).toThrow(/modelRoles\.video/);
			expect(route("image.gen", "image", "both/talker:high")).toBeUndefined();
			const { select } = session(Settings.isolated());
			expect(select("audio.music", "both/talker:high")).toBeUndefined();
			expect(select("audio.music", "both/song:high")?.model).toBe("both/song");
			expect(select("audio.music", "both/take:high")?.model).toBe("both/take:high");
		});
	});

	it.each([false, true])("leaves catalog ids that start with the extension's name alone (schema hook: %p)", hook => {
		const row = {
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 0,
			maxTokens: 0,
		};
		registry.registerProvider(
			"router",
			{
				apiKey: "sk-router",
				baseUrl: "https://router.invalid/v1",
				api: "openrouter-video",
				models: [
					{ id: "vendor/reel", name: "Reel", kind: "video", ...row },
					{ id: "vendor/still", name: "Still", kind: "video", ...row },
					{ id: "vendor/picture", name: "Picture", kind: "image", api: "openai-images", ...row },
				],
			},
			"test-media-role",
		);
		const job = async () => {
			throw new Error("routing must not run a job");
		};
		registry.registerProvider(
			"vendor",
			{
				mediaJobs: {
					keyless: true,
					models: [{ id: "still", kind: "image", name: "Still", inputSchema: { type: "object" } }],
					submit: job,
					get: job,
					...(hook && { schema: job }),
				},
			},
			"test-media-role",
		);
		const { select } = session(Settings.isolated({ modelRoles: { video: "vendor/reel", image: "vendor/picture" } }));
		expect(select("video.gen", "vendor/reel")).toBeUndefined();
		expect(select("video.gen")).toEqual({ kind: "catalog", model: "router/vendor/reel" });
		// The image role's own candidate and fallback policy applies to catalog models.
		expect(select("image.gen")).toBeUndefined();
		expect(select("image.gen", "vendor/picture")).toBeUndefined();
		// An id the extension lists stays its own, whatever the catalog holds.
		expect(select("image.gen", "vendor/still")).toMatchObject({ kind: "extension", provider: "vendor" });
	});

	it("does not switch billing accounts for an unknown role or a disabled backend", () => {
		const unknown = session(Settings.isolated({ modelRoles: { music: "absent/song" } }));
		expect(() => unknown.select("audio.music")).toThrow(/modelRoles.music/);
		const offline = session(
			Settings.isolated({ "models.offline": true, modelRoles: { music: "studio/audio/song" } }),
		);
		expect(() => offline.select("audio.music")).toThrow(/offline/);
		expect(offline.prelude.documentation).not.toContain("media.audio");
	});
});
