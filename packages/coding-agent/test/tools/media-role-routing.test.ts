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
					audio: "studio/audio/foley",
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
