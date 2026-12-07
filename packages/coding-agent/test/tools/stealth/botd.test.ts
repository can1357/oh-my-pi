import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	buildStealthInjectionScriptForTest,
	closeLaunchedBrowser,
	type LaunchHeadlessResult,
	launchHeadlessBrowser,
	STEALTH_SCRIPTS,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Page } from "puppeteer-core";
import { chromiumAvailable } from "../chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const BOTD = [STEALTH_SCRIPTS.botd] as const;
const NONE = [] as const;
/** A page with no `chrome` at all, so the patch has to fabricate the object it stands on. */
const STRIP_CHROME = `Object.defineProperty(window, "chrome", {
	value: {},
	writable: true,
	enumerable: true,
	configurable: false,
});`;
const PAGE = "<!doctype html><title>botd</title>";
const SECURE = "https://stealth.test";
const INSECURE = "http://insecure.test";
/** A synthetic port id: 32 chars of a-p, the shape chrome extensions use. */
const EXTENSION_ID = "a".repeat(32);

interface FrameReport {
	plain: string;
	getDetails: string;
	isInstalled: string;
	getIsInstalled: string;
	runningState: string;
	csi: string;
	loadTimes: string;
	sendMessage: string;
	connect: string;
	permission: string;
	permissionShape: string;
	permissionState: string;
	webdriver: string;
	webdriverValue: boolean;
	webdriverPresent: boolean;
}

type Shape = { get: string; hasSet: boolean; enumerable: boolean; configurable: boolean; hasWritable: boolean };

let launched: LaunchHeadlessResult;
let secure: Page;
let secureControl: Page;
let insecure: Page;
let insecureControl: Page;
let forced: Page;
let forcedControl: Page;
let secureOwnKeys: { window: string[]; navigator: string[]; permissions: string[] };
let insecureOwnKeys: { window: string[]; navigator: string[]; permissions: string[] };

function serve(page: Page, origin: string): void {
	page.on("request", request => {
		const url = new URL(request.url());
		if (url.origin !== origin) {
			void request.abort();
			return;
		}
		void request.respond({ status: 200, contentType: "text/html", body: PAGE });
	});
}

async function open(origin: string, scripts: readonly string[], preludes: readonly string[] = []): Promise<Page> {
	const page = await launched.browser.newPage();
	await page.setRequestInterception(true);
	serve(page, origin);
	for (const prelude of preludes) await page.evaluateOnNewDocument(prelude);
	await page.evaluateOnNewDocument(buildStealthInjectionScriptForTest(scripts));
	await page.goto(`${origin}/page`);
	return page;
}

/** Runs an async body in the page's main world, where the bootstrap and the page scripts live. */
async function mainWorld(page: Page, body: string): Promise<unknown> {
	return await page.evaluate(`//!world=main
(async () => {
${body}
})()`);
}

/**
 * What a realm reports about the names it replaced. The frame bootstraps the same patches into its
 * own realm, so its registry answers for the functions it owns: a patched native prints as native
 * there, while an unpatched function still leaks its source (the `plain` control).
 */
const FRAME_PROBE = `(() => {
	const toString = Function.prototype.toString;
	const descriptor = Reflect.getOwnPropertyDescriptor;
	const shape = (target, key) => {
		const found = descriptor(target, key);
		return {
			get: typeof found.get,
			hasSet: found.set !== undefined,
			enumerable: found.enumerable,
			configurable: found.configurable,
			hasWritable: "writable" in found,
		};
	};
	const runtime = window.chrome && window.chrome.runtime;
	return {
		plain: toString.call(function plain() {}),
		getDetails: toString.call(window.chrome.app.getDetails),
		isInstalled: (() => {
			const found = descriptor(window.chrome.app, "isInstalled");
			return found.get ? toString.call(found.get) : "";
		})(),
		getIsInstalled: toString.call(window.chrome.app.getIsInstalled),
		runningState: toString.call(window.chrome.app.runningState),
		csi: toString.call(window.chrome.csi),
		loadTimes: toString.call(window.chrome.loadTimes),
		sendMessage: runtime ? toString.call(runtime.sendMessage) : "",
		connect: runtime ? toString.call(runtime.connect) : "",
		permission: (() => {
			const found = descriptor(Notification, "permission");
			return found.get ? toString.call(found.get) : "";
		})(),
		permissionShape: JSON.stringify(shape(Notification, "permission")),
		permissionState: Notification.permission,
		webdriver: toString.call(descriptor(Navigator.prototype, "webdriver").get),
		webdriverValue: navigator.webdriver,
		webdriverPresent: "webdriver" in navigator,
	};
})()`;

/** Compares patched functions against their pristine-realm rendering. */
async function frameSources(page: Page, path: string): Promise<FrameReport> {
	const result = await mainWorld(
		page,
		`	const frame = document.body.appendChild(document.createElement("iframe"));
	frame.src = ${JSON.stringify(path)};
	await new Promise(resolve => {
		frame.onload = resolve;
	});
	const report = frame.contentWindow.eval(${JSON.stringify(FRAME_PROBE)});
	frame.remove();
	return report;`,
	);
	return result as FrameReport;
}

function shapeOf(page: Page, target: string, key: string): Promise<Shape> {
	return mainWorld(
		page,
		`	const found = Object.getOwnPropertyDescriptor(${target}, ${JSON.stringify(key)});
	return {
		get: typeof found.get,
		hasSet: found.set !== undefined,
		enumerable: found.enumerable,
		configurable: found.configurable,
		hasWritable: "writable" in found,
	};`,
	) as Promise<Shape>;
}

async function ownKeys(page: Page): Promise<{ window: string[]; navigator: string[]; permissions: string[] }> {
	return (await mainWorld(
		page,
		`	const sorted = value => Object.getOwnPropertyNames(value).sort();
	return { window: sorted(window), navigator: sorted(navigator), permissions: sorted(navigator.permissions) };`,
	)) as { window: string[]; navigator: string[]; permissions: string[] };
}

const NATIVE = (name: string) => `function ${name}() { [native code] }`;

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	launched = await launchHeadlessBrowser({ headless: true });
	secure = await open(SECURE, BOTD);
	secureControl = await open(SECURE, NONE);
	insecure = await open(INSECURE, BOTD);
	insecureControl = await open(INSECURE, NONE);
	forced = await open(SECURE, BOTD, [STRIP_CHROME]);
	forcedControl = await open(SECURE, NONE, [STRIP_CHROME]);
	secureOwnKeys = await ownKeys(secure);
	insecureOwnKeys = await ownKeys(insecure);
}, 120_000);

afterAll(async () => {
	if (launched) await closeLaunchedBrowser(launched);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("botd patch", () => {
	it("leaves navigator.webdriver false, present, and shaped like the native accessor", async () => {
		// The launch drops `--enable-automation`, so webdriver already reads false and the patch's
		// normalisation block never fires. A browser that starts out true would be left with no
		// `webdriver` at all: the patch deletes the prototype getter instead of redefining it.
		const report = (await mainWorld(
			secure,
			`	return {
		value: navigator.webdriver,
		present: "webdriver" in navigator,
		own: Object.hasOwn(navigator, "webdriver"),
	};`,
		)) as { value: unknown; present: boolean; own: boolean };
		expect(report).toEqual({ value: false, present: true, own: false });
		const sources = await frameSources(secure, "/frame");
		expect(sources.webdriverValue).toBe(false);
		expect(sources.webdriverPresent).toBe(true);
		expect(sources.webdriver).toBe(NATIVE("get webdriver"));
		expect(await shapeOf(secure, "Navigator.prototype", "webdriver")).toEqual({
			get: "function",
			hasSet: false,
			enumerable: true,
			configurable: true,
			hasWritable: false,
		});
	});

	it("adds a chrome.runtime surface that validates its arguments like Chrome", async () => {
		const report = (await mainWorld(
			secure,
			`	const runtime = window.chrome.runtime;
	const attempt = call => {
		try {
			return { value: String(call()) };
		} catch (error) {
			return { error: String(error), name: error.constructor.name };
		}
	};
	const port = runtime.connect(${JSON.stringify(EXTENSION_ID)});
	return {
		portKeys: Object.getOwnPropertyNames(port).sort(),
		brokenPost: (() => {
			try {
				port.postMessage();
			} catch (error) {
				return String(error);
			}
		})(),
		keys: Object.getOwnPropertyNames(runtime).sort(),
		id: runtime.id,
		platformOs: runtime.PlatformOs,
		platformArch: runtime.PlatformArch,
		installReason: runtime.OnInstalledReason,
		restartReason: runtime.OnRestartRequiredReason,
		update: runtime.RequestUpdateCheckStatus,
		sendNoArgs: attempt(() => runtime.sendMessage()),
		sendOneArg: attempt(() => runtime.sendMessage(${JSON.stringify(EXTENSION_ID)})),
		sendOk: attempt(() => runtime.sendMessage(${JSON.stringify(EXTENSION_ID)}, { hello: 1 })),
		sendBadId: attempt(() => runtime.sendMessage("zz", {})),
		sendTooMany: attempt(() => runtime.sendMessage(${JSON.stringify(EXTENSION_ID)}, 1, {}, () => {}, 5)),
		connectNone: attempt(() => runtime.connect()),
		connectInfoOnly: attempt(() => runtime.connect({ name: "n" })),
		connectBadId: attempt(() => runtime.connect("zz")),
	};`,
		)) as Record<string, unknown>;
		expect(report.keys).toEqual([
			"OnInstalledReason",
			"OnRestartRequiredReason",
			"PlatformArch",
			"PlatformNaclArch",
			"PlatformOs",
			"RequestUpdateCheckStatus",
			"connect",
			"id",
			"sendMessage",
		]);
		expect(report.id).toBeUndefined();
		expect(report.platformOs).toEqual({
			ANDROID: "android",
			CROS: "cros",
			LINUX: "linux",
			MAC: "mac",
			OPENBSD: "openbsd",
			WIN: "win",
		});
		expect(report.installReason).toEqual({
			CHROME_UPDATE: "chrome_update",
			INSTALL: "install",
			SHARED_MODULE_UPDATE: "shared_module_update",
			UPDATE: "update",
		});
		expect(report.restartReason).toEqual({
			APP_UPDATE: "app_update",
			OS_UPDATE: "os_update",
			PERIODIC: "periodic",
		});
		expect(report.update).toEqual({
			NO_UPDATE: "no_update",
			THROTTLED: "throttled",
			UPDATE_AVAILABLE: "update_available",
		});
		const preamble = "Error in invocation of runtime.sendMessage(optional string extensionId";
		expect(report.sendNoArgs).toEqual({
			error: `TypeError: ${preamble}, any message, optional object options, optional function responseCallback): No matching signature.`,
			name: "TypeError",
		});
		expect(report.sendOneArg).toMatchObject({ name: "TypeError" });
		expect(report.sendOk).toEqual({ value: "undefined" });
		expect(report.sendBadId).toEqual({
			error: `TypeError: ${preamble}, any message, optional object options, optional function responseCallback): Invalid extension id: 'zz'`,
			name: "TypeError",
		});
		for (const field of ["sendTooMany", "connectNone", "connectInfoOnly", "connectBadId"]) {
			expect(report[field]).toMatchObject({ name: "TypeError" });
		}
		expect(report.portKeys).toEqual(["disconnect", "name", "onDisconnect", "onMessage", "postMessage", "sender"]);
		expect(report.brokenPost).toBe("TypeError: Insufficient number of arguments.");
	});

	it("prints every fabricated function as native code in another realm", async () => {
		// The forced page has no native chrome, so every surface here was written by the patch.
		const sources = await frameSources(forced, "/frame");
		expect(sources.plain).toBe("function plain() {}");
		for (const name of [
			"getDetails",
			"getIsInstalled",
			"runningState",
			"csi",
			"loadTimes",
			"sendMessage",
			"connect",
		] as const) {
			expect(sources[name]).toBe(NATIVE(name));
		}
		// `isInstalled` is a plain data property, as in Chrome itself, so the probe finds no accessor
		// to stringify and nothing leaks; the descriptor shape is asserted separately below.
		expect(sources.isInstalled).toBe("");
		// The same surfaces on the untouched managed page read native there too.
		const native = await frameSources(secure, "/frame");
		expect(native.permission).toBe(NATIVE("get permission"));
	});

	it.each(["secure", "insecure"] as const)(
		"preserves own keys and keeps permission surfaces in step on a %s origin",
		async origin => {
			const trusted = origin === "secure";
			const page = trusted ? secure : insecure;
			const control = trusted ? secureControl : insecureControl;
			const before = trusted ? secureOwnKeys : insecureOwnKeys;
			expect(before).toEqual(await ownKeys(control));
			expect(before.permissions).toEqual([]);
			const report = await mainWorld(
				page,
				`
			const status = await navigator.permissions.query({ name: "notifications" });
			return {
				permission: Notification.permission, state: status.state,
				statusPrototype: Object.getPrototypeOf(status) === PermissionStatus.prototype,
				onchange: "onchange" in status, runtime: typeof window.chrome.runtime,
				geo: (await navigator.permissions.query({ name: "geolocation" })).state,
			};`,
			);
			expect(report).toMatchObject({
				permission: trusted ? "default" : "denied",
				state: trusted ? "prompt" : "denied",
				statusPrototype: true,
				onchange: true,
				runtime: trusted ? "object" : "undefined",
				...(trusted ? {} : { geo: "denied" }),
			});
			if (trusted) {
				const frame = await frameSources(page, "/frame");
				expect(frame.permissionShape).toBe(JSON.stringify(await shapeOf(page, "Notification", "permission")));
				expect(frame.permissionState).toBe("default");
			}
		},
	);

	it("fabricates absent chrome APIs with Chrome's own shape", async () => {
		const report = (await mainWorld(
			forced,
			`	const app = window.chrome.app;
	return {
		chromeKeys: Object.getOwnPropertyNames(window.chrome).sort(),
		chromeConfigurable: Object.getOwnPropertyDescriptor(window, "chrome").configurable,
		appKeys: Object.getOwnPropertyNames(app).sort(),
		details: app.getDetails(),
		installed: app.isInstalled,
		running: app.runningState(),
		loadKeys: Object.keys(window.chrome.loadTimes()).length,
		csiKeys: Object.keys(window.chrome.csi()).sort(),
		runtimeKeys: Object.getOwnPropertyNames(window.chrome.runtime).sort(),
	};`,
		)) as Record<string, unknown>;
		expect(report.chromeKeys).toEqual(["app", "csi", "loadTimes", "runtime"]);
		expect(report.chromeConfigurable).toBe(false);
		expect(report.appKeys).toEqual([
			"InstallState",
			"RunningState",
			"getDetails",
			"getIsInstalled",
			"isInstalled",
			"runningState",
		]);
		expect(report).toMatchObject({
			details: null,
			installed: false,
			running: "cannot_run",
			loadKeys: 13,
			csiKeys: ["onloadT", "pageT", "startE", "tran"],
			runtimeKeys: [
				"OnInstalledReason",
				"OnRestartRequiredReason",
				"PlatformArch",
				"PlatformNaclArch",
				"PlatformOs",
				"RequestUpdateCheckStatus",
				"connect",
				"id",
				"sendMessage",
			],
		});
	});

	it("does not fabricate chrome on a control page with no patch", async () => {
		expect(await mainWorld(secureControl, 'return "runtime" in window.chrome')).toBe(false);
		expect(await ownKeys(forcedControl).then(keys => keys.permissions)).toEqual([]);
		expect(await mainWorld(forcedControl, "return Object.getOwnPropertyNames(window.chrome)")).toEqual([]);
	});
});
