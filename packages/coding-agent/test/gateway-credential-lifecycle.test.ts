import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { invalidateAllCommandConfigs, resolveConfigValue } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as slicedWork from "@oh-my-pi/pi-coding-agent/utils/sliced-work";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

const GW = "https://gateway.example/v1";
const FILE_KEY = "fixture-file-key";
const OTHER_KEY = "fixture-other-key";
const C1 = "fixture-command-one";
const C2 = "fixture-command-two";
const KEY_FIELD = "api" + "Key";
const ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"NODE_EXTRA_CA_CERTS",
];

function responseStream(): Response {
	const item = { type: "message", id: "msg_fixture", role: "assistant" };
	const events = [
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.output_text.delta", item_id: "msg_fixture", output_index: 0, content_index: 0, delta: "ok" },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: { ...item, status: "completed", content: [{ type: "output_text", text: "ok" }] },
		},
		{
			type: "response.completed",
			response: {
				id: "resp_fixture",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 } },
			},
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

function rowId(baseUrl: string, key: string, gateway: boolean): string {
	const namespace = resolveModelCacheProviderId("openai", { baseUrl });
	const tag = gateway ? "gateway-litellm-v1" : "endpoint-v2";
	return `${namespace}:${tag}:${Bun.hash(`${key}\u0000${baseUrl.trim().replace(/\/+$/, "")}`).toString(36)}`;
}

function cachedIds(db: string, baseUrl: string, key: string, gateway: boolean, chatOnly = true): string[] | undefined {
	return readModelCache(rowId(baseUrl, key, gateway), 3_600_000, Date.now, db)
		?.models.filter(model => !chatOnly || modelKind(model) === "chat")
		.map(model => model.id)
		.sort();
}

function offered(registry: ModelRegistry): string[] {
	return registry
		.getAvailableForProviders(new Set(["openai"]), "chat")
		.map(model => model.id)
		.sort();
}

function listFor(key: string | null): Response {
	const id =
		key === `Bearer ${FILE_KEY}` || key === `Bearer ${C1}`
			? "gpt-4o"
			: key === `Bearer ${OTHER_KEY}` || key === `Bearer ${C2}`
				? "gpt-4.1"
				: undefined;
	if (!id) return Response.json({ error: "unexpected fixture credential" }, { status: 401 });
	return Response.json({ object: "list", data: [{ id, object: "model", owned_by: "openai", mode: "chat" }] });
}

describe("gateway credential lifecycle", () => {
	let dir: string;
	let modelsPath: string;
	let db: string;
	let auth: AuthStorage;
	let env: Array<[string, string | undefined]>;

	beforeEach(async () => {
		resetSettingsForTest();
		env = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-credentials-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		modelsPath = path.join(dir, "models.json");
		db = path.join(dir, "models.db");
		auth = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		invalidateAllCommandConfigs();
		resetSettingsForTest();
		for (const [name, value] of env) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		auth.close();
	});

	function configure(baseUrl = GW, key = FILE_KEY, gateway = true, file = modelsPath) {
		fs.writeFileSync(
			file,
			JSON.stringify({
				providers: {
					openai: {
						baseUrl,
						[KEY_FIELD]: key,
						...(gateway ? { gateway: "litellm" } : {}),
					},
				},
			}),
		);
	}

	function network(holdFirst = false) {
		const requests: Array<{ url: string; authorization: string | null }> = [];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fetch: FetchImpl = async (input, init) => {
			const url = String(input);
			if (url.startsWith("https://catalog.stencil.so/")) return Response.json({}, { status: 503 });
			if (url === `${GW}/models`) {
				const key = new Headers(init?.headers).get("authorization");
				requests.push({ url, authorization: key });
				if (holdFirst && requests.length === 1) {
					started.resolve();
					await release.promise;
				}
				return listFor(key);
			}
			return new Response("unexpected request", { status: 404 });
		};
		return { fetch, requests, started, release };
	}

	async function turn(registry: ModelRegistry): Promise<string[]> {
		const sent: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (String(input) !== `${GW}/responses`) return new Response("unexpected request", { status: 404 });
				sent.push(new Headers(init?.headers).get("authorization") ?? "");
				return responseStream();
			}),
		);
		const model = registry.find("openai", "gpt-4o");
		if (!model) throw new Error("fixture model was not discovered");
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			authStorage: auth,
			modelRegistry: registry,
			sessionManager: SessionManager.inMemory(dir),
			model,
			settings: Settings.isolated(),
			hasUI: true,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			rules: [],
			preloadedCustomToolPaths: [],
			toolNames: ["read"],
		});
		try {
			await session.prompt("Reply OK.");
			await session.waitForIdle();
		} finally {
			await session.dispose();
		}
		return sent;
	}

	for (const source of ["runtime", "config"] as const) {
		test(`K16${source === "runtime" ? "a" : "c"}: ${source} override changes the session key, not the list or its cache identity`, async () => {
			configure();
			const net = network();
			const registry = new ModelRegistry(auth, modelsPath, { fetch: net.fetch, cacheDbPath: db });
			if (source === "runtime") auth.keys.setRuntime("openai", OTHER_KEY);
			else auth.keys.setConfig("openai", OTHER_KEY);
			await registry.refreshProvider("openai", "online");
			expect(net.requests.map(request => request.authorization)).toEqual([`Bearer ${FILE_KEY}`]);
			expect(offered(registry)).toEqual(["gpt-4o"]);
			expect(cachedIds(db, GW, FILE_KEY, true)).toEqual(["gpt-4o"]);
			expect(cachedIds(db, GW, OTHER_KEY, true)).toBeUndefined();
			expect(await turn(registry)).toEqual([`Bearer ${OTHER_KEY}`]);
		}, 60_000);
	}

	test("K16b supplementary: changing runtime key while the list response is held keeps the file-key roster", async () => {
		configure();
		const net = network(true);
		const registry = new ModelRegistry(auth, modelsPath, { fetch: net.fetch, cacheDbPath: db });
		const pending = registry.refreshProvider("openai", "online");
		try {
			await net.started.promise;
			auth.keys.setRuntime("openai", OTHER_KEY);
		} finally {
			net.release.resolve();
		}
		await pending;
		expect(net.requests.map(request => request.authorization)).toEqual([`Bearer ${FILE_KEY}`]);
		expect(offered(registry)).toEqual(["gpt-4o"]);
		expect(cachedIds(db, GW, FILE_KEY, true)).toEqual(["gpt-4o"]);
	}, 60_000);

	test("K16b: a runtime-key change at the candidate pre-request pause keeps the file-key roster", async () => {
		configure();
		const net = network();
		const registry = new ModelRegistry(auth, modelsPath, { fetch: net.fetch, cacheDbPath: db });
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const peek = auth.keys.peek.bind(auth.keys);
		let peeked = false;
		// Held before the discovery key resolves, so the runtime key set during the hold is the one the pass
		// reads; the gateway list must still ask with the configured key.
		vi.spyOn(auth.keys, "peek").mockImplementation(async (provider, options) => {
			if (provider === "openai" && !peeked) {
				peeked = true;
				reached.resolve();
				await release.promise;
			}
			return peek(provider, options);
		});
		const pending = registry.refreshProvider("openai", "online");
		try {
			await reached.promise;
			expect(peeked).toBe(true);
			expect(net.requests).toEqual([]);
			auth.keys.setRuntime("openai", OTHER_KEY);
		} finally {
			release.resolve();
			await pending;
		}
		expect(net.requests.map(request => request.authorization)).toEqual([`Bearer ${FILE_KEY}`]);
		expect(offered(registry)).toEqual(["gpt-4o"]);
		expect(cachedIds(db, GW, FILE_KEY, true)).toEqual(["gpt-4o"]);
	}, 60_000);

	test("K16b: a runtime-key change during landing preparation still publishes the file-key roster", async () => {
		configure();
		const net = network();
		const registry = new ModelRegistry(auth, modelsPath, { fetch: net.fetch, cacheDbPath: db });
		const preparing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { runSlicedWork } = slicedWork;
		let held = false;
		vi.spyOn(slicedWork, "runSlicedWork").mockImplementation(work => {
			if (!held && registry.getProviderDiscoveryState("openai")?.source === "provider") {
				held = true;
				preparing.resolve();
				return release.promise.then(() => runSlicedWork(work));
			}
			return runSlicedWork(work);
		});
		const pending = registry.refreshProvider("openai", "online");
		try {
			await preparing.promise;
			// This state is installed only after the pass's first supersession check.
			expect(registry.getProviderDiscoveryState("openai")).toMatchObject({
				source: "provider",
				models: ["gpt-4o"],
			});
			expect(net.requests.map(request => request.authorization)).toEqual([`Bearer ${FILE_KEY}`]);
			auth.keys.setRuntime("openai", OTHER_KEY);
		} finally {
			release.resolve();
		}
		await pending;
		expect(offered(registry)).toEqual(["gpt-4o"]);
		expect(cachedIds(db, GW, FILE_KEY, true)).toEqual(["gpt-4o"]);
	}, 60_000);

	test("K16e: without gateway opt-in the runtime key's list is fetched but filters no bundled peer", async () => {
		configure(GW, FILE_KEY, false);
		const net = network();
		const registry = new ModelRegistry(auth, modelsPath, { fetch: net.fetch, cacheDbPath: db });
		auth.keys.setRuntime("openai", OTHER_KEY);
		await registry.refreshProvider("openai", "online");
		expect(net.requests.map(request => request.authorization)).toEqual([`Bearer ${OTHER_KEY}`]);
		// Red before the runtime-key fix: the other key's one-item list is the roster and filters `gpt-4o` out.
		expect(offered(registry)).toEqual(expect.arrayContaining(["gpt-4.1", "gpt-4o"]));
		// The other key's list is the session's: the configured key's row never holds it.
		expect(cachedIds(db, GW, FILE_KEY, false)).toBeUndefined();
	}, 60_000);

	test("K16d: CLI api-key reaches the turn but not the gateway list", async () => {
		const requests: Array<{ path: string; authorization: string | null }> = [];
		// Print mode starts its list request in the background after the session exists
		// (main.ts `createSession`), so the turn waits for it before it answers. The 15 s bound is
		// reached only when no list request comes; the CLI is another process, so fake timers cannot drive it.
		const listed = Promise.withResolvers<void>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const pathname = new URL(request.url).pathname;
				const authorization = request.headers.get("authorization");
				requests.push({ path: pathname, authorization });
				if (pathname === "/v1/models") {
					listed.resolve();
					return listFor(authorization);
				}
				if (pathname === "/v1/responses") {
					await Promise.race([listed.promise, Bun.sleep(15_000)]);
					return responseStream();
				}
				return new Response("unexpected request", { status: 404 });
			},
		});
		const baseUrl = `http://127.0.0.1:${server.port}/v1`;
		const home = path.join(dir, "home");
		const agentDir = path.join(home, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const modelsFile = path.join(agentDir, "models.json");
		configure(baseUrl, FILE_KEY, true, modelsFile);
		// The real CLI entry (`runRootCommand`) in a child without PI_TEST_RUNTIME: with it, the
		// registry's default fetch rejects every request (model-registry.ts, `isBunTestRuntime`), so
		// no list request could ever be seen. The child keeps credentials and settings in memory, and
		// its fetch reaches only this server; the models.dev catalog answers 503.
		const sourceDir = path.resolve(import.meta.dir, "../src");
		const script = path.join(dir, "cli-fixture.ts");
		const args = [
			"--no-session",
			"--no-extensions",
			"--no-title",
			"--no-skills",
			"--no-rules",
			"--no-lsp",
			"--no-prewalk",
			"--model",
			"openai/gpt-4o",
			"--api-key",
			OTHER_KEY,
			"-p",
			"Reply OK.",
		];
		fs.writeFileSync(
			script,
			[
				`import { parseArgs } from ${JSON.stringify(path.join(sourceDir, "cli/args.ts"))};`,
				`import { runRootCommand } from ${JSON.stringify(path.join(sourceDir, "main.ts"))};`,
				`import { Settings } from ${JSON.stringify(path.join(sourceDir, "config/settings.ts"))};`,
				`import { AuthStorage } from ${JSON.stringify(path.join(sourceDir, "session/auth-storage.ts"))};`,
				`const origin = ${JSON.stringify(server.url.origin)};`,
				"const realFetch = globalThis.fetch;",
				"globalThis.fetch = Object.assign((input, init) => {",
				"\tconst url = input instanceof Request ? input.url : String(input);",
				'\treturn url.startsWith(origin) ? realFetch(input, init) : Promise.resolve(new Response("", { status: 503 }));',
				"}, realFetch);",
				`const args = ${JSON.stringify(args)};`,
				"const settings = Settings.isolated({ retry: { enabled: false, modelFallback: false }, compaction: { enabled: false },",
				'\tmarketplace: { autoUpdate: "off" }, telemetry: { otlpExportEnabled: false } });',
				'const authStorage = await AuthStorage.create(":memory:");',
				"await runRootCommand(parseArgs(args), args, { settings, discoverAuthStorage: async () => authStorage });",
			].join("\n"),
		);
		const child = Bun.spawn([process.execPath, script], {
			cwd: dir,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: {
				PATH: process.env.PATH,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: dir,
				PI_CODING_AGENT_DIR: agentDir,
				AWS_EC2_METADATA_DISABLED: "true",
				NO_COLOR: "1",
			},
		});
		try {
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect(exitCode, stderr).toBe(0);
			expect(stdout).toContain("ok");
			expect(
				requests.filter(request => request.path === "/v1/models").map(request => request.authorization),
			).toEqual([`Bearer ${FILE_KEY}`]);
			expect(
				requests.filter(request => request.path === "/v1/responses").map(request => request.authorization),
			).toEqual([`Bearer ${OTHER_KEY}`]);
			expect(cachedIds(path.join(agentDir, "models.db"), baseUrl, FILE_KEY, true)).toEqual(["gpt-4o"]);
			const restarted = new ModelRegistry(auth, modelsFile, {
				cacheDbPath: path.join(agentDir, "models.db"),
				fetch: async () => new Response("", { status: 503 }),
			});
			expect(offered(restarted)).toEqual(["gpt-4o"]);
		} finally {
			server.stop(true);
		}
	}, 60_000);

	test("K18: command refresh with a held old reply matches the base endpoint's picker and persisted payload", async () => {
		async function sequence(gateway: boolean) {
			const root = path.join(dir, gateway ? "gateway" : "base");
			fs.mkdirSync(root);
			const tokenFile = path.join(root, "token");
			const file = path.join(root, "models.json");
			const cache = path.join(root, "models.db");
			fs.writeFileSync(tokenFile, C1);
			const key = `!cat ${JSON.stringify(tokenFile)}`;
			configure(GW, key, gateway, file);
			const net = network(true);
			const registry = new ModelRegistry(auth, file, { fetch: net.fetch, cacheDbPath: cache });
			const old = registry.refreshProvider("openai", "online");
			try {
				await net.started.promise;
				fs.writeFileSync(tokenFile, C2);
				await registry.refreshProvider("openai", "online", { refreshCommandCredentials: true });
				expect(net.requests.map(request => request.authorization)).toEqual([`Bearer ${C1}`, `Bearer ${C2}`]);
			} finally {
				net.release.resolve();
			}
			await old;
			const picker = offered(registry);
			const payload = readModelCache(rowId(GW, key, gateway), 3_600_000, Date.now, cache)?.models;
			expect(payload).toBeDefined();
			return { picker, payload };
		}
		const base = await sequence(false);
		const gateway = await sequence(true);
		expect(gateway.picker).toEqual(base.picker);
		expect(gateway.payload).toEqual(base.payload);
	}, 60_000);
});
