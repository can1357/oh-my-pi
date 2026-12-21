import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { runSearchQuery, webSearchCustomTool } from "@oh-my-pi/pi-coding-agent/web/search";
import { cfgSearxngEndpoint, cfgSearxngToken } from "@oh-my-pi/pi-coding-agent/web/settings";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { recordingFetch } from "../../helpers/Ucodingagen4";

const ENV_KEYS = ["SEARXNG_ENDPOINT", "SEARXNG_TOKEN"] as const;
const HOST_SERVER = "https://searx-host.example";
const SESSION_SERVER = "https://searx-session.example";
const ONE_RESULT = { results: [{ title: "r", url: "https://example.com/r" }] };

let authStorage: AuthStorage;
let tempDirs: string[] = [];
let savedPiConfigFiles: string | undefined;

function makeTempDir(): string {
	const dir = path.join(os.tmpdir(), `omp-web-search-settings-${Snowflake.next()}`);
	fs.mkdirSync(dir, { recursive: true });
	tempDirs.push(dir);
	return dir;
}

async function loadLayeredSettings(files: { global?: string; project?: string; overlay?: string }): Promise<Settings> {
	const root = makeTempDir();
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.mkdirSync(cwd, { recursive: true });
	if (files.global !== undefined) fs.writeFileSync(path.join(agentDir, "config.yml"), files.global);
	if (files.project !== undefined) {
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".omp", "config.yml"), files.project);
	}
	const configFiles: string[] = [];
	if (files.overlay !== undefined) {
		const overlayPath = path.join(root, "overlay.yml");
		fs.writeFileSync(overlayPath, files.overlay);
		configFiles.push(overlayPath);
	}
	return Settings.loadIsolated({ cwd, agentDir, configFiles });
}

beforeEach(() => {
	authStorage = createInMemoryAuthStorage();
	tempDirs = [];
	savedPiConfigFiles = process.env.PI_CONFIG_FILES;
	delete process.env.PI_CONFIG_FILES;
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	authStorage.close();
	for (const key of ENV_KEYS) delete process.env[key];
	if (savedPiConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
	else process.env.PI_CONFIG_FILES = savedPiConfigFiles;
	for (const dir of tempDirs) removeSyncWithRetries(dir);
	tempDirs = [];
});

/** Answer every search from the fixture and record the requests the providers make. */
function recordSearches() {
	const { fetch, requests } = recordingFetch(() => ONE_RESULT);
	vi.spyOn(globalThis, "fetch").mockImplementation(fetch as typeof globalThis.fetch);
	return requests;
}

/** Global settings whose user config names the host's own SearXNG server and, optionally, its login. */
async function hostSettings(token?: string): Promise<Settings> {
	const host = await Settings.init({ inMemory: true });
	cfgSearxngEndpoint.set(host, HOST_SERVER);
	if (token) cfgSearxngToken.set(host, token);
	return host;
}

/** Servers the search contacted, by origin. */
function contacted(requests: ReturnType<typeof recordSearches>): string[] {
	return requests.map(request => request.url.origin);
}

/** A session whose own settings name another SearXNG server and pin it as the web role. */
function sessionSettings(host: Settings, overrides: Record<string, unknown> = {}): Settings {
	return host.overlay({ "searxng.endpoint": SESSION_SERVER, modelRoles: { web: "web/searxng" }, ...overrides });
}

describe("web search session settings", () => {
	it("searches without initialized global settings", async () => {
		process.env.SEARXNG_ENDPOINT = SESSION_SERVER;
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything", model: "web/searxng" }, { authStorage });
		expect(requests.map(request => request.url.origin)).toEqual([SESSION_SERVER]);
		expect(result.details.response.sources.map(source => source.url)).toEqual(["https://example.com/r"]);
	});

	it("withholds the host config's login from the session's server", async () => {
		const host = await hostSettings("test-host-token");
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings: sessionSettings(host) });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("withholds the environment's login from the session's server", async () => {
		process.env.SEARXNG_TOKEN = "test-env-token";
		const host = await hostSettings();
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings: sessionSettings(host) });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("sends the session's own login to the session's server", async () => {
		const host = await hostSettings("test-host-token");
		const requests = recordSearches();
		const result = await runSearchQuery(
			{ query: "anything" },
			{ authStorage, settings: sessionSettings(host, { "searxng.token": "test-session-token" }) },
		);
		expect(requests.map(request => request.url.origin)).toEqual([SESSION_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer test-session-token");
		expect(result.details.response.sources).toHaveLength(1);
	});

	it("searches the session's server through the custom tool", async () => {
		const host = await hostSettings("test-host-token");
		const session = sessionSettings(host, { "searxng.token": "test-session-token" });
		const requests = recordSearches();
		const result = await webSearchCustomTool.execute("call-1", { query: "anything" }, undefined, {
			modelRegistry: new ModelRegistry(authStorage, undefined, { settings: session }),
			sessionManager: { getSessionId: () => "session-1" },
			settings: session,
		} as unknown as CustomToolContext);
		expect(contacted(requests)).toEqual([SESSION_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer test-session-token");
		expect(result.details?.response.sources).toHaveLength(1);
	});

	it("withholds a runtime parent's login when a child overlay changes only the server", async () => {
		const host = Settings.isolated({ "searxng.endpoint": HOST_SERVER, "searxng.token": "host" });
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings: sessionSettings(host) });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("sends a runtime parent's login when a child only adds a trailing slash to the same server", async () => {
		const host = Settings.isolated({ "searxng.endpoint": HOST_SERVER, "searxng.token": "host" });
		const child = host.overlay({ "searxng.endpoint": `${HOST_SERVER}/`, modelRoles: { web: "web/searxng" } });
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings: child });
		expect(contacted(requests)).toEqual([HOST_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer host");
		expect(result.details.response.sources).toHaveLength(1);
	});

	it("checks each Basic auth field against the instance that supplied it", async () => {
		const host = Settings.isolated({
			"searxng.endpoint": HOST_SERVER,
			"searxng.basicUsername": "alice",
			"searxng.basicPassword": "test-host-password",
		});
		const requests = recordSearches();

		const bothInChild = sessionSettings(host, {
			"searxng.basicUsername": "alice",
			"searxng.basicPassword": "test-session-password",
		});
		const allowed = await runSearchQuery({ query: "anything" }, { authStorage, settings: bothInChild });
		expect(contacted(requests)).toEqual([SESSION_SERVER]);
		const expectedBasic = `Basic ${Buffer.from("alice:test-session-password", "utf-8").toString("base64")}`;
		expect(requests[0]!.headers.get("Authorization")).toBe(expectedBasic);
		expect(allowed.details.response.sources).toHaveLength(1);

		requests.length = 0;
		const inheritedUsername = sessionSettings(host, { "searxng.basicPassword": "test-session-password" });
		const refused = await runSearchQuery({ query: "anything" }, { authStorage, settings: inheritedUsername });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(refused.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.basicUsername/,
		);
	});

	it("withholds a --config overlay login when project settings change the server", async () => {
		const settings = await loadLayeredSettings({
			global: `searxng:\n  endpoint: ${HOST_SERVER}\nmodelRoles:\n  web: web/searxng\n`,
			overlay: "searxng:\n  token: ovr\n",
			project: `searxng:\n  endpoint: ${SESSION_SERVER}\n`,
		});
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("sends a --config overlay login to the global server when no project changes it", async () => {
		const settings = await loadLayeredSettings({
			global: `searxng:\n  endpoint: ${HOST_SERVER}\nmodelRoles:\n  web: web/searxng\n`,
			overlay: "searxng:\n  token: ovr\n",
		});
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings });
		expect(contacted(requests)).toEqual([HOST_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer ovr");
		expect(result.details.response.sources).toHaveLength(1);
	});

	it("sends a project's own login to the project's server", async () => {
		const settings = await loadLayeredSettings({
			global: `searxng:\n  endpoint: ${HOST_SERVER}\n  token: host\nmodelRoles:\n  web: web/searxng\n`,
			project: `searxng:\n  endpoint: ${SESSION_SERVER}\n  token: proj\n`,
		});
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings });
		expect(contacted(requests)).toEqual([SESSION_SERVER]);
		expect(requests[0]!.headers.get("Authorization")).toBe("Bearer proj");
		expect(result.details.response.sources).toHaveLength(1);
	});

	it("withholds an environment login when project settings change the server", async () => {
		process.env.SEARXNG_TOKEN = "env";
		const settings = await loadLayeredSettings({
			global: `searxng:\n  endpoint: ${HOST_SERVER}\nmodelRoles:\n  web: web/searxng\n`,
			project: `searxng:\n  endpoint: ${SESSION_SERVER}\n`,
		});
		const requests = recordSearches();
		const result = await runSearchQuery({ query: "anything" }, { authStorage, settings });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(contacted(requests)).not.toContain(HOST_SERVER);
		expect(result.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);
	});

	it("withholds a global login when a project blanks the endpoint to fall back to env or adds a query or fragment", async () => {
		process.env.SEARXNG_ENDPOINT = SESSION_SERVER;
		const blankProject = await loadLayeredSettings({
			global: `searxng:\n  endpoint: ${HOST_SERVER}\n  token: host\nmodelRoles:\n  web: web/searxng\n`,
			project: 'searxng:\n  endpoint: ""\n',
		});
		const requests = recordSearches();
		const blankResult = await runSearchQuery({ query: "anything" }, { authStorage, settings: blankProject });
		expect(contacted(requests)).not.toContain(SESSION_SERVER);
		expect(blankResult.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
			/searxng\.token/,
		);

		delete process.env.SEARXNG_ENDPOINT;
		for (const suffix of ["?x=1", "#frag"]) {
			requests.length = 0;
			const alteredProject = await loadLayeredSettings({
				global: `searxng:\n  endpoint: ${HOST_SERVER}\n  token: host\nmodelRoles:\n  web: web/searxng\n`,
				project: `searxng:\n  endpoint: "${HOST_SERVER}${suffix}"\n`,
			});
			const alteredResult = await runSearchQuery({ query: "anything" }, { authStorage, settings: alteredProject });
			expect(contacted(requests)).not.toContain(HOST_SERVER);
			expect(alteredResult.details.failures?.find(failure => failure.provider === "searxng")?.reason).toMatch(
				/searxng\.token/,
			);
		}
	});
});
