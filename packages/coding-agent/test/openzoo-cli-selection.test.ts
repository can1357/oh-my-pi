import { describe, expect, spyOn, test } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { kNoAuth } from "@oh-my-pi/pi-coding-agent/config/model-provider-discovery";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("openzoo implicit keyless discovery", () => {
	test("stays quiet and unauthenticated when no local proxy is listening", async () => {
		const tmp = await TempDir.create("@openzoo-quiet-");
		const authStorage = createInMemoryAuthStorage();
		const settings = Settings.isolated({});
		const registry = new ModelRegistry(authStorage, tmp.join("models.yml"), {
			cacheDbPath: tmp.join("models.db"),
			settings,
			fetch: async () => {
				const err = new Error("connect ECONNREFUSED 127.0.0.1:8402") as Error & { code?: string };
				err.code = "ECONNREFUSED";
				throw err;
			},
		});
		try {
			expect(authStorage.keys.source("openzoo")).toBeUndefined();
			expect(authStorage.keys.describe("openzoo")).toBeUndefined();
			expect(registry.getDiscoverableProviders()).toContain("openzoo");

			await registry.refreshDiscoverableProviders(["openzoo"], "online");
			const state = registry.getProviderDiscoveryState("openzoo");
			expect(state?.status).toBe("unavailable");
			expect(state?.optional).toBe(true);
			expect(state?.error).toBeUndefined();
			expect(registry.getAvailable().filter(model => model.provider === "openzoo")).toEqual([]);
		} finally {
			authStorage.close();
			await tmp.remove();
		}
	});

	test("discovers keylessly without an Authorization header, and a real stored bearer overrides keyless mode", async () => {
		const tmp = await TempDir.create("@openzoo-auth-");
		const authStorage = createInMemoryAuthStorage();
		const settings = Settings.isolated({});
		const seenAuth: (string | null)[] = [];
		const registry = new ModelRegistry(authStorage, tmp.join("models.yml"), {
			cacheDbPath: tmp.join("models.db"),
			settings,
			fetch: async (_input, init) => {
				seenAuth.push(new Headers(init?.headers).get("Authorization"));
				return Response.json({
					data: [{ id: "openzoo/auto", owned_by: "openzoo", pricing: { prompt: 1e-7, completion: 2e-7 } }],
				});
			},
		});
		try {
			await registry.refreshDiscoverableProviders(["openzoo"], "online");
			expect(seenAuth).toEqual([null]);
			const auto = registry.find("openzoo", "auto");
			expect(auto).toBeDefined();
			expect(await registry.getApiKey(auto!)).toBe(kNoAuth);
			expect(registry.getProviderDiscoveryState("openzoo")?.status).toBe("ok");

			// Storing a real tunnel bearer switches discovery and request auth to Bearer.
			await authStorage.credentials.set("openzoo", { type: "api_key", key: "oz_tunnel-bearer" });
			await registry.refreshDiscoverableProviders(["openzoo"], "online");
			expect(seenAuth).toEqual([null, "Bearer oz_tunnel-bearer"]);
			expect(await registry.getApiKey(auto!)).toBe("oz_tunnel-bearer");
		} finally {
			authStorage.close();
			await tmp.remove();
		}
	});

	test("an empty-paste placeholder never claims auth while a tunnel 401 surfaces unauthenticated and keeps cache", async () => {
		const tmp = await TempDir.create("@openzoo-tunnel-");
		await Bun.write(
			tmp.join("models.yml"),
			[
				"providers:",
				"  openzoo:",
				"    api: openai-completions",
				"    baseUrl: https://tunnel.example/v1",
				"    auth: none",
				"    discovery:",
				"      type: openzoo",
				"",
			].join("\n"),
		);
		const authStorage = createInMemoryAuthStorage();
		await authStorage.oauth.login("openzoo", { onAuth: () => {}, onPrompt: async () => "" });
		const settings = Settings.isolated({});
		let status = 401;
		const seenAuth: (string | null)[] = [];
		const registry = new ModelRegistry(authStorage, tmp.join("models.yml"), {
			cacheDbPath: tmp.join("models.db"),
			settings,
			fetch: async (_input, init) => {
				seenAuth.push(new Headers(init?.headers).get("Authorization"));
				if (status !== 200) return new Response("unauthorized", { status });
				return Response.json({ data: [{ id: "openzoo/auto", owned_by: "openzoo" }] });
			},
		});
		try {
			expect(await authStorage.keys.peek("openzoo")).toBe("openzoo-local");
			expect(authStorage.keys.source("openzoo")).toBeUndefined();
			expect(authStorage.keys.describe("openzoo")).toBeUndefined();

			await registry.refreshDiscoverableProviders(["openzoo"], "online");
			expect(seenAuth).toEqual([null]);
			expect(registry.getProviderDiscoveryState("openzoo")?.status).toBe("unauthenticated");
			expect(registry.getAvailable().filter(model => model.provider === "openzoo")).toEqual([]);

			// Once warm, a subsequent 401 falls back to cached rows instead of dropping them.
			status = 200;
			await registry.refreshDiscoverableProviders(["openzoo"], "online");
			expect(registry.find("openzoo", "auto")).toBeDefined();
			expect(registry.getProviderDiscoveryState("openzoo")?.status).toBe("ok");

			status = 401;
			await registry.refreshDiscoverableProviders(["openzoo"], "online");
			expect(registry.getProviderDiscoveryState("openzoo")?.status).toBe("cached");
			expect(registry.find("openzoo", "auto")).toBeDefined();
		} finally {
			authStorage.close();
			await tmp.remove();
		}
	});
});

for (const args of [
	["--provider", "openzoo", "--model", "auto"],
	["--model", "openzoo/auto"],
]) {
	test(`cold CLI selection defers and resolves ${args.join(" ")} via implicit discovery`, async () => {
		const tmp = await TempDir.create("@openzoo-cli-");
		const authStorage = createInMemoryAuthStorage();
		const settings = Settings.isolated({});
		const urls: string[] = [];
		const registry = new ModelRegistry(authStorage, tmp.join("models.yml"), {
			cacheDbPath: tmp.join("models.db"),
			settings,
			fetch: async input => {
				const url = String(input);
				if (url.endsWith("/v1/models") && url.includes("8402")) {
					urls.push(url);
					return Response.json({ data: [{ id: "openzoo/auto", owned_by: "openzoo" }] });
				}
				const err = new Error("connect ECONNREFUSED") as Error & { code?: string };
				err.code = "ECONNREFUSED";
				throw err;
			},
		});
		const exit = spyOn(process, "exit").mockImplementation(code => {
			throw new Error(`CLI exited unexpectedly: ${code}`);
		});
		try {
			expect(registry.hasProvider("openzoo")).toBe(true);
			const cliOptions = await buildSessionOptions(parseArgs(args), [], undefined, registry, settings);
			expect(cliOptions.modelPattern).toBe("openzoo/auto");
			const { session } = await createAgentSession({
				cwd: tmp.path(),
				agentDir: tmp.path(),
				authStorage,
				modelRegistry: registry,
				settings,
				sessionManager: SessionManager.inMemory(),
				modelPattern: cliOptions.modelPattern,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			try {
				expect(session.model?.provider).toBe("openzoo");
				expect(session.model?.id).toBe("auto");
				expect(urls.length).toBeGreaterThanOrEqual(1);
			} finally {
				await session.dispose();
			}
		} finally {
			exit.mockRestore();
			authStorage.close();
			await tmp.remove();
		}
	});
}
