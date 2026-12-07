import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	type CloudBrowserProviderId,
	openCloudBrowserSession,
	releaseCloudBrowserSessions,
} from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/index";
import { type CloudProfileStore, fileProfileStore } from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/common";
import {
	acquireBrowser,
	type BrowserHandle,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { chromiumAvailable } from "./chromium-probe";

const API_KEY = "sk-cloud-secret-value";

interface Call {
	method: string;
	path: string;
	headers: Record<string, string>;
	body: unknown;
}

type Reply = { status?: number; body?: unknown };

interface FakeVendor {
	calls: Call[];
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	routes(): string[];
}

/** A vendor API answering `METHOD /path` routes with canned JSON, recording every call. */
function fakeVendor(routes: Record<string, Reply | ((call: Call) => Reply)>): FakeVendor {
	const calls: Call[] = [];
	const fetch = async (url: string, init: RequestInit): Promise<Response> => {
		const parsed = new URL(url);
		const call: Call = {
			method: init.method ?? "GET",
			path: `${parsed.pathname}${parsed.search}`,
			headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])),
			body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
		};
		calls.push(call);
		const route = routes[`${call.method} ${call.path}`];
		if (!route)
			return new Response(JSON.stringify({ message: `no route ${call.method} ${call.path}` }), { status: 404 });
		const reply = typeof route === "function" ? route(call) : route;
		const status = reply.status ?? 200;
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status });
	};
	return { calls, fetch, routes: () => calls.map(call => `${call.method} ${call.path}`) };
}

function memoryProfiles(): CloudProfileStore & { ids: Map<string, string[]> } {
	const ids = new Map<string, string[]>();
	return {
		ids,
		get: async key => ids.get(key) ?? [],
		add: async (key, id) => {
			ids.set(key, [id, ...(ids.get(key) ?? []).filter(known => known !== id)]);
		},
	};
}

async function open(
	provider: CloudBrowserProviderId,
	vendor: FakeVendor,
	opts: { profile?: string; profiles?: CloudProfileStore; env?: Record<string, string> } = {},
) {
	return await openCloudBrowserSession(provider, opts.profile, {
		env: {
			STEEL_API_KEY: API_KEY,
			BROWSERBASE_API_KEY: API_KEY,
			KERNEL_API_KEY: API_KEY,
			BROWSER_USE_API_KEY: API_KEY,
			...opts.env,
		},
		fetch: vendor.fetch,
		profiles: opts.profiles ?? memoryProfiles(),
	});
}

describe("cloud browser vendors", () => {
	it("Steel: creates a profile on the first run, loads and saves it on the next, and releases each session", async () => {
		let n = 0;
		const vendor = fakeVendor({
			"POST /v1/sessions": call => {
				n++;
				const sent = call.body;
				const profileId = isRecord(sent) && typeof sent.profileId === "string" ? sent.profileId : "prof-1";
				return {
					body: {
						id: `s${n}`,
						websocketUrl: `wss://connect.steel.dev?sessionId=s${n}`,
						debugUrl: `https://api.steel.dev/v1/sessions/s${n}/player`,
						profileId,
					},
				};
			},
			"POST /v1/sessions/s1/release": { body: { id: "s1", status: "released" } },
			"GET /v1/profiles/prof-1": { body: { id: "prof-1", status: "READY" } },
			"POST /v1/sessions/s2/release": { body: { id: "s2", status: "released" } },
		});
		const profiles = memoryProfiles();
		const first = await open("steel", vendor, { profile: "work", profiles });
		expect(first.cdpUrl).toBe("wss://connect.steel.dev?sessionId=s1");
		expect(first.liveViewUrl).toBe("https://api.steel.dev/v1/sessions/s1/player");
		await first.release();
		const second = await open("steel", vendor, { profile: "work", profiles });
		await second.release();
		await second.release();

		expect(vendor.routes()).toEqual([
			"POST /v1/sessions",
			"POST /v1/sessions/s1/release",
			"GET /v1/profiles/prof-1",
			"POST /v1/sessions",
			"POST /v1/sessions/s2/release",
		]);
		expect(vendor.calls[0].headers["steel-api-key"]).toBe(API_KEY);
		expect(vendor.calls[0].body).toEqual({ persistProfile: true });
		expect(vendor.calls[3].body).toEqual({ persistProfile: true, profileId: "prof-1" });
		expect(profiles.ids.get("steel:work")).toEqual(["prof-1"]);
	});

	it("Browserbase: makes a persisted context once, shows the debugger live view and requests release", async () => {
		let contexts = 0;
		const vendor = fakeVendor({
			"POST /v1/contexts": () => ({ status: 201, body: { id: `ctx-${++contexts}` } }),
			"POST /v1/sessions": {
				status: 201,
				body: { id: "bb1", connectUrl: "wss://connect.browserbase.com?signingKey=sig" },
			},
			"GET /v1/sessions/bb1/debug": {
				body: { debuggerFullscreenUrl: "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=x" },
			},
			"POST /v1/sessions/bb1": { body: { id: "bb1", status: "COMPLETED" } },
			"GET /v1/contexts/ctx-1": { body: { id: "ctx-1" } },
		});
		const profiles = memoryProfiles();
		for (let run = 0; run < 2; run++) {
			const session = await open("browserbase", vendor, {
				profile: "work",
				profiles,
				env: { BROWSERBASE_PROJECT_ID: "proj" },
			});
			expect(session.liveViewUrl).toBe("https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=x");
			await session.release();
		}
		expect(contexts).toBe(1);
		expect(vendor.calls[0]).toMatchObject({ path: "/v1/contexts", body: { name: "work", projectId: "proj" } });
		const sessions = vendor.calls.filter(call => call.path === "/v1/sessions");
		for (const call of sessions) {
			expect(call.headers["x-bb-api-key"]).toBe(API_KEY);
			expect(call.body).toEqual({ projectId: "proj", browserSettings: { context: { id: "ctx-1", persist: true } } });
		}
		expect(vendor.calls.filter(call => call.path === "/v1/sessions/bb1").map(call => call.body)).toEqual([
			{ status: "REQUEST_RELEASE", projectId: "proj" },
			{ status: "REQUEST_RELEASE", projectId: "proj" },
		]);
	});

	it("Kernel: creates the named profile if missing, saves changes into it and deletes the browser", async () => {
		const vendor = fakeVendor({
			"POST /profiles": { status: 409, body: { code: "conflict", message: "profile exists" } },
			"POST /browsers": {
				body: {
					session_id: "k1",
					cdp_ws_url: "wss://proxy.example.onkernel.com:8443/browser/cdp?jwt=abc",
					browser_live_view_url: "https://proxy.example.onkernel.com:8443/browser/live?jwt=abc",
				},
			},
			"DELETE /browsers/k1": { status: 204 },
		});
		const session = await open("kernel", vendor, { profile: "work" });
		expect(session.liveViewUrl).toBe("https://proxy.example.onkernel.com:8443/browser/live?jwt=abc");
		await session.release();
		expect(vendor.routes()).toEqual(["POST /profiles", "POST /browsers", "DELETE /browsers/k1"]);
		expect(vendor.calls[0].headers.authorization).toBe(`Bearer ${API_KEY}`);
		expect(vendor.calls[1].body).toEqual({ profile: { name: "work", save_changes: true } });
	});

	it("Browser Use: reuses the profile of that name, starts the browser with it and stops it", async () => {
		const vendor = fakeVendor({
			"GET /api/v4/profiles?query=work": {
				body: {
					items: [
						{ id: "p-other", name: "work-2" },
						{ id: "p-work", name: "work" },
					],
				},
			},
			"POST /api/v4/browsers": {
				status: 201,
				body: { id: "b1", cdpUrl: "wss://cdp.browser-use.com/b1", liveUrl: "https://live.browser-use.com/b1" },
			},
			"PATCH /api/v4/browsers/b1": { body: { id: "b1", status: "stopped" } },
		});
		const profiles = memoryProfiles();
		const session = await open("browser-use", vendor, { profile: "work", profiles });
		await session.release();
		expect(vendor.routes()).toEqual([
			"GET /api/v4/profiles?query=work",
			"POST /api/v4/browsers",
			"PATCH /api/v4/browsers/b1",
		]);
		expect(vendor.calls[1].body).toEqual({ profileId: "p-work" });
		expect(vendor.calls[2].body).toEqual({ action: "stop" });
		expect(vendor.calls[1].headers["x-browser-use-api-key"]).toBe(API_KEY);
		expect(profiles.ids.get("browser-use:work")).toEqual(["p-work"]);
	});

	it("releases a session whose response lacks its CDP URL, and keeps the key out of vendor errors", async () => {
		const vendor = fakeVendor({
			"POST /v1/sessions": { body: { id: "s1" } },
			"POST /v1/sessions/s1/release": { body: {} },
		});
		const failure = await open("steel", vendor).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ToolError);
		expect(vendor.routes()).toEqual(["POST /v1/sessions", "POST /v1/sessions/s1/release"]);

		const refusing = fakeVendor({
			"POST /v1/sessions": { status: 401, body: { message: `Invalid key ${API_KEY}` } },
		});
		const refused = await open("steel", refusing).catch((error: unknown) => error);
		expect(refused).toBeInstanceOf(ToolError);
		const message = (refused as Error).message;
		expect(message).toContain("HTTP 401");
		expect(message).toContain("Invalid key");
		expect(message).not.toContain(API_KEY);
	});

	it("starts a new profile when the vendor has none omp recorded instead of failing every open on it", async () => {
		const vendor = fakeVendor({
			"GET /v1/contexts/ctx-gone": { status: 404, body: { message: "Context not found" } },
			"POST /v1/contexts": { status: 201, body: { id: "ctx-new" } },
			"POST /v1/sessions": { status: 201, body: { id: "bb2", connectUrl: "wss://connect.browserbase.com/bb2" } },
			"GET /v1/sessions/bb2/debug": { body: {} },
			"POST /v1/sessions/bb2": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("browserbase:work", ["ctx-gone"]);
		const session = await open("browserbase", vendor, { profile: "work", profiles });
		await session.release();
		expect(profiles.ids.get("browserbase:work")?.[0]).toBe("ctx-new");
		expect(vendor.calls.find(call => call.path === "/v1/sessions")?.body).toEqual({
			browserSettings: { context: { id: "ctx-new", persist: true } },
		});
	});

	it("Browserbase: keeps each account's context when the API key rotates or switches accounts and back", async () => {
		// A context id exists only on the account that created it, and context names are unique per account.
		const accountOf: Record<string, string> = { "key-a": "a", "key-a-rotated": "a", "key-b": "b" };
		const account = (call: Call) => accountOf[call.headers["x-bb-api-key"]];
		const contexts = new Map<string, string>();
		const vendor = fakeVendor({
			"POST /v1/contexts": call => {
				const id = `ctx-${account(call)}`;
				if (contexts.has(id)) return { status: 409, body: { message: "Context name already exists" } };
				contexts.set(id, account(call));
				return { status: 201, body: { id } };
			},
			...Object.fromEntries(
				["ctx-a", "ctx-b"].map(id => [
					`GET /v1/contexts/${id}`,
					(call: Call): Reply =>
						contexts.get(id) === account(call)
							? { body: { id } }
							: { status: 404, body: { message: "Context not found" } },
				]),
			),
			"POST /v1/sessions": { status: 201, body: { id: "bb3", connectUrl: "wss://connect.browserbase.com/bb3" } },
			"GET /v1/sessions/bb3/debug": { body: {} },
			"POST /v1/sessions/bb3": { body: {} },
		});
		await using dir = await TempDir.create("@omp-browser-cloud-");
		const profiles = fileProfileStore(path.join(dir.path(), "browser-cloud-profiles.json"));
		for (const key of ["key-a", "key-b", "key-a", "key-a-rotated"]) {
			const session = await open("browserbase", vendor, {
				profile: "work",
				profiles,
				env: { BROWSERBASE_API_KEY: key },
			});
			await session.release();
		}
		const sessions = vendor.calls.filter(call => call.path === "/v1/sessions");
		expect(sessions.map(call => [account(call), call.body])).toEqual([
			["a", { browserSettings: { context: { id: "ctx-a", persist: true } } }],
			["b", { browserSettings: { context: { id: "ctx-b", persist: true } } }],
			["a", { browserSettings: { context: { id: "ctx-a", persist: true } } }],
			["a", { browserSettings: { context: { id: "ctx-a", persist: true } } }],
		]);
		expect(contexts.size).toBe(2);
	});

	it("Steel: loads each account's own profile when the API key switches accounts and back", async () => {
		// A Steel profile id exists only on the account that created it.
		const profileOwners = new Map<string, string>();
		const account = (call: Call) => call.headers["steel-api-key"];
		const vendor = fakeVendor({
			"POST /v1/sessions": call => {
				const sent = call.body;
				let profileId = isRecord(sent) && typeof sent.profileId === "string" ? sent.profileId : undefined;
				if (!profileId) {
					profileId = `prof-${account(call)}-${profileOwners.size + 1}`;
					profileOwners.set(profileId, account(call));
				}
				return { body: { id: "st", websocketUrl: "wss://connect.steel.dev?sessionId=st", profileId } };
			},
			"POST /v1/sessions/st/release": { body: {} },
			...Object.fromEntries(
				["prof-key-a-1", "prof-key-b-2"].map(id => [
					`GET /v1/profiles/${id}`,
					(call: Call): Reply =>
						profileOwners.get(id) === account(call)
							? { body: { id, status: "READY" } }
							: { status: 404, body: { message: "Profile not found" } },
				]),
			),
		});
		await using dir = await TempDir.create("@omp-browser-cloud-");
		const profiles = fileProfileStore(path.join(dir.path(), "browser-cloud-profiles.json"));
		for (const key of ["key-a", "key-b", "key-a"]) {
			const session = await open("steel", vendor, { profile: "work", profiles, env: { STEEL_API_KEY: key } });
			await session.release();
		}
		const sessions = vendor.calls.filter(call => call.path === "/v1/sessions");
		expect(sessions.map(call => [account(call), call.body])).toEqual([
			["key-a", { persistProfile: true }],
			["key-b", { persistProfile: true }],
			["key-a", { persistProfile: true, profileId: "prof-key-a-1" }],
		]);
	});

	it("keeps every profile id recorded at the same time", async () => {
		await using dir = await TempDir.create("@omp-browser-cloud-");
		const file = path.join(dir.path(), "browser-cloud-profiles.json");
		const ids = Array.from({ length: 4 }, (_, i) => `id-${i}`);
		await Promise.all(ids.map(id => fileProfileStore(file).add("steel:work", id)));
		expect([...(await fileProfileStore(file).get("steel:work"))].sort()).toEqual(ids);
	});

	it("names the variable to set when no key is found", async () => {
		const failure = await openCloudBrowserSession("kernel", undefined, {
			env: {},
			fetch: fakeVendor({}).fetch,
		}).catch((error: unknown) => error);
		expect((failure as Error).message).toContain("KERNEL_API_KEY");
	});

	it("releases every open session at exit", async () => {
		const vendor = fakeVendor({
			"POST /browsers": { body: { session_id: "k9", cdp_ws_url: "wss://k/cdp" } },
			"DELETE /browsers/k9": { status: 204 },
		});
		await open("kernel", vendor);
		expect(await releaseCloudBrowserSessions()).toBe(1);
		expect(vendor.routes()).toEqual(["POST /browsers", "DELETE /browsers/k9"]);
		expect(await releaseCloudBrowserSessions()).toBe(0);
	});
});

const CHROMIUM_AVAILABLE = await chromiumAvailable();

describe.skipIf(!CHROMIUM_AVAILABLE)("browser tool on a cloud browser", () => {
	let chromium: BrowserHandle | undefined;
	const saved = { key: process.env.STEEL_API_KEY, base: process.env.STEEL_BASE_URL };

	function headless(): PuppeteerBrowserHandle {
		if (!chromium || !("browser" in chromium)) throw new Error("Expected a Puppeteer browser");
		return chromium;
	}

	/** Steel's sessions API, serving the local headless Chromium's websocket as the session's CDP URL. */
	function startSteel(websocketUrl: string) {
		const released: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				if (req.headers.get("steel-api-key") !== API_KEY) return new Response("{}", { status: 401 });
				if (req.method === "POST" && url.pathname === "/v1/sessions") {
					return Response.json({
						id: "sess-1",
						websocketUrl,
						debugUrl: "https://app.steel.dev/sessions/sess-1/live",
					});
				}
				const release = /^\/v1\/sessions\/([^/]+)\/release$/.exec(url.pathname);
				if (req.method === "POST" && release) {
					released.push(release[1]);
					return Response.json({ id: release[1], status: "released" });
				}
				return new Response("{}", { status: 404 });
			},
		});
		process.env.STEEL_API_KEY = API_KEY;
		process.env.STEEL_BASE_URL = `http://127.0.0.1:${server.port}`;
		return { server, released };
	}

	function session(): ToolSession {
		return {
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated({
				"browser.enabled": true,
				"browser.relay": false,
				"browser.cmux": false,
				"browser.provider": "steel",
				"tools.maxTimeout": 0,
			}),
		};
	}

	beforeAll(async () => {
		chromium = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	});

	afterEach(() => {
		for (const [name, value] of [
			["STEEL_API_KEY", saved.key],
			["STEEL_BASE_URL", saved.base],
		] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	afterAll(async () => {
		if (chromium) await releaseBrowser(chromium, { kill: true });
	});

	it("opens a tab in the vendor session, shows its live view and releases the session when the tab closes", async () => {
		const steel = startSteel(headless().wsEndpoint);
		try {
			const tool = session();
			const prelude = createBrowserPrelude(tool);
			const opened = await prelude.invoke(
				{ action: "open", name: "cloud", url: "about:blank", timeout: 20 },
				{ session: tool, toolCallId: "cloud-open" },
			);
			const text = opened.content.map(part => ("text" in part ? part.text : "")).join("\n");
			expect(text).toContain("Steel cloud browser (session sess-1)");
			expect(text).toContain("https://app.steel.dev/sessions/sess-1/live");
			expect(text).not.toContain(API_KEY);
			expect(steel.released).toEqual([]);

			await prelude.invoke({ action: "close", name: "cloud" }, { session: tool, toolCallId: "cloud-close" });
			expect(steel.released).toEqual(["sess-1"]);
		} finally {
			steel.server.stop(true);
		}
	}, 30_000);

	it("releases the session when attaching to it fails, naming the session rather than its URL", async () => {
		using refusing = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 403 }) });
		const steel = startSteel(`ws://127.0.0.1:${refusing.port}/session?token=tok-secret`);
		try {
			const tool = session();
			const failure = await createBrowserPrelude(tool)
				.invoke(
					{ action: "open", name: "cloud-refused", timeout: 20 },
					{ session: tool, toolCallId: "cloud-refused" },
				)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(ToolError);
			const message = (failure as Error).message;
			expect(message).toContain("Steel session sess-1");
			expect(message).not.toContain("tok-secret");
			expect(steel.released).toEqual(["sess-1"]);
		} finally {
			steel.server.stop(true);
		}
	}, 30_000);
});
