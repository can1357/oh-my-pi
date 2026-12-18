import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type WebKitKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { type LightpandaKind, resolveLightpandaKind } from "@oh-my-pi/pi-coding-agent/tools/browser/lightpanda";
import { selectBrowserKind } from "@oh-my-pi/pi-coding-agent/tools/browser/select-kind";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lightpanda-kind-")));
const binDir = path.join(root, "bin");
const lightpanda = path.join(binDir, "lightpanda");
await fs.mkdir(binDir);
await Bun.write(lightpanda, "#!/bin/sh\n");
await fs.chmod(lightpanda, 0o755);

const emptyBin = path.join(root, "empty-bin");
await fs.mkdir(emptyBin);

const webkitDir = path.join(root, "webkit");
const webkitHost = path.join(webkitDir, "ABHost");
const webkitViewer = path.join(webkitDir, "ABView");
await fs.mkdir(webkitDir);
for (const file of [webkitHost, webkitViewer]) {
	await Bun.write(file, "#!/bin/sh\n");
	await fs.chmod(file, 0o755);
}

afterAll(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

function session(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "browser.relay": false, ...settings }),
	};
}

const OPEN = { action: "open" } as const;
const PANE = { TERN_PANE_SOCKET: "/tmp/tern.sock", TERN_PANE: "42" };
const CMUX = { CMUX_SOCKET_PATH: "/tmp/cmux.sock" };

describe("resolveLightpandaKind", () => {
	test("resolves an executable from PATH and reports absence", () => {
		expect(resolveLightpandaKind({ PATH: binDir }, false)).toEqual({ kind: "lightpanda", path: lightpanda });
		expect(resolveLightpandaKind({ PATH: emptyBin }, false)).toBeNull();
		expect(resolveLightpandaKind({}, true)).toBeNull();
	});

	test("automatic selection honors the kill switch while explicit selection ignores it", () => {
		const env = { PATH: binDir, PI_BROWSER_LIGHTPANDA: "0" };
		expect(resolveLightpandaKind(env, false)).toBeNull();
		expect(resolveLightpandaKind(env, true)).toEqual({ kind: "lightpanda", path: lightpanda });
	});
});

describe("selectBrowserKind for Lightpanda", () => {
	test("explicit app: lightpanda wins over settings and the automatic kill switch", () => {
		const env = { PATH: binDir, PI_BROWSER_LIGHTPANDA: "0", ...PANE, ...CMUX };
		const settings = { "browser.relay": true, "browser.cdpUrl": "http://127.0.0.1:9333" };
		expect(selectBrowserKind({ ...OPEN, app: "lightpanda" }, session(settings), env)).toEqual({
			kind: "lightpanda",
			path: lightpanda,
		});
	});

	test("explicit app: lightpanda reports the missing executable", () => {
		expect(() => selectBrowserKind({ ...OPEN, app: "lightpanda" }, session(), { PATH: emptyBin })).toThrow(
			'app: "lightpanda" requires the Lightpanda executable (lightpanda) in PATH.',
		);
	});

	test("automatic selection prefers Lightpanda over WebKit for a headless browser", () => {
		const env = { PATH: binDir, PI_BROWSER_WEBKIT_PATH: webkitDir };
		const expected: LightpandaKind = { kind: "lightpanda", path: lightpanda };
		expect(selectBrowserKind(OPEN, session(), env)).toEqual(expected);
		expect(selectBrowserKind({ ...OPEN, app: "own" }, session(), env)).toEqual(expected);
		expect(selectBrowserKind({ ...OPEN, app: "auto" }, session(), env)).toEqual(expected);
	});

	test("automatic selection falls back to WebKit when disabled or absent", () => {
		const base = { PI_BROWSER_WEBKIT_PATH: webkitDir };
		const expected: WebKitKind = { kind: "webkit", path: webkitHost, viewer: webkitViewer };
		expect(selectBrowserKind(OPEN, session(), { ...base, PATH: emptyBin })).toEqual(expected);
		expect(selectBrowserKind(OPEN, session(), { ...base, PATH: binDir, PI_BROWSER_LIGHTPANDA: "0" })).toEqual(
			expected,
		);
	});

	test("visible browser selection never picks Lightpanda automatically", () => {
		const env = { PATH: binDir, PI_BROWSER_WEBKIT_PATH: webkitDir };
		expect(selectBrowserKind({ ...OPEN, headed: true }, session(), env).kind).toBe("webkit");
		expect(selectBrowserKind(OPEN, session({ "browser.headless": false }), env).kind).toBe("webkit");
	});

	test("relay-only sessions block explicit app: lightpanda", () => {
		const env = { PATH: binDir, PI_BROWSER_RELAY: "only" };
		expect(() => selectBrowserKind({ ...OPEN, app: "lightpanda" }, session(), env)).toThrow(
			'app: "lightpanda" is unavailable',
		);
	});
});
