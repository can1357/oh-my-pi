import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import * as attach from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { resolveCmuxKind } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/rpc";
import * as launch from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import * as registry from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import * as probe from "@oh-my-pi/pi-coding-agent/tools/browser/relay/probe";
import { getTabsMapForTest } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { ToolAbortError, ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { Browser } from "puppeteer-core";
import { TimeoutError } from "puppeteer-core";
import { rejectionOf } from "../helpers/rejection";
import { mockCmux, releaseBrowserTestTabs } from "../helpers/Ucodingagen3";

function makeSession(): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.cmux": true,
			// Relay lease tests substitute cmux at acquisition; never discover a real user's browser.
			"browser.relayUrl": "http://127.0.0.1:1",
			// Tern resolves before cmux; keep an ambient Tern pane from capturing the open.
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
		getSessionId: () => "session-open-lease",
	};
}

function createBrowserHost() {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	return (parameters: unknown, signal?: AbortSignal) =>
		prelude.invoke(parameters, {
			session,
			toolCallId: "browser-open-lease-test",
			signal,
		});
}

let prevSocketPath: string | undefined;
let prevTerminalOwner: string | undefined;

beforeEach(() => {
	prevSocketPath = process.env.CMUX_SOCKET_PATH;
	// Unique per test so the module-global browsers map (keyed by socket path)
	// never carries a handle across tests.
	process.env.CMUX_SOCKET_PATH = `/tmp/omp-open-lease-${process.pid}-${Math.random().toString(36).slice(2)}.sock`;
	// Run from an interactive omp's bash tool, the tests inherit its claim on the terminal, which skips cmux.
	prevTerminalOwner = process.env.PI_TERMINAL_OWNER_PID;
	delete process.env.PI_TERMINAL_OWNER_PID;
});

afterEach(async () => {
	vi.useRealTimers();
	await releaseBrowserTestTabs().catch(() => undefined);
	vi.restoreAllMocks();
	if (prevSocketPath === undefined) delete process.env.CMUX_SOCKET_PATH;
	else process.env.CMUX_SOCKET_PATH = prevSocketPath;
	if (prevTerminalOwner !== undefined) process.env.PI_TERMINAL_OWNER_PID = prevTerminalOwner;
});

interface Gate {
	entered: PromiseWithResolvers<void>;
	release: PromiseWithResolvers<void>;
}

function gate(): Gate {
	return { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
}

async function stall(step: Gate) {
	step.entered.resolve();
	await step.release.promise;
}

function mockSurfaces(gates: Gate[] = [], onClose?: () => void) {
	const opened: string[] = [];
	const closed: string[] = [];
	const { close } = mockCmux({
		close: onClose,
		async request(method, params) {
			if (method === "browser.open_split") {
				const gate = gates[opened.length];
				const surface_id = `surface-${opened.length + 1}`;
				opened.push(surface_id);
				if (gate) await stall(gate);
				return { surface_id, url: "about:blank" };
			}
			if (method === "surface.close") closed.push(String(params.surface_id));
		},
	});
	return { opened, closed, close };
}

it.each(["browser", "tab"])("bounds the entire open acquisition (#6365): %s step", async step => {
	vi.useFakeTimers();
	const waiting = gate();
	const closed = Promise.withResolvers<void>();
	const { close } = mockCmux({
		close: closed.resolve,
		connect: step === "browser" ? () => stall(waiting) : undefined,
		async request(method) {
			if (step === "tab" && method === "browser.open_split") await stall(waiting);
		},
	});
	const result = rejectionOf(createBrowserHost()({ action: "open", name: "late", timeout: 1 }));
	await waiting.entered.promise;
	vi.advanceTimersByTime(1000);
	const error = await result;
	waiting.release.resolve();
	await closed.promise;
	expect(error).toBeInstanceOf(ToolError);
	expect(error).not.toBeInstanceOf(ToolAbortError);
	const location = step === "browser" ? "launching or connecting to the browser (cmux:split)" : 'opening tab "late"';
	expect(error).toMatchObject({ message: expect.stringContaining(`timed out after 1000ms while ${location}`) });
	expect(close).toHaveBeenCalledTimes(1);
	expect(registry.getBrowsersMapForTest().size).toBe(0);
});

it("discards an unpublished surface and its fresh browser on caller cancellation (#6365)", async () => {
	const waiting = gate();
	const closed = Promise.withResolvers<void>();
	const surfaces = mockSurfaces([waiting], closed.resolve);
	const controller = new AbortController();
	const result = rejectionOf(createBrowserHost()({ action: "open", name: "fresh", timeout: 30 }, controller.signal));
	await waiting.entered.promise;
	controller.abort();
	expect(await result).toBeInstanceOf(ToolAbortError);
	expect(getTabsMapForTest().has("fresh")).toBe(false);
	waiting.release.resolve();
	await closed.promise;
	expect(surfaces.closed).toEqual(["surface-1"]);
	expect(surfaces.close).toHaveBeenCalledTimes(1);
	expect(getTabsMapForTest().has("fresh")).toBe(false);
	expect(registry.getBrowsersMapForTest().size).toBe(0);
});

describe("browser open — an abandoned browser acquisition does not hold up the next one", () => {
	it("starts a fresh connect for the next open instead of waiting out a timed-out one", async () => {
		const waiting = gate();
		let connects = 0;
		const { close: closeSpy } = mockCmux({
			async connect() {
				if (++connects === 1) await stall(waiting);
			},
		});
		const invokeBrowser = createBrowserHost();

		vi.useFakeTimers();
		const first = rejectionOf(invokeBrowser({ action: "open", name: "retry", timeout: 1 }));
		await waiting.entered.promise;
		vi.advanceTimersByTime(1000);
		expect(await first).toBeInstanceOf(ToolError);
		vi.useRealTimers();

		const second = await invokeBrowser({ action: "open", name: "retry", timeout: 2 });
		expect(second.content.some(part => part.type === "text" && /Opened tab "retry"/.test(part.text ?? ""))).toBe(
			true,
		);
		expect(connects).toBe(2);

		waiting.release.resolve();
		for (let i = 0; i < 20; i++) await Promise.resolve();
		expect(closeSpy).toHaveBeenCalledTimes(1);
		expect(registry.getBrowsersMapForTest().size).toBe(1);
		expect(getTabsMapForTest().has("retry")).toBe(true);
	});

	it("keeps the replacement acquisition shared when the abandoned one settles while it is still connecting", async () => {
		const kind = { kind: "cmux" as const, socketPath: `/tmp/omp-open-lease-${process.pid}-late.sock` };
		const abandonedConnect = gate();
		const replacementConnect = gate();
		const gated = [abandonedConnect, replacementConnect];
		let connects = 0;
		const { close: closeSpy } = mockCmux({
			async connect() {
				const waiting = gated[connects++];
				if (waiting) await stall(waiting);
			},
		});

		const owner = new AbortController();
		const abandoned = rejectionOf(registry.acquireBrowser(kind, { cwd: "/tmp", signal: owner.signal }));
		await abandonedConnect.entered.promise;
		owner.abort();
		const replacement = registry.acquireBrowser(kind, { cwd: "/tmp" });
		await replacementConnect.entered.promise;
		abandonedConnect.release.resolve();
		expect(await abandoned).toBeInstanceOf(ToolAbortError);

		// A third acquisition arriving now must join the replacement, not launch its own.
		const joined = registry.acquireBrowser(kind, { cwd: "/tmp" });
		for (let i = 0; i < 20; i++) await Promise.resolve();
		replacementConnect.release.resolve();
		const [first, second] = await Promise.all([replacement, joined]);
		const disposedBeforeRelease = closeSpy.mock.calls.length;
		for (const handle of new Set([first, second])) await registry.releaseBrowser(handle, { kill: false });
		expect(second).toBe(first);
		expect(connects).toBe(2);
		expect(disposedBeforeRelease).toBe(1);
	});

	it("replaces an unreachable parked process even when the requested mode changed", async () => {
		const kind = { kind: "spawned" as const, path: process.execPath, args: ["-e", "await Bun.sleep(30_000)"] };
		const cwd = os.tmpdir();
		const browser = {
			connected: true,
			disconnect: () => undefined,
			wsEndpoint: () => "ws://127.0.0.1/devtools/browser/test",
		} as unknown as Browser;
		spyOn(attach, "findReusableCdp")
			.mockResolvedValueOnce(null)
			.mockResolvedValue({ cdpUrl: "http://127.0.0.1:1", pid: 4242, headed: false });
		spyOn(attach, "waitForCdp").mockResolvedValue(undefined);
		spyOn(launch, "connectPuppeteer")
			.mockResolvedValueOnce(browser)
			.mockRejectedValueOnce(new Error("endpoint gone"))
			.mockResolvedValue(browser);
		const first = await registry.acquireBrowser(kind, { cwd });
		if (!("subprocess" in first) || !first.subprocess) throw new Error("Expected a spawned process");
		const ownerId = crypto.randomUUID();
		await registry.releaseBrowser(first, { kill: false, ownerId });
		try {
			const replacement = await registry.acquireBrowser({ ...kind, headed: false }, { cwd });
			await registry.releaseBrowser(replacement, { kill: false });
			expect(replacement).toMatchObject({ pid: 4242 });
			await first.subprocess.exited;
		} finally {
			await registry.killParkedSpawnedApps(ownerId);
		}
	});

	it("waits until a spawned app's abandoned acquisition has killed the app before looking for one to reuse", async () => {
		// A long-lived stand-in app that exists on every platform: this Bun binary sleeping.
		const kind = { kind: "spawned" as const, path: process.execPath, args: ["-e", "await Bun.sleep(30_000)"] };
		const cwd = os.tmpdir();
		const events: string[] = [];
		let lookups = 0;
		spyOn(attach, "findReusableCdp").mockImplementation(async () => {
			events.push("lookup");
			return lookups++ === 0 ? null : { cdpUrl: "http://127.0.0.1:1", pid: 4242 };
		});
		spyOn(attach, "findFreeCdpPort").mockResolvedValue(1);
		spyOn(attach, "waitForCdp").mockResolvedValue(undefined);
		const stalledConnect = Promise.withResolvers<Browser>();
		const firstConnect = Promise.withResolvers<void>();
		spyOn(launch, "connectPuppeteer").mockImplementation(() => {
			events.push("connect");
			firstConnect.resolve();
			return stalledConnect.promise;
		});
		const killGate = Promise.withResolvers<void>();
		spyOn(attach, "gracefulKillTreeOnce").mockImplementation(async pid => {
			events.push("kill-start");
			await killGate.promise;
			process.kill(pid, "SIGKILL");
			events.push("kill-end");
		});
		const browser = {
			connected: true,
			disconnect: () => undefined,
			wsEndpoint: () => "ws://127.0.0.1/devtools/browser/test",
		} as unknown as Browser;

		const owner = new AbortController();
		const first = rejectionOf(registry.acquireBrowser(kind, { cwd, signal: owner.signal }));
		await firstConnect.promise;
		owner.abort();
		const second = registry.acquireBrowser(kind, { cwd });
		stalledConnect.resolve(browser);
		for (let i = 0; i < 20; i++) await Promise.resolve();
		killGate.resolve();

		expect(await first).toBeInstanceOf(ToolAbortError);
		const handle = await second;
		await registry.releaseBrowser(handle, { kill: false });
		expect(events).toEqual(["lookup", "connect", "kill-start", "kill-end", "lookup", "connect"]);
	});
});

describe("browser open — failed spawned-app acquisition reaps its owned process (#9537)", () => {
	it("kills the OMP-spawned process when no page target can be published", async () => {
		const disconnectSpy = vi.fn();
		const browser = {
			key: "spawned:/tmp/chrome-headless-shell",
			kind: { kind: "spawned", path: "/tmp/chrome-headless-shell" },
			refCount: 0,
			wsEndpoint: "ws://127.0.0.1/devtools/browser/test",
			browser: {
				connected: true,
				disconnect: disconnectSpy,
				targets: () => [],
				pages: async () => [],
				waitForTarget: async () => {
					throw new TimeoutError("No page target appeared");
				},
			},
			pid: 4242,
			subprocess: { pid: 4242, exitCode: null },
			stealth: { browserSession: null, override: null },
		} as unknown as registry.BrowserHandle;
		spyOn(registry, "acquireBrowser").mockResolvedValue(browser);
		const killSpy = spyOn(attach, "gracefulKillTreeOnce").mockResolvedValue(undefined);

		const invokeBrowser = createBrowserHost();
		await expect(
			invokeBrowser({
				action: "open",
				name: "failed-open",
				app: "/tmp/chrome-headless-shell",
				timeout: 1,
			}),
		).rejects.toBeInstanceOf(ToolError);

		expect(disconnectSpy).toHaveBeenCalledTimes(1);
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(killSpy.mock.calls[0]?.[0]).toBe(4242);
		expect(registry.getBrowsersMapForTest().size).toBe(0);
		expect(getTabsMapForTest().has("failed-open")).toBe(false);
	});
});

it("aborting one concurrent open releases only its own lease (#6365)", async () => {
	const first = gate();
	const second = gate();
	const surfaces = mockSurfaces([first, second]);
	const invoke = createBrowserHost();
	const controller = new AbortController();
	const aborted = rejectionOf(invoke({ action: "open", name: "tab-a", timeout: 30 }, controller.signal));
	await first.entered.promise;
	const survivor = invoke({ action: "open", name: "tab-b", timeout: 30 });
	await second.entered.promise;
	controller.abort();
	expect(await aborted).toBeInstanceOf(ToolAbortError);
	first.release.resolve();
	second.release.resolve();
	const result = await survivor;
	expect(result.content.some(part => part.type === "text" && part.text.includes('Opened tab "tab-b"'))).toBe(true);
	expect(registry.getBrowsersMapForTest().size).toBe(1);
	expect(surfaces.close).not.toHaveBeenCalled();
	expect(Array.from(getTabsMapForTest().keys())).toEqual(["tab-b"]);
	expect(surfaces.closed).toEqual(["surface-1"]);
});

describe("browser open — a cancel during the relay extension read", () => {
	// Relay opens run on a cmux browser, so a real tab gets published without a live relay.
	function relayOpensOnCmux() {
		const surfaces = mockSurfaces();
		const cmuxKind = resolveCmuxKind();
		if (!cmuxKind) throw new Error("CMUX_SOCKET_PATH is set in beforeEach");
		const acquireBrowser = registry.acquireBrowser;
		spyOn(registry, "acquireBrowser").mockImplementation((_kind, opts) => acquireBrowser(cmuxKind, opts));
		// A later open checks its relay kind against the tab's browser before reusing it.
		const browserKey = registry.browserKey;
		spyOn(registry, "browserKey").mockImplementation(kind => browserKey(kind.kind === "relay" ? cmuxKind : kind));
		return surfaces;
	}

	const relayOpen = { action: "open", name: "relay-read", app: "relay", timeout: 30 };

	it("opens no tab", async () => {
		const surfaces = relayOpensOnCmux();
		const controller = new AbortController();
		spyOn(probe, "relayExtensionNotice").mockImplementation(async () => {
			controller.abort();
			return null;
		});

		const failure = await rejectionOf(createBrowserHost()(relayOpen, controller.signal));

		expect(failure).toBeInstanceOf(ToolAbortError);
		expect(getTabsMapForTest().has("relay-read")).toBe(false);
		expect(surfaces.opened).toEqual([]);
	});

	it("leaves the tab of a later open of the same name alone", async () => {
		const surfaces = relayOpensOnCmux();
		// The first open parks in its extension read; the second open's read returns at once.
		const firstRead = Promise.withResolvers<void>();
		const firstReading = Promise.withResolvers<void>();
		let reads = 0;
		spyOn(probe, "relayExtensionNotice").mockImplementation(async () => {
			if (++reads === 1) {
				firstReading.resolve();
				await firstRead.promise;
			}
			return null;
		});
		const invokeBrowser = createBrowserHost();

		const controller = new AbortController();
		const first = rejectionOf(invokeBrowser(relayOpen, controller.signal));
		await firstReading.promise;
		await invokeBrowser(relayOpen);
		controller.abort();
		firstRead.resolve();

		expect(await first).toBeInstanceOf(ToolAbortError);
		expect(getTabsMapForTest().get("relay-read")?.state).toBe("alive");
		expect(surfaces.closed).toEqual([]);
	});

	it("leaves no tab behind when two opens of the same name are both cancelled", async () => {
		const surfaces = relayOpensOnCmux();
		const reads = Promise.withResolvers<void>();
		const bothReading = Promise.withResolvers<void>();
		let reading = 0;
		spyOn(probe, "relayExtensionNotice").mockImplementation(async () => {
			if (++reading === 2) bothReading.resolve();
			await reads.promise;
			return null;
		});
		const invokeBrowser = createBrowserHost();

		const controller = new AbortController();
		const opens = [
			rejectionOf(invokeBrowser(relayOpen, controller.signal)),
			rejectionOf(invokeBrowser(relayOpen, controller.signal)),
		];
		await bothReading.promise;
		controller.abort();
		reads.resolve();

		for (const failure of await Promise.all(opens)) expect(failure).toBeInstanceOf(ToolAbortError);
		expect(getTabsMapForTest().has("relay-read")).toBe(false);
		expect(surfaces.closed).toEqual(surfaces.opened);
	});
});
