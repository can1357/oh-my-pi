import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import {
	type CloudBrowserProviderId,
	openCloudBrowserSession,
	releaseCloudBrowserSessions,
	resolveCloudCredential,
} from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/index";
import {
	CloudApiError,
	type CloudProfileStore,
	fileProfileStore,
} from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/common";
import { displayEndpoint, endpointRedactor } from "@oh-my-pi/pi-coding-agent/tools/browser/cdp-url";
import { BROWSER_LIVE_VIEW_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/live-view";
import {
	acquireBrowser,
	getBrowsersMapForTest,
	type BrowserHandle,
	type PuppeteerBrowserHandle,
	releaseBrowser,
} from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { selectBrowserKind } from "@oh-my-pi/pi-coding-agent/tools/browser/select-kind";
import { releaseIdleTabsForOwner, releaseTabsForOwner } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { isRecord, logger, TempDir } from "@oh-my-pi/pi-utils";
import { createTestSession, disposeTestSessions } from "../helpers/t-agent-session-7";
import { chromiumAvailable } from "./chromium-probe";

const API_KEY = "sk-cloud-secret-value";
/** A Browser Use session id: its CDP URL is `https://<id>.cdp.browser-use.com`, so the id alone drives the browser. */
const BROWSER_USE_ID = "3f2b8c1e-7a4d-4e9b-9c60-5d1f0a2b7e84";
const NO_RECORDING = { recordSession: false, logSession: false };
/** What every Browserbase session is created with. */
const BROWSERBASE_SESSION = { keepAlive: true, timeout: 3600 };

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

interface BrowserbaseHooks {
	creating?: () => void;
	connecting?: (connection: number) => boolean;
}

/** A vendor API answering `METHOD /path` routes with canned JSON, recording every call. */
function fakeVendor(routes: Record<string, Reply | ((call: Call) => Reply | Promise<Reply>)>): FakeVendor {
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
		const reply = typeof route === "function" ? await route(call) : route;
		const status = reply.status ?? 200;
		return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status });
	};
	return { calls, fetch, routes: () => calls.map(call => `${call.method} ${call.path}`) };
}

function memoryProfiles(): CloudProfileStore & { ids: Map<string, string[]> } {
	const ids = new Map<string, string[]>();
	let turn: Promise<unknown> = Promise.resolve();
	return {
		ids,
		get: async key => ids.get(key) ?? [],
		add: async (key, id) => {
			ids.set(key, [id, ...(ids.get(key) ?? []).filter(known => known !== id)]);
		},
		exclusive<T>(allocate: () => Promise<T>): Promise<T> {
			const run = turn.then(allocate);
			turn = run.catch(() => undefined);
			return run;
		},
	};
}

async function open(
	provider: CloudBrowserProviderId,
	vendor: FakeVendor,
	opts: { profile?: string; profiles?: CloudProfileStore; env?: Record<string, string>; signal?: AbortSignal } = {},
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
		signal: opts.signal,
		pollIntervalMs: 1,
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
		expect(await first.liveView("any-target")).toBe("https://api.steel.dev/v1/sessions/s1/player");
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

	it("Browserbase: makes a persisted context once, unrecorded, shows each tab's live view and requests release", async () => {
		let contexts = 0;
		const vendor = fakeVendor({
			"POST /v1/contexts": () => ({ status: 201, body: { id: `ctx-${++contexts}` } }),
			"POST /v1/sessions": {
				status: 201,
				body: { id: "bb1", connectUrl: "wss://connect.browserbase.com?signingKey=sig" },
			},
			"GET /v1/sessions/bb1/debug": {
				body: {
					debuggerFullscreenUrl: "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=front",
					pages: [
						{ id: "T-START", debuggerFullscreenUrl: "https://www.browserbase.com/devtools?page=start" },
						{ id: "T-OMP", debuggerFullscreenUrl: "https://www.browserbase.com/devtools?page=omp" },
					],
				},
			},
			"POST /v1/sessions/bb1": { body: { id: "bb1", status: "COMPLETED" } },
			"GET /v1/contexts/ctx-1": { body: { id: "ctx-1", projectId: "proj" } },
		});
		const profiles = memoryProfiles();
		for (let run = 0; run < 2; run++) {
			const session = await open("browserbase", vendor, {
				profile: "work",
				profiles,
				env: { BROWSERBASE_PROJECT_ID: "proj" },
			});
			// The link for the page omp opened, not the page Browserbase happens to show in front.
			expect(await session.liveView("T-OMP")).toBe("https://www.browserbase.com/devtools?page=omp");
			expect(await session.liveView("T-UNKNOWN")).toBeUndefined();
			await session.release();
		}
		expect(contexts).toBe(1);
		expect(vendor.calls[0]).toMatchObject({ path: "/v1/contexts", body: { name: "work", projectId: "proj" } });
		const sessions = vendor.calls.filter(call => call.path === "/v1/sessions");
		for (const call of sessions) {
			expect(call.headers["x-bb-api-key"]).toBe(API_KEY);
			expect(call.body).toEqual({
				projectId: "proj",
				...BROWSERBASE_SESSION,
				browserSettings: { ...NO_RECORDING, context: { id: "ctx-1", persist: true } },
			});
		}
		expect(vendor.calls.filter(call => call.path === "/v1/sessions/bb1").map(call => call.body)).toEqual([
			{ status: "REQUEST_RELEASE", projectId: "proj" },
			{ status: "REQUEST_RELEASE", projectId: "proj" },
		]);
	});

	it("Browserbase: never records or logs a session opened without a profile", async () => {
		const vendor = fakeVendor({
			"POST /v1/sessions": { status: 201, body: { id: "bb0", connectUrl: "wss://connect.browserbase.com/bb0" } },
			"POST /v1/sessions/bb0": { body: {} },
		});
		const session = await open("browserbase", vendor);
		await session.release();
		expect(vendor.calls[0].body).toEqual({ ...BROWSERBASE_SESSION, browserSettings: NO_RECORDING });
	});

	it("Browserbase: names the plan when keep alive is refused, and leaves other refusals as they are", async () => {
		const refuse = async (status: number, message: string) => {
			const vendor = fakeVendor({ "POST /v1/sessions": { status, body: { message } } });
			const failure = await open("browserbase", vendor).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(ToolError);
			expect(vendor.routes()).toEqual(["POST /v1/sessions"]);
			return (failure as Error).message;
		};
		const refused = await refuse(403, "Keep alive sessions are not supported on the FREE plan");
		expect(refused).toContain("paid plan");
		expect(refused).toContain("not supported on the FREE plan");
		expect(await refuse(402, "Free plan browser minutes limit reached")).not.toContain("keep alive");
		expect(await refuse(502, "upstream keep-alive connection reset")).not.toContain("paid plan");
	});

	it("Browserbase: does not reuse a recorded context from another project", async () => {
		const vendor = fakeVendor({
			"GET /v1/contexts/ctx-old": { body: { id: "ctx-old", projectId: "proj-old" } },
			"POST /v1/contexts": { status: 201, body: { id: "ctx-new" } },
			"POST /v1/sessions": { status: 201, body: { id: "bb4", connectUrl: "wss://connect.browserbase.com/bb4" } },
			"POST /v1/sessions/bb4": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("browserbase:work", ["ctx-old"]);
		const session = await open("browserbase", vendor, {
			profile: "work",
			profiles,
			env: { BROWSERBASE_PROJECT_ID: "proj-new" },
		});
		await session.release();
		expect(vendor.calls.find(call => call.path === "/v1/sessions")?.body).toEqual({
			projectId: "proj-new",
			...BROWSERBASE_SESSION,
			browserSettings: { ...NO_RECORDING, context: { id: "ctx-new", persist: true } },
		});
		expect(profiles.ids.get("browserbase:work")).toEqual(["ctx-new", "ctx-old"]);
	});

	it("Browserbase: finds the context recorded under another letter case of the profile name", async () => {
		let taken = false;
		const vendor = fakeVendor({
			// Context names are unique per project without regard to case.
			"POST /v1/contexts": () => {
				if (taken) return { status: 409, body: { message: "Context name already exists" } };
				taken = true;
				return { status: 201, body: { id: "ctx-1" } };
			},
			"GET /v1/contexts/ctx-1": { body: { id: "ctx-1" } },
			"POST /v1/sessions": { status: 201, body: { id: "bb6", connectUrl: "wss://connect.browserbase.com/bb6" } },
			"POST /v1/sessions/bb6": { body: {} },
		});
		const profiles = memoryProfiles();
		for (const profile of ["Work", "work"]) {
			await (await open("browserbase", vendor, { profile, profiles })).release();
		}
		const context = { ...NO_RECORDING, context: { id: "ctx-1", persist: true } };
		expect(vendor.calls.filter(call => call.path === "/v1/sessions").map(call => call.body)).toEqual([
			{ ...BROWSERBASE_SESSION, browserSettings: context },
			{ ...BROWSERBASE_SESSION, browserSettings: context },
		]);
	});

	it("Browserbase: reports a taken context name as the profile's problem, creating no session and recording nothing", async () => {
		const refuse = async (status: number) => {
			const vendor = fakeVendor({ "POST /v1/contexts": { status, body: { message: "refused" } } });
			const profiles = memoryProfiles();
			const failure = await open("browserbase", vendor, { profile: "work", profiles }).catch(
				(error: unknown) => error,
			);
			expect(vendor.routes()).toEqual(["POST /v1/contexts"]);
			expect(profiles.ids.size).toBe(0);
			return failure;
		};
		const taken = await refuse(409);
		expect(taken).toBeInstanceOf(ToolError);
		expect(taken).not.toBeInstanceOf(CloudApiError);
		expect(await refuse(500)).toBeInstanceOf(CloudApiError);
	});

	it("Browserbase: two omp processes opening a new profile at once create one context", async () => {
		let created = 0;
		const vendor = fakeVendor({
			"POST /v1/contexts": async () => {
				// A real delay: the second process waits on an OS file lock, which no fake clock or signal reaches, and
				// without the lock its lookup must land while this create is in flight.
				await Bun.sleep(20);
				return ++created === 1
					? { status: 201, body: { id: "ctx-1" } }
					: { status: 409, body: { message: "Context name already exists" } };
			},
			"GET /v1/contexts/ctx-1": { body: { id: "ctx-1" } },
			"POST /v1/sessions": { status: 201, body: { id: "bb5", connectUrl: "wss://connect.browserbase.com/bb5" } },
			"POST /v1/sessions/bb5": { body: {} },
		});
		await using dir = await TempDir.create("@omp-browser-cloud-");
		const file = path.join(dir.path(), "browser-cloud-profiles.json");
		const sessions = await Promise.all(
			[fileProfileStore(file), fileProfileStore(file)].map(profiles =>
				open("browserbase", vendor, { profile: "work", profiles }),
			),
		);
		await Promise.all(sessions.map(session => session.release()));
		expect(created).toBe(1);
		expect(vendor.calls.filter(call => call.path === "/v1/sessions").map(call => call.body)).toEqual([
			{ ...BROWSERBASE_SESSION, browserSettings: { ...NO_RECORDING, context: { id: "ctx-1", persist: true } } },
			{ ...BROWSERBASE_SESSION, browserSettings: { ...NO_RECORDING, context: { id: "ctx-1", persist: true } } },
		]);
	});

	it("Kernel: creates the named profile if missing, saves changes into it and deletes the browser", async () => {
		const vendor = fakeVendor({
			"POST /profiles": { status: 409, body: { code: "conflict", message: "profile exists" } },
			"GET /profiles/work": { body: { id: "kp1", name: "work" } },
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
		expect(await session.liveView("any-target")).toBe("https://proxy.example.onkernel.com:8443/browser/live?jwt=abc");
		await session.release();
		expect(vendor.routes()).toEqual([
			"POST /profiles",
			"GET /profiles/work",
			"POST /browsers",
			"DELETE /browsers/k1",
		]);
		expect(vendor.calls[0].headers.authorization).toBe(`Bearer ${API_KEY}`);
		expect(vendor.calls[2].body).toEqual({ profile: { name: "work", save_changes: true } });
	});

	it("Kernel: fails the open when the profile could not be stored instead of loading a missing one", async () => {
		const vendor = fakeVendor({
			"POST /profiles": {
				status: 409,
				body: { code: "profile_storage_unavailable", message: "profile storage is paused" },
			},
			"GET /profiles/work": { status: 404, body: { code: "not_found", message: "no profile" } },
		});
		const failure = await open("kernel", vendor, { profile: "work" }).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ToolError);
		expect((failure as Error).message).toContain("profile storage is paused");
		expect(vendor.routes()).toEqual(["POST /profiles"]);
	});

	it("Browser Use: reuses the profile of that name, starts the browser with it and stops it", async () => {
		const vendor = fakeVendor({
			"GET /api/v4/profiles?query=work&pageSize=100&pageNumber=1": {
				body: {
					items: [
						{ id: "p-other", name: "work-2" },
						{ id: "p-work", name: "work" },
					],
					totalItems: 2,
				},
			},
			"POST /api/v4/browsers": {
				status: 201,
				body: {
					id: "b1",
					cdpUrl: "https://b1.cdp.browser-use.com/?token=t1",
					liveUrl: "https://live.browser-use.com/b1",
				},
			},
			"PATCH /api/v4/browsers/b1": { body: { id: "b1", status: "stopped" } },
		});
		const profiles = memoryProfiles();
		const session = await open("browser-use", vendor, { profile: "work", profiles });
		// Documented as https; its websocket form is the one omp can connect to.
		expect(session.cdpUrl).toBe("wss://b1.cdp.browser-use.com/?token=t1");
		await session.release();
		expect(vendor.routes()).toEqual([
			"GET /api/v4/profiles?query=work&pageSize=100&pageNumber=1",
			"POST /api/v4/browsers",
			"PATCH /api/v4/browsers/b1",
		]);
		expect(vendor.calls[1].body).toEqual({ profileId: "p-work" });
		expect(vendor.calls[2].body).toEqual({ action: "stop" });
		expect(vendor.calls[1].headers["x-browser-use-api-key"]).toBe(API_KEY);
		expect(profiles.ids.get("browser-use:work")).toEqual(["p-work"]);
	});

	it("Browser Use: finds the profile of that name on a later page of the search instead of creating another", async () => {
		const page = (n: number) => `GET /api/v4/profiles?query=work&pageSize=100&pageNumber=${n}`;
		const vendor = fakeVendor({
			[page(1)]: {
				body: {
					items: Array.from({ length: 100 }, (_, i) => ({ id: `p-${i}`, name: `work-${i}` })),
					totalItems: 101,
				},
			},
			[page(2)]: { body: { items: [{ id: "p-work", name: "work" }], totalItems: 101 } },
			"POST /api/v4/browsers": { status: 201, body: { id: "b2", cdpUrl: "wss://cdp.browser-use.com/b2" } },
			"PATCH /api/v4/browsers/b2": { body: {} },
		});
		const session = await open("browser-use", vendor, { profile: "work" });
		await session.release();
		expect(vendor.routes()).not.toContain("POST /api/v4/profiles");
		expect(vendor.calls.find(call => call.path === "/api/v4/browsers")?.body).toEqual({ profileId: "p-work" });
	});

	it("Steel: waits for a profile Steel is still saving and skips one whose save failed", async () => {
		let checks = 0;
		const vendor = fakeVendor({
			"GET /v1/profiles/prof-failed": { body: { id: "prof-failed", status: "FAILED" } },
			"GET /v1/profiles/prof-saving": () => ({
				body: { id: "prof-saving", status: ++checks < 3 ? "UPLOADING" : "READY" },
			}),
			"POST /v1/sessions": { body: { id: "st2", websocketUrl: "wss://connect.steel.dev?sessionId=st2" } },
			"POST /v1/sessions/st2/release": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("steel:work", ["prof-failed", "prof-saving"]);
		const session = await open("steel", vendor, { profile: "work", profiles });
		await session.release();
		expect(checks).toBe(3);
		expect(vendor.calls.find(call => call.path === "/v1/sessions")?.body).toEqual({
			persistProfile: true,
			profileId: "prof-saving",
		});
	});

	it("Steel: creates a new profile when the only recorded one failed to save", async () => {
		const vendor = fakeVendor({
			"GET /v1/profiles/prof-failed": { body: { id: "prof-failed", status: "FAILED" } },
			"POST /v1/sessions": {
				body: { id: "st3", websocketUrl: "wss://connect.steel.dev?sessionId=st3", profileId: "prof-new" },
			},
			"POST /v1/sessions/st3/release": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("steel:work", ["prof-failed"]);
		const session = await open("steel", vendor, { profile: "work", profiles });
		await session.release();
		expect(vendor.calls.find(call => call.path === "/v1/sessions")?.body).toEqual({ persistProfile: true });
		expect(profiles.ids.get("steel:work")).toEqual(["prof-new", "prof-failed"]);
	});

	it.each(["DELETING", "DELETED"])("Steel: replaces a recorded profile that is %s", async status => {
		const vendor = fakeVendor({
			// Read a second time, the profile is gone for good: a wait for it to become ready ends here.
			"GET /v1/profiles/prof-deleted": () =>
				vendor.calls.length > 1
					? { status: 500, body: { message: "waited for a deleted profile" } }
					: { body: { id: "prof-deleted", status } },
			"POST /v1/sessions": {
				body: { id: "st4", websocketUrl: "wss://connect.steel.dev?sessionId=st4", profileId: "prof-new" },
			},
			"POST /v1/sessions/st4/release": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("steel:work", ["prof-deleted"]);
		const session = await open("steel", vendor, { profile: "work", profiles });
		await session.release();
		expect(profiles.ids.get("steel:work")).toEqual(["prof-new", "prof-deleted"]);
	});

	/** Opens Steel profile `prof-new`, `UPLOADING` until `readyAfterMs`, while its creating session is `live` for `liveMs`. */
	async function openUnsavedSteelProfile(liveMs: number, readyAfterMs: number) {
		const start = Date.now();
		const elapsed = () => Date.now() - start;
		const vendor = fakeVendor({
			"GET /v1/profiles/prof-new": () => {
				// Each check takes a second of the clock the wait is measured by.
				setSystemTime(new Date(Date.now() + 1_000));
				const status = elapsed() >= readyAfterMs ? "READY" : "UPLOADING";
				return { body: { id: "prof-new", status, sourceSessionId: "creator" } };
			},
			"GET /v1/sessions/creator": () => ({
				body: { id: "creator", status: elapsed() < liveMs ? "live" : "released" },
			}),
			"POST /v1/sessions": { body: { id: "st5", websocketUrl: "wss://connect.steel.dev?sessionId=st5" } },
			"POST /v1/sessions/st5/release": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("steel:work", ["prof-new"]);
		try {
			const session = await open("steel", vendor, { profile: "work", profiles });
			await session.release();
			return { opened: true, elapsedMs: elapsed(), message: "" };
		} catch (error) {
			return { opened: false, elapsedMs: elapsed(), message: (error as Error).message };
		} finally {
			setSystemTime();
		}
	}

	it("Steel: soon fails an open whose new profile another running session is still creating, naming the reason", async () => {
		const result = await openUnsavedSteelProfile(Infinity, Infinity);
		expect(result.opened).toBe(false);
		// Well inside the default 30 s open timeout, whose generic message would hide this one.
		expect(result.elapsedMs).toBeLessThan(10_000);
		expect(result.message).toContain("still creating the profile");
		expect(result.message).toContain('"work"');
	});

	it("Steel: reports a profile that is still uploading before the default open timeout", async () => {
		const result = await openUnsavedSteelProfile(0, Infinity);
		expect(result.opened).toBe(false);
		expect(result.elapsedMs).toBeLessThan(20_000);
	});

	it("Steel: opens a new profile whose creating session is just being released", async () => {
		expect((await openUnsavedSteelProfile(3_000, 8_000)).opened).toBe(true);
	});

	it("creates no session once the caller gave up while the profile was being prepared", async () => {
		const created = { status: 201, body: { id: "x" } };
		for (const provider of ["steel", "browserbase", "kernel", "browser-use"] as const) {
			const caller = new AbortController();
			let checks = 0;
			const giveUp = (body: unknown) => () => {
				caller.abort();
				return { body };
			};
			const vendor = fakeVendor({
				// Steel: still uploading when the caller gives up, ready on the next check.
				"GET /v1/profiles/p": () => {
					caller.abort();
					return { body: { id: "p", status: ++checks === 1 ? "UPLOADING" : "READY" } };
				},
				"GET /v1/contexts/p": giveUp({ id: "p" }),
				"POST /profiles": giveUp({ name: "work" }),
				"GET /api/v4/profiles/p": giveUp({ id: "p" }),
				"POST /v1/sessions": created,
				"POST /browsers": created,
				"POST /api/v4/browsers": created,
			});
			const profiles = memoryProfiles();
			profiles.ids.set(`${provider}:work`, ["p"]);
			const failure = await open(provider, vendor, { profile: "work", profiles, signal: caller.signal }).catch(
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(ToolAbortError);
			// One request, the one preparing the profile.
			expect(vendor.calls).toHaveLength(1);
		}
	});

	it("prepares no profile for a caller that gave up while waiting for the profile lock", async () => {
		for (const provider of ["browserbase", "browser-use"] as const) {
			const caller = new AbortController();
			const vendor = fakeVendor({});
			const profiles: CloudProfileStore = {
				...memoryProfiles(),
				async exclusive(allocate) {
					caller.abort();
					return await allocate();
				},
			};
			const failure = await open(provider, vendor, { profile: "work", profiles, signal: caller.signal }).catch(
				(error: unknown) => error,
			);
			expect(failure).toBeInstanceOf(ToolAbortError);
			expect(vendor.calls).toEqual([]);
		}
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

	it("keeps a Browser Use session's id, which addresses its browser, out of errors and logs", async () => {
		const host = `${BROWSER_USE_ID}.cdp.browser-use.com`;
		const release = `PATCH /api/v4/browsers/${BROWSER_USE_ID}`;
		let refused = false;
		const vendor = fakeVendor({
			"POST /api/v4/browsers": { status: 201, body: { id: BROWSER_USE_ID, cdpUrl: `https://${host}` } },
			[release]: () => {
				if (refused) return { status: 204 };
				refused = true;
				return { status: 503, body: { message: `browser ${BROWSER_USE_ID} is busy` } };
			},
		});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const session = await open("browser-use", vendor);
			expect(session.cdpUrl).toBe(`wss://${host}`);
			const redact = endpointRedactor([session.cdpUrl], { cloud: session });
			const shown = [
				displayEndpoint(session.cdpUrl, session),
				redact(`WebSocket connection to 'wss://${host}/' failed`),
				redact(`getaddrinfo ENOTFOUND ${host}`),
			];
			for (const text of shown) expect(text).not.toContain(BROWSER_USE_ID);

			await session.release();
			expect(warn).toHaveBeenCalledTimes(1);
			const logged = JSON.stringify(warn.mock.calls);
			expect(logged).toContain("HTTP 503");
			expect(logged).not.toContain(BROWSER_USE_ID);
			await session.release();
			expect(vendor.routes()).toEqual(["POST /api/v4/browsers", release, release]);
		} finally {
			warn.mockRestore();
		}
	});

	it("redacts a key the vendor echoes across the error's display cut, leaving no prefix of it", async () => {
		const filler = "x".repeat(290);
		const vendor = fakeVendor({
			"POST /v1/sessions": { status: 400, body: { message: `${filler} ${API_KEY} rejected` } },
		});
		const failure = await open("steel", vendor).catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(ToolError);
		expect((failure as Error).message).not.toContain(API_KEY.slice(0, 6));
	});

	it("starts a new profile when the vendor has none omp recorded instead of failing every open on it", async () => {
		const vendor = fakeVendor({
			"GET /v1/contexts/ctx-gone": { status: 404, body: { message: "Context not found" } },
			"POST /v1/contexts": { status: 201, body: { id: "ctx-new" } },
			"POST /v1/sessions": { status: 201, body: { id: "bb2", connectUrl: "wss://connect.browserbase.com/bb2" } },
			"POST /v1/sessions/bb2": { body: {} },
		});
		const profiles = memoryProfiles();
		profiles.ids.set("browserbase:work", ["ctx-gone"]);
		const session = await open("browserbase", vendor, { profile: "work", profiles });
		await session.release();
		expect(profiles.ids.get("browserbase:work")?.[0]).toBe("ctx-new");
		expect(vendor.calls.find(call => call.path === "/v1/sessions")?.body).toEqual({
			...BROWSERBASE_SESSION,
			browserSettings: { ...NO_RECORDING, context: { id: "ctx-new", persist: true } },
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
		const body = (context: string) => ({
			...BROWSERBASE_SESSION,
			browserSettings: { ...NO_RECORDING, context: { id: context, persist: true } },
		});
		expect(sessions.map(call => [account(call), call.body])).toEqual([
			["a", body("ctx-a")],
			["b", body("ctx-b")],
			["a", body("ctx-a")],
			["a", body("ctx-a")],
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

	it("releases at exit a session whose create was still in flight", async () => {
		const respond = Promise.withResolvers<void>();
		const sent = Promise.withResolvers<void>();
		const vendor = fakeVendor({
			"POST /browsers": async () => {
				sent.resolve();
				await respond.promise;
				return { body: { session_id: "k10", cdp_ws_url: "wss://k/cdp" } };
			},
			"DELETE /browsers/k10": { status: 204 },
		});
		const opening = open("kernel", vendor);
		await sent.promise;
		// omp exits after the vendor accepted the create but before its answer arrived.
		const exiting = releaseCloudBrowserSessions();
		respond.resolve();
		expect(await exiting).toBe(1);
		expect(vendor.routes()).toEqual(["POST /browsers", "DELETE /browsers/k10"]);
		await opening;
		expect(await releaseCloudBrowserSessions()).toBe(0);
	});

	it("keeps a session whose release failed and releases it at exit", async () => {
		let attempts = 0;
		const vendor = fakeVendor({
			"POST /browsers": { body: { session_id: "k11", cdp_ws_url: "wss://k/cdp" } },
			"DELETE /browsers/k11": () =>
				++attempts === 1 ? { status: 503, body: { message: "try again later" } } : { status: 204 },
		});
		const session = await open("kernel", vendor);
		await session.release();
		expect(await releaseCloudBrowserSessions()).toBe(1);
		expect(attempts).toBe(2);
		expect(await releaseCloudBrowserSessions()).toBe(0);
	});

	it("sends a release of its own at exit when the one already in flight fails", async () => {
		const respond = Promise.withResolvers<void>();
		let attempts = 0;
		const vendor = fakeVendor({
			"POST /browsers": { body: { session_id: "k13", cdp_ws_url: "wss://k/cdp" } },
			"DELETE /browsers/k13": async () => {
				if (++attempts > 1) return { status: 204 };
				await respond.promise;
				return { status: 503, body: { message: "try again later" } };
			},
		});
		const session = await open("kernel", vendor);
		const closing = session.release();
		// omp exits while the last tab's close still waits for the vendor's answer.
		const exiting = releaseCloudBrowserSessions();
		respond.resolve();
		await Promise.all([closing, exiting]);
		expect(attempts).toBe(2);
		expect(await releaseCloudBrowserSessions()).toBe(0);
	});

	it.each<[CloudBrowserProviderId, string, Reply, string]>([
		["steel", "POST /v1/sessions", { body: { id: "f1" } }, "POST /v1/sessions/f1/release"],
		["browserbase", "POST /v1/sessions", { body: { id: "f1" } }, "POST /v1/sessions/f1"],
		["kernel", "POST /browsers", { body: { session_id: "f1" } }, "DELETE /browsers/f1"],
		["browser-use", "POST /api/v4/browsers", { body: { id: "f1" } }, "PATCH /api/v4/browsers/f1"],
	])(
		"%s: releases at exit a session whose setup and first release both failed",
		async (provider, create, reply, release) => {
			let attempts = 0;
			const vendor = fakeVendor({
				[create]: reply,
				[release]: () =>
					++attempts === 1 ? { status: 503, body: { message: "try again later" } } : { status: 204 },
			});
			const failure = await open(provider, vendor).catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(ToolError);
			expect(attempts).toBe(1);
			expect(await releaseCloudBrowserSessions()).toBe(1);
			expect(vendor.routes()).toEqual([create, release, release]);
			expect(await releaseCloudBrowserSessions()).toBe(0);
		},
	);

	it("releases open sessions at exit without waiting for a create that has not reached the vendor", async () => {
		const released = Promise.withResolvers<void>();
		const vendor = fakeVendor({
			"POST /browsers": { body: { session_id: "k12", cdp_ws_url: "wss://k/cdp" } },
			"DELETE /browsers/k12": () => {
				released.resolve();
				return { status: 204 };
			},
		});
		await open("kernel", vendor);
		const lock = Promise.withResolvers<never>();
		const locking = Promise.withResolvers<void>();
		const exclusive = () => {
			locking.resolve();
			return lock.promise;
		};
		const waiting = open("browserbase", vendor, {
			profile: "work",
			profiles: { ...memoryProfiles(), exclusive },
		}).catch((error: unknown) => error);
		await locking.promise;
		const exiting = releaseCloudBrowserSessions();
		await released.promise;
		lock.reject(new ToolError("lock not acquired"));
		expect(await exiting).toBe(1);
		await waiting;
	});

	it.each([
		["a normal exit", "void postmortem.quit(0);", 0],
		["SIGTERM", 'process.kill(process.pid, "SIGTERM");', 143],
		["an uncaught exception", 'queueMicrotask(() => { throw new Error("crash"); });', 1],
	])(
		"Browserbase: releases an open session on %s",
		async (_name, leave, exitCode) => {
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`
					import { postmortem } from "@oh-my-pi/pi-utils";
					import { openCloudBrowserSession } from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/index";
					import { writeSync } from "node:fs";
					import { setImmediate } from "node:timers/promises";
					postmortem.installProcessHandlers();
					// The open pipe keeps the process running until it is told to leave.
					process.stdin.resume();
					await openCloudBrowserSession("browserbase", undefined, {
						env: { BROWSERBASE_API_KEY: "key" },
						fetch: async (url, init) => {
							// Answered on a later turn of the event loop, so the exit has to wait for it.
							await setImmediate();
							writeSync(1, "answered " + new URL(url).pathname + " " + (JSON.parse(init.body).status ?? "create") + "\\n");
							return Response.json({ id: "bb", connectUrl: "wss://connect.browserbase.com/bb" });
						},
					});
					${leave}
					`,
				],
				{ stdin: "pipe", stdout: "pipe", stderr: "ignore" },
			);
			const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			expect(stdout.trim().split("\n")).toEqual([
				"answered /v1/sessions create",
				"answered /v1/sessions/bb REQUEST_RELEASE",
			]);
			expect(code).toBe(exitCode);
		},
		30_000,
	);

	it("creates no session once omp's exit has begun", async () => {
		// A real exit in a child process: the exit hook does not run on a cleanup the process survives.
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
				import { postmortem } from "@oh-my-pi/pi-utils";
				import { openCloudBrowserSession } from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/index";
				import { writeSync } from "node:fs";
				let exiting = false;
				// Registered before the cloud hook, so it runs after it: the profile is ready only once exit has begun.
				postmortem.register("probe", () => {
					exiting = true;
					writeSync(1, "exit began\\n");
				});
				const opening = openCloudBrowserSession("steel", "work", {
					env: { STEEL_API_KEY: "key" },
					pollIntervalMs: 1,
					profiles: { get: async () => ["p1"], add: async () => {}, exclusive: allocate => allocate() },
					fetch: async (url, init) => {
						const { pathname } = new URL(url);
						writeSync(1, init.method + " " + pathname + "\\n");
						if (pathname === "/v1/profiles/p1") {
							void postmortem.quit(0);
							return Response.json({ status: exiting ? "READY" : "UPLOADING" });
						}
						return Response.json({ id: "s1", websocketUrl: "wss://steel/s1" });
					},
				});
				await opening.catch(() => {});
				`,
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		const lines = stdout.trim().split("\n");
		expect(lines).toContain("GET /v1/profiles/p1");
		expect(lines).toContain("exit began");
		expect(lines).not.toContain("POST /v1/sessions");
	}, 30_000);
});

describe("cloud browser selection", () => {
	const dirs: TempDir[] = [];
	afterAll(() => {
		for (const dir of dirs.splice(0)) dir.removeSync();
	});

	/** A session whose settings have a real project layer (`project`) under the operator's runtime overrides. */
	async function sessionWith(project: string, overrides: Record<string, unknown> = {}): Promise<ToolSession> {
		const dir = TempDir.createSync("@omp-browser-cloud-select-");
		dirs.push(dir);
		const projectDir = path.join(dir.path(), "project");
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		fs.writeFileSync(path.join(projectDir, ".omp", "config.yml"), project);
		const settings = await Settings.loadIsolated({
			cwd: projectDir,
			agentDir: dir.path(),
			inMemory: true,
			overrides: { "browser.relay": false, "browser.cmux": false, "browser.tern": false, ...overrides },
		});
		return { cwd: projectDir, hasUI: false, getSessionFile: () => null, getSessionSpawns: () => null, settings };
	}

	it("ignores a project's settings naming a cloud vendor or profile", async () => {
		const project = "browser:\n  provider: steel\n  cloud:\n    profile: repo-chosen\n";
		const repoOnly = selectBrowserKind({ action: "open" }, await sessionWith(project), {});
		expect(repoOnly.kind).not.toBe("cloud");

		const operator = selectBrowserKind(
			{ action: "open" },
			await sessionWith(project, { "browser.provider": "browserbase" }),
			{},
		);
		expect(operator).toEqual({ kind: "cloud", provider: "browserbase", profile: undefined });
	});

	it('opens the cloud browser for app: "auto" while the relay is on', async () => {
		const tool = await sessionWith("", { "browser.relay": true, "browser.provider": "steel" });
		expect(selectBrowserKind({ action: "open" }, tool, {}).kind).toBe("relay");
		expect(selectBrowserKind({ action: "open", app: "auto" }, tool, {}).kind).toBe("cloud");
	});
});

const CHROMIUM_AVAILABLE = await chromiumAvailable();

// Only the tests that need a browser that answers are gated: a refused attach fails before any page exists.
const itWithChromium = it.skipIf(!CHROMIUM_AVAILABLE);

describe("browser tool on a cloud browser", () => {
	let chromium: BrowserHandle | undefined;
	const VENDOR_ENV = [
		"STEEL_API_KEY",
		"STEEL_BASE_URL",
		"BROWSERBASE_API_KEY",
		"BROWSERBASE_BASE_URL",
		"BROWSER_USE_API_KEY",
		"BROWSER_USE_BASE_URL",
	];
	const saved = VENDOR_ENV.map(name => [name, process.env[name]] as const);
	const OTHER_KEY = "sk-cloud-other-account";

	function headless(): PuppeteerBrowserHandle {
		if (!chromium || !("browser" in chromium)) throw new Error("Expected a Puppeteer browser");
		return chromium;
	}

	/**
	 * Steel's sessions API, serving the local headless Chromium's websocket as each session's CDP URL. Sessions are
	 * numbered as created; `createdBy` lists the key that created each.
	 */
	function startSteel(websocketUrl: string, keys: readonly string[] = [API_KEY]) {
		const released: string[] = [];
		const createdBy: string[] = [];
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const url = new URL(req.url);
				const key = req.headers.get("steel-api-key") ?? "";
				if (!keys.includes(key)) return new Response("{}", { status: 401 });
				if (req.method === "POST" && url.pathname === "/v1/sessions") {
					createdBy.push(key);
					const id = `sess-${createdBy.length}`;
					return Response.json({ id, websocketUrl, debugUrl: `https://app.steel.dev/sessions/${id}/live` });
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
		return { server, released, createdBy };
	}

	/**
	 * A cloud CDP gateway relaying websockets to `target`, except the ones `refuse` picks by their number (1 is omp's own
	 * browser connection, 2 the first tab worker's). `drop` closes one connection from the vendor's side; `onClose` hears
	 * of every connection that closed.
	 */
	function startGateway(
		target: string,
		refuse: (connection: number) => boolean = () => false,
		onClose: (connection: number) => void = () => {},
	) {
		let upgrades = 0;
		const links = new Map<number, { close(): void }>();
		const server = Bun.serve<{ connection: number; upstream?: WebSocket; queued: (string | Buffer)[] }>({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req, server) {
				const connection = ++upgrades;
				if (refuse(connection)) return new Response("connection refused", { status: 403 });
				return server.upgrade(req, { data: { connection, queued: [] } })
					? undefined
					: new Response("no", { status: 400 });
			},
			websocket: {
				open(ws) {
					links.set(ws.data.connection, ws);
					const upstream = new WebSocket(target);
					ws.data.upstream = upstream;
					upstream.onopen = () => {
						for (const message of ws.data.queued.splice(0)) upstream.send(message);
					};
					upstream.onmessage = event => ws.send(event.data as string);
					upstream.onclose = () => ws.close();
				},
				message(ws, message) {
					const upstream = ws.data.upstream;
					if (upstream?.readyState === WebSocket.OPEN) upstream.send(message);
					else ws.data.queued.push(message);
				},
				close(ws) {
					ws.data.upstream?.close();
					onClose(ws.data.connection);
				},
			},
		});
		return {
			url: `ws://127.0.0.1:${server.port}/session?token=tok-secret`,
			drop: (connection: number) => links.get(connection)?.close(),
			[Symbol.dispose]: () => void server.stop(true),
		};
	}

	/**
	 * Browserbase's sessions API over a gateway to the local headless Chromium, with its documented lifetime: a session
	 * created without `keepAlive` ends when any connection to it closes. `connecting` sees each connection before it is
	 * accepted and refuses it by returning false; `creating` runs before a create is answered.
	 */
	function startBrowserbase(hooks: BrowserbaseHooks = {}) {
		const releases: string[] = [];
		const released = Promise.withResolvers<void>();
		const closed = new Map<number, PromiseWithResolvers<void>>();
		const closing = (connection: number) => {
			const entry = closed.get(connection) ?? Promise.withResolvers<void>();
			closed.set(connection, entry);
			return entry;
		};
		let keepAlive = false;
		let created = 0;
		let connections = 0;
		let ended = false;
		const end = () => {
			ended = true;
			for (let connection = 1; connection <= connections; connection++) gateway.drop(connection);
		};
		const gateway = startGateway(
			headless().wsEndpoint,
			connection => {
				connections = connection;
				return ended || hooks.connecting?.(connection) === false;
			},
			connection => {
				if (!keepAlive && !ended) end();
				closing(connection).resolve();
			},
		);
		const server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(req) {
				const { pathname } = new URL(req.url);
				if (req.method === "POST" && pathname === "/v1/sessions") {
					const body: unknown = await req.json();
					keepAlive = isRecord(body) && body.keepAlive === true;
					created++;
					hooks.creating?.();
					return Response.json({ id: "bb", connectUrl: gateway.url }, { status: 201 });
				}
				if (req.method === "POST" && pathname === "/v1/sessions/bb") {
					releases.push("bb");
					released.resolve();
					end();
					return Response.json({ id: "bb", status: "COMPLETED" });
				}
				return Response.json({ pages: [] });
			},
		});
		process.env.BROWSERBASE_API_KEY = API_KEY;
		process.env.BROWSERBASE_BASE_URL = `http://127.0.0.1:${server.port}`;
		return {
			releases,
			released: released.promise,
			drop: gateway.drop,
			created: () => created,
			connectionClosed: (connection: number) => closing(connection).promise,
			[Symbol.dispose]() {
				void server.stop(true);
				gateway[Symbol.dispose]();
			},
		};
	}

	function browserbaseSession(ownerId: string): ToolSession {
		return session(undefined, {
			getEvalKernelOwnerId: () => ownerId,
			settings: Settings.isolated({
				"browser.enabled": true,
				"browser.relay": false,
				"browser.cmux": false,
				"browser.provider": "browserbase",
				"tools.maxTimeout": 0,
			}),
		});
	}

	/** An agent of `registry` with its own omp session, calling the browser tool. */
	function browserAgent(
		registry: AgentRegistry,
		id: string,
		parent?: { id: string; key: string },
		overrides: Partial<ToolSession> = {},
	) {
		const { session: agentSession } = createTestSession();
		registry.register({
			id,
			displayName: id,
			kind: parent === undefined ? "main" : "sub",
			parentId: parent?.id,
			parentSessionKey: parent?.key,
			session: agentSession,
		});
		const tool = session(undefined, {
			agentRegistry: registry,
			getAgentId: () => id,
			getAgentSession: () => agentSession,
			getEvalKernelOwnerId: () => `kernel-${id}`,
			...overrides,
		});
		const prelude = createBrowserPrelude(tool);
		return {
			id,
			key: agentSession.instanceKey,
			invoke: (parameters: { action: string; [key: string]: unknown }) =>
				prelude.invoke(parameters, { session: tool, toolCallId: `${id}-call` }),
		};
	}

	/** Drops omp's own connection to the cloud browser, leaving the tab workers' alone, and waits until omp noticed. */
	async function dropOwnConnection(gateway: { drop(connection: number): void }): Promise<void> {
		const handle = [...getBrowsersMapForTest().values()].find(entry => entry.kind.kind === "cloud");
		if (!handle || !("browser" in handle)) throw new Error("Expected an open cloud browser");
		const dropped = Promise.withResolvers<void>();
		handle.browser.once("disconnected", () => dropped.resolve());
		gateway.drop(1);
		await dropped.promise;
	}

	function session(eventBus?: EventBus, overrides: Partial<ToolSession> = {}): ToolSession {
		return {
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			eventBus,
			settings: Settings.isolated({
				"browser.enabled": true,
				"browser.relay": false,
				"browser.cmux": false,
				"browser.provider": "steel",
				"tools.maxTimeout": 0,
			}),
			...overrides,
		};
	}

	beforeAll(async () => {
		if (!CHROMIUM_AVAILABLE) return;
		chromium = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	});

	afterEach(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});

	afterAll(async () => {
		if (chromium) await releaseBrowser(chromium, { kill: true });
	});

	itWithChromium(
		"opens a tab in the vendor session, hands its live view to the user only, and releases it on close",
		async () => {
			const steel = startSteel(headless().wsEndpoint);
			try {
				const bus = new EventBus();
				const shown: unknown[] = [];
				bus.on(BROWSER_LIVE_VIEW_EVENT_CHANNEL, data => shown.push(data));
				const tool = session(bus);
				const prelude = createBrowserPrelude(tool);
				const opened = await prelude.invoke(
					{ action: "open", name: "cloud", url: "about:blank", timeout: 20 },
					{ session: tool, toolCallId: "cloud-open" },
				);
				const text = opened.content.map(part => ("text" in part ? part.text : "")).join("\n");
				expect(text).toMatch(/Steel cloud browser \(session [0-9a-f]{8}\)/);
				expect(text).not.toContain("sess-1");
				expect(text).toContain("The user has the Steel live view");
				expect(text).not.toContain("https://app.steel.dev/sessions/sess-1/live");
				expect(text).not.toContain(API_KEY);
				expect(shown).toEqual([
					{ tab: "cloud", vendor: "Steel", session: "sess-1", url: "https://app.steel.dev/sessions/sess-1/live" },
				]);
				expect(steel.released).toEqual([]);

				await prelude.invoke({ action: "close", name: "cloud" }, { session: tool, toolCallId: "cloud-close" });
				expect(steel.released).toEqual(["sess-1"]);
			} finally {
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"hands a subagent's live view to the UI on the bus its spawn tree shares",
		async () => {
			const steel = startSteel(headless().wsEndpoint);
			const shared = new EventBus();
			const shown: unknown[] = [];
			shared.on(BROWSER_LIVE_VIEW_EVENT_CHANNEL, data => shown.push(data));
			const tool = session(new EventBus(), { subagentEventBus: shared });
			const prelude = createBrowserPrelude(tool);
			try {
				const opened = await prelude.invoke(
					{ action: "open", name: "child", url: "about:blank", timeout: 20 },
					{ session: tool, toolCallId: "child-open" },
				);
				const text = opened.content.map(part => ("text" in part ? part.text : "")).join("\n");
				expect(text).toContain("The user has the Steel live view");
				expect(shown).toEqual([
					{ tab: "child", vendor: "Steel", session: "sess-1", url: "https://app.steel.dev/sessions/sess-1/live" },
				]);
			} finally {
				await prelude.invoke({ action: "close", name: "child" }, { session: tool, toolCallId: "child-close" });
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"never hands one account's session to a caller with another key, or with none",
		async () => {
			const steel = startSteel(headless().wsEndpoint, [API_KEY, OTHER_KEY]);
			const kind = { kind: "cloud", provider: "steel" } as const;
			const handles: BrowserHandle[] = [];
			try {
				handles.push(await acquireBrowser(kind, { cwd: "/tmp" }));
				process.env.STEEL_API_KEY = OTHER_KEY;
				handles.push(await acquireBrowser(kind, { cwd: "/tmp" }));
				expect(handles[1]).not.toBe(handles[0]);
				expect(steel.createdBy).toEqual([API_KEY, OTHER_KEY]);
				delete process.env.STEEL_API_KEY;
				const keyless = await acquireBrowser(kind, { cwd: "/tmp" }).catch((error: unknown) => error);
				expect(keyless).toBeInstanceOf(ToolError);
				expect(steel.createdBy).toHaveLength(2);
			} finally {
				for (const handle of handles) await releaseBrowser(handle, { kill: false });
				steel.server.stop(true);
			}
			expect(steel.released.sort()).toEqual(["sess-1", "sess-2"]);
		},
		30_000,
	);

	it("keeps one omp session on one of several stored keys", async () => {
		// The attach is refused, so every open creates a session: with the key it resolved.
		using refusing = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 403 }) });
		const steel = startSteel(`ws://127.0.0.1:${refusing.port}/session`, [API_KEY, OTHER_KEY]);
		delete process.env.STEEL_API_KEY;
		const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		try {
			await authStorage.credentials.set("steel", [
				{ type: "api_key", key: API_KEY },
				{ type: "api_key", key: OTHER_KEY },
			]);
			const tool = session(undefined, { authStorage, getSessionId: () => "omp-session" });
			const prelude = createBrowserPrelude(tool);
			for (let n = 0; n < 3; n++) {
				await prelude
					.invoke({ action: "open", name: "keys", timeout: 20 }, { session: tool, toolCallId: `keys-${n}` })
					.catch(() => {});
			}
			expect(steel.createdBy).toHaveLength(3);
			expect(new Set(steel.createdBy).size).toBe(1);
		} finally {
			authStorage.close();
			steel.server.stop(true);
		}
	}, 30_000);

	itWithChromium(
		"lets a subagent whose session resolves another stored key reuse its parent's tab",
		async () => {
			const steel = startSteel(headless().wsEndpoint, [API_KEY, OTHER_KEY]);
			delete process.env.STEEL_API_KEY;
			const authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
			const registry = new AgentRegistry();
			try {
				await authStorage.credentials.set("steel", [
					{ type: "api_key", key: API_KEY },
					{ type: "api_key", key: OTHER_KEY },
				]);
				const keyOf = async (sessionId: string) =>
					(await resolveCloudCredential("steel", { authStorage, sessionId })).apiKey;
				const parentKey = await keyOf("parent");
				let childId: string | undefined;
				for (let n = 0; n < 64 && childId === undefined; n++) {
					if ((await keyOf(`child-${n}`)) !== parentKey) childId = `child-${n}`;
				}
				if (childId === undefined) throw new Error("Expected a session id that resolves the other key");

				const parent = browserAgent(registry, "Main", undefined, { authStorage, getSessionId: () => "parent" });
				const childSession = childId;
				const child = browserAgent(registry, "Child", parent, { authStorage, getSessionId: () => childSession });
				await parent.invoke({ action: "open", name: "handed", url: "about:blank", timeout: 20 });
				const reused = await child.invoke({ action: "open", name: "handed", timeout: 20 });
				const text = reused.content.map(part => ("text" in part ? part.text : "")).join("\n");
				expect(text).toContain('Reused tab "handed" on Steel cloud browser');
				expect(steel.createdBy).toEqual([parentKey]);
				expect(steel.released).toEqual([]);
				await parent.invoke({ action: "close", name: "handed" });
				expect(steel.released).toEqual(["sess-1"]);
			} finally {
				await releaseTabsForOwner("kernel-Main");
				await disposeTestSessions();
				authStorage.close();
				steel.server.stop(true);
			}
		},
		30_000,
	);

	it("releases the session when attaching to it fails, naming the session rather than its URL", async () => {
		const dialed: string[] = [];
		using refusing = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req) {
				dialed.push(req.url);
				return new Response("no", { status: 403 });
			},
		});
		// A quote does not end the URL in the error, and the trailing slash is part of the token.
		const steel = startSteel(`ws://127.0.0.1:${refusing.port}/session?token=tok'secret/`);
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
			expect(message).toMatch(/Steel session [0-9a-f]{8}/);
			expect(message).not.toContain("secret");
			expect(dialed).toEqual([expect.stringMatching(/secret\/$/)]);
			expect(steel.released).toEqual(["sess-1"]);
		} finally {
			steel.server.stop(true);
		}
	}, 30_000);

	it.each(["tok-path", "tok'tok-path"])(
		"keeps a discovered websocket URL out of a failed attach: %s",
		async id => {
			using discovery = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(req) {
					const { host, pathname } = new URL(req.url);
					if (pathname !== "/json/version") return new Response("no", { status: 403 });
					return Response.json({ webSocketDebuggerUrl: `ws://${host}/devtools/browser/${id}?token=tok-query` });
				},
			});
			const steel = startSteel(`http://127.0.0.1:${discovery.port}`);
			try {
				const tool = session();
				const failure = await createBrowserPrelude(tool)
					.invoke(
						{ action: "open", name: "cloud-discovery-refused", timeout: 20 },
						{ session: tool, toolCallId: "cloud-discovery-refused" },
					)
					.catch((error: unknown) => error);
				expect(failure).toBeInstanceOf(ToolError);
				const message = (failure as Error).message;
				expect(message).toMatch(/Steel session [0-9a-f]{8}/);
				expect(message).not.toContain("tok-path");
				expect(message).not.toContain("tok-query");
				expect(steel.released).toEqual(["sess-1"]);
			} finally {
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"ends an open at its deadline when the vendor's live view lookup stalls, keeping the tab",
		async () => {
			const names = ["BROWSERBASE_API_KEY", "BROWSERBASE_BASE_URL"] as const;
			const before = names.map(name => process.env[name]);
			const stalled = Promise.withResolvers<void>();
			// The open's own deadline (17 s, less the time already spent), expired by the test.
			const deadline = new AbortController();
			const realTimeout = AbortSignal.timeout.bind(AbortSignal);
			const timeouts = vi
				.spyOn(AbortSignal, "timeout")
				.mockImplementation(ms => (ms > 16_000 && ms <= 17_000 ? deadline.signal : realTimeout(ms)));
			using server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				idleTimeout: 0,
				async fetch(req) {
					const { pathname } = new URL(req.url);
					if (pathname === "/v1/sessions") return Response.json({ id: "bb", connectUrl: headless().wsEndpoint });
					if (pathname === "/v1/sessions/bb") return Response.json({});
					deadline.abort(new DOMException("deadline", "TimeoutError"));
					await stalled.promise;
					return new Response("{}");
				},
			});
			process.env.BROWSERBASE_API_KEY = API_KEY;
			process.env.BROWSERBASE_BASE_URL = `http://127.0.0.1:${server.port}`;
			const tool = session(undefined, {
				settings: Settings.isolated({
					"browser.enabled": true,
					"browser.relay": false,
					"browser.cmux": false,
					"browser.provider": "browserbase",
					"tools.maxTimeout": 0,
				}),
			});
			const prelude = createBrowserPrelude(tool);
			try {
				const opened = await prelude.invoke(
					{ action: "open", name: "stalled-view", url: "about:blank", timeout: 17 },
					{ session: tool, toolCallId: "stalled-view" },
				);
				expect(deadline.signal.aborted).toBe(true);
				const text = opened.content.map(part => ("text" in part ? part.text : "")).join("\n");
				expect(text).toContain('Opened tab "stalled-view"');
				expect(text).not.toContain("live view");
			} finally {
				stalled.resolve();
				timeouts.mockRestore();
				await prelude.invoke(
					{ action: "close", name: "stalled-view" },
					{ session: tool, toolCallId: "stalled-view-close" },
				);
				for (const [i, name] of names.entries()) {
					if (before[i] === undefined) delete process.env[name];
					else process.env[name] = before[i];
				}
			}
		},
		20_000,
	);

	itWithChromium(
		"keeps the session's CDP URL out of a tab worker's failed connection",
		async () => {
			using gateway = startGateway(headless().wsEndpoint, connection => connection > 1);
			const steel = startSteel(gateway.url);
			try {
				const tool = session();
				const failure = await createBrowserPrelude(tool)
					.invoke({ action: "open", name: "cloud-tab-refused", timeout: 20 }, { session: tool, toolCallId: "tab" })
					.catch((error: unknown) => error);
				expect(failure).toBeInstanceOf(Error);
				const message = (failure as Error).message;
				expect(message).not.toContain("tok-secret");
				expect(message).toMatch(/Steel session [0-9a-f]{8}/);
			} finally {
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"keeps a Browser Use session's id out of the open result and what tab code can read",
		async () => {
			using gateway = startGateway(headless().wsEndpoint);
			using vendor = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: req =>
					Response.json(
						req.method === "POST" ? { id: BROWSER_USE_ID, cdpUrl: gateway.url } : { status: "stopped" },
					),
			});
			process.env.BROWSER_USE_API_KEY = API_KEY;
			process.env.BROWSER_USE_BASE_URL = `http://127.0.0.1:${vendor.port}`;
			const tool = session(undefined, {
				settings: Settings.isolated({
					"browser.enabled": true,
					"browser.relay": false,
					"browser.cmux": false,
					"browser.provider": "browser-use",
					"tools.maxTimeout": 0,
				}),
			});
			const prelude = createBrowserPrelude(tool);
			const invoke = (parameters: { action: string; [key: string]: unknown }) =>
				prelude.invoke(parameters, { session: tool, toolCallId: "browser-use-id" });
			try {
				const opened = await invoke({ action: "open", name: "bu", url: "about:blank", timeout: 20 });
				expect(JSON.stringify(opened)).toContain("Browser Use cloud browser");
				expect(JSON.stringify(opened)).not.toContain(BROWSER_USE_ID);
				const result = await invoke({ action: "run", name: "bu", code: "return browser.wsEndpoint()" });
				expect(JSON.stringify(result)).toContain("Browser Use session");
				expect(JSON.stringify(result)).not.toContain(BROWSER_USE_ID);
			} finally {
				await invoke({ action: "close", name: "bu" });
			}
		},
		30_000,
	);

	itWithChromium(
		"keeps the session's CDP URL out of what tab code can read",
		async () => {
			using gateway = startGateway(headless().wsEndpoint);
			const steel = startSteel(gateway.url);
			const tool = session();
			const prelude = createBrowserPrelude(tool);
			const invoke = (parameters: { action: string; [key: string]: unknown }) =>
				prelude.invoke(parameters, { session: tool, toolCallId: "cloud-endpoint" });
			try {
				await invoke({ action: "open", name: "endpoint", url: "about:blank", timeout: 20 });
				const result = await invoke({
					action: "run",
					name: "endpoint",
					code: "return [browser.wsEndpoint(), page.browser().wsEndpoint(), browser._connection.url()]",
				});
				expect(JSON.stringify(result)).not.toContain("tok-secret");
				expect(result.details).toMatchObject({
					value: Array(3).fill(expect.stringMatching(/^Steel session [0-9a-f]{8}$/)),
				});
			} finally {
				await invoke({ action: "close", name: "endpoint" });
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"reconnects to a session its tabs still use when only omp's own connection dropped",
		async () => {
			using gateway = startGateway(headless().wsEndpoint);
			const steel = startSteel(gateway.url);
			const tool = session();
			const prelude = createBrowserPrelude(tool);
			const invoke = (parameters: { action: string; [key: string]: unknown }) =>
				prelude.invoke(parameters, { session: tool, toolCallId: "cloud-reconnect" });
			try {
				await invoke({ action: "open", name: "held", url: "data:text/html,<title>held</title>", timeout: 20 });
				await dropOwnConnection(gateway);
				await Promise.all(
					["next", "other"].map(name => invoke({ action: "open", name, url: "about:blank", timeout: 20 })),
				);
				expect(steel.createdBy).toHaveLength(1);
				expect(steel.released).toEqual([]);
				const held = await invoke({ action: "run", name: "held", code: "return await page.title()" });
				expect(held.details).toMatchObject({ value: "held" });

				await invoke({ action: "close", name: "held" });
				await invoke({ action: "close", name: "next" });
				expect(steel.released).toEqual([]);
				await invoke({ action: "close", name: "other" });
				expect(steel.released).toEqual(["sess-1"]);
			} finally {
				await invoke({ action: "close", all: true });
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"keeps a session it cannot reconnect to until its last tab closes, opening new tabs in another",
		async () => {
			// Connections 1 and 2 are omp's and the held tab's; 3 is the reconnect.
			using gateway = startGateway(headless().wsEndpoint, connection => connection === 3);
			const steel = startSteel(gateway.url);
			const tool = session();
			const prelude = createBrowserPrelude(tool);
			const invoke = (parameters: { action: string; [key: string]: unknown }) =>
				prelude.invoke(parameters, { session: tool, toolCallId: "cloud-replaced" });
			try {
				await invoke({ action: "open", name: "held", url: "about:blank", timeout: 20 });
				await dropOwnConnection(gateway);
				await invoke({ action: "open", name: "next", url: "about:blank", timeout: 20 });
				expect(steel.createdBy).toHaveLength(2);
				expect(steel.released).toEqual([]);
				await invoke({ action: "close", name: "held" });
				expect(steel.released).toEqual(["sess-1"]);
				await invoke({ action: "close", name: "next" });
				expect(steel.released).toEqual(["sess-1", "sess-2"]);
			} finally {
				await invoke({ action: "close", all: true });
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"creates no session for a subagent reopening its parent's tab whose session cannot be reconnected to",
		async () => {
			// Connections 1 and 2 are omp's and the parent tab's; 3 is the reconnect.
			using gateway = startGateway(headless().wsEndpoint, connection => connection === 3);
			const steel = startSteel(gateway.url);
			const registry = new AgentRegistry();
			const parent = browserAgent(registry, "Main");
			const child = browserAgent(registry, "Child", parent);
			try {
				await parent.invoke({
					action: "open",
					name: "handed",
					url: "data:text/html,<title>held</title>",
					timeout: 20,
				});
				await dropOwnConnection(gateway);
				for (let attempt = 0; attempt < 3; attempt++) {
					const failure = await child
						.invoke({ action: "open", name: "handed", timeout: 20 })
						.catch((error: unknown) => error);
					expect(failure).toBeInstanceOf(ToolError);
					expect(steel.createdBy).toHaveLength(1);
				}
				const held = await parent.invoke({ action: "run", name: "handed", code: "return await page.title()" });
				expect(held.details).toMatchObject({ value: "held" });
				expect(steel.released).toEqual([]);

				// The parent may replace its own tab, and the subagent may open one of its own.
				await parent.invoke({ action: "open", name: "handed", url: "about:blank", timeout: 20 });
				await child.invoke({ action: "open", name: "own", url: "about:blank", timeout: 20 });
				expect(steel.createdBy).toHaveLength(2);
				expect(steel.released).toEqual(["sess-1"]);
			} finally {
				await releaseTabsForOwner("kernel-Child");
				await releaseTabsForOwner("kernel-Main");
				await disposeTestSessions();
				steel.server.stop(true);
			}
		},
		30_000,
	);

	itWithChromium(
		"Browserbase: closing one tab leaves the others and omp's reconnect working, and the last one releases",
		async () => {
			using vendor = startBrowserbase();
			const tool = browserbaseSession("bb-tabs");
			const prelude = createBrowserPrelude(tool);
			const invoke = (parameters: { action: string; [key: string]: unknown }) =>
				prelude.invoke(parameters, { session: tool, toolCallId: "bb-tabs" });
			const title = async () =>
				(await invoke({ action: "run", name: "kept", code: "return await page.title()", timeout: 5 })).details;
			try {
				await invoke({ action: "open", name: "first", url: "about:blank", timeout: 20 });
				await invoke({ action: "open", name: "kept", url: "data:text/html,<title>kept</title>", timeout: 20 });
				await invoke({ action: "close", name: "first" });
				await vendor.connectionClosed(2);
				expect(await title()).toMatchObject({ value: "kept" });

				await dropOwnConnection(vendor);
				await invoke({ action: "open", name: "next", url: "about:blank", timeout: 20 });
				expect(vendor.created()).toBe(1);
				expect(await title()).toMatchObject({ value: "kept" });

				await invoke({ action: "close", name: "next" });
				expect(vendor.releases).toEqual([]);
				await invoke({ action: "close", name: "kept" });
				expect(vendor.releases).toEqual(["bb"]);
			} finally {
				await invoke({ action: "close", all: true });
			}
		},
		30_000,
	);

	itWithChromium(
		"Browserbase: releases the session when its omp session ends or its tabs sit idle",
		async () => {
			const leave: ((owner: string) => Promise<number>)[] = [
				owner => releaseTabsForOwner(owner, { kill: true }),
				owner => releaseIdleTabsForOwner(owner, { idleMs: 0 }),
			];
			for (const [index, reap] of leave.entries()) {
				using vendor = startBrowserbase();
				const owner = `bb-owner-${index}`;
				const tool = browserbaseSession(owner);
				const prelude = createBrowserPrelude(tool);
				for (const name of ["one", "two"]) {
					await prelude.invoke(
						{ action: "open", name: `${owner}-${name}`, url: "about:blank", timeout: 20 },
						{ session: tool, toolCallId: owner },
					);
				}
				expect(vendor.releases).toEqual([]);
				expect(await reap(owner)).toBe(2);
				expect(vendor.releases).toEqual(["bb"]);
			}
		},
		30_000,
	);

	// Connection 1 is omp's attach, 2 the tab worker's.
	itWithChromium.each<[string, (abort: () => void) => BrowserbaseHooks]>([
		["its attach is refused", () => ({ connecting: () => false })],
		["its tab cannot start", () => ({ connecting: connection => connection === 1 })],
		["the open is cancelled during the create", abort => ({ creating: abort })],
		[
			"the open is cancelled during the attach",
			abort => ({
				connecting: () => {
					abort();
					return true;
				},
			}),
		],
		[
			"the open is cancelled while its tab starts",
			abort => ({
				connecting: connection => {
					if (connection > 1) abort();
					return true;
				},
			}),
		],
	])(
		"Browserbase: releases the session when %s",
		async (_name, hooks) => {
			const cancel = new AbortController();
			using vendor = startBrowserbase(hooks(() => cancel.abort()));
			const tool = browserbaseSession("bb-failed-open");
			const failure = await createBrowserPrelude(tool)
				.invoke(
					{ action: "open", name: "bb-failed-open", url: "about:blank", timeout: 20 },
					{ session: tool, toolCallId: "bb-failed-open", signal: cancel.signal },
				)
				.catch((error: unknown) => error);
			expect(failure).toBeInstanceOf(Error);
			await vendor.released;
			expect(vendor.created()).toBe(1);
			expect(vendor.releases).toEqual(["bb"]);
		},
		30_000,
	);
});
