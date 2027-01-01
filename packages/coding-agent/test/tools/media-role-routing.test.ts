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

	it("treats a role that names only models for other work as unset", () => {
		registry.registerProvider(
			"router",
			{
				apiKey: "sk-router",
				baseUrl: "https://router.invalid/v1",
				api: "openai-completions",
				models: [
					{
						id: "talk",
						name: "Talk",
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 1000,
					},
				],
			},
			"test-media-role",
		);
		const chatRole = (role: string, ...others: string[]) =>
			session(
				Settings.isolated({
					modelRoles: { [role]: "router/talk" },
					"retry.fallbackChains": { [role]: others },
				}),
			);
		for (const [op, role] of [
			["video.gen", "video"],
			["video.edit", "videoEdit"],
			["audio.music", "music"],
			["audio.sfx", "sfx"],
			["mesh.gen", "mesh"],
		] as const) {
			expect(chatRole(role).select(op)).toBeUndefined();
			// Meant for the job, so a broken setup never moves to a default another account pays for.
			expect(() => chatRole(role, "missing/model").select(op)).toThrow(role);
			expect(() => chatRole(role, "fal/some-model").select(op)).toThrow(role);
		}
		const [video] = registry.getAll("video");
		expect(() => chatRole("video", `${video!.provider}/${video!.id}`).select("video.gen")).toThrow(
			/modelRoles\.video/,
		);
		expect(chatRole("music", "studio/audio/song").select("audio.music")?.model).toBe("studio/audio/song");
	});

	it("treats a role set to an alias of a chat role as unset, whatever the alias expands to", () => {
		const routes = (modelRoles: Record<string, string>) => session(Settings.isolated({ modelRoles }));
		for (const [op, role] of [
			["video.gen", "video"],
			["video.edit", "videoEdit"],
			["audio.music", "music"],
			["audio.sfx", "sfx"],
			["mesh.gen", "mesh"],
		] as const) {
			for (const alias of ["@task", "@vision", "@smol", "pi/slow:high", "@helper"]) {
				expect(routes({ [role]: alias, helper: "@smol" }).select(op)).toBeUndefined();
			}
			// The broken entry next to the alias is still meant for the job.
			expect(() => routes({ [role]: "@smol, missing/model" }).select(op)).toThrow(role);
			expect(() => routes({ [role]: "@helper", helper: "missing/model" }).select(op)).toThrow(role);
		}
		expect(() => routes({ video: "@videoEdit" }).select("video.gen")).toThrow(/modelRoles\.video/);
		expect(routes({ music: "@task, studio/audio/song" }).select("audio.music")?.model).toBe("studio/audio/song");
		expect(routes({ image: "@task" }).select("image.gen")).toBeUndefined();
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
