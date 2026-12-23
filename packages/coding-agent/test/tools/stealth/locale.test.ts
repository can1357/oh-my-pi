import { describe, expect, it } from "bun:test";
import { BrowserEmulationController } from "@oh-my-pi/pi-coding-agent/tools/browser/emulation";
import {
	applyStealthPatches,
	buildStealthInjectionScriptForTest,
	closeLaunchedBrowser,
	connectPuppeteer,
	launchHeadlessBrowser,
	loadPuppeteer,
	STEALTH_SCRIPTS,
	type StealthState,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { browserFixture } from "../../helpers/Ucodingagen15";

/** The locale patch alone, and the bootstrap with no patch for the raw native control. */
const PATCH = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.locale]);
const CONTROL = buildStealthInjectionScriptForTest([]);

/**
 * The launcher claims `en-US,en`. Launching with a different accept language gives the patch
 * something to correct: natively the page, the header and a worker all say `fr-FR,fr`.
 * The launcher passes `--lang=en-US`. Where Chromium ignores that switch, including on macOS,
 * applyStealthPatches aligns Intl with the claimed locale using Emulation.setLocaleOverride.
 */
const HOST_ARGS = ["--accept-lang=fr-FR,fr"] as const;
const HOST_LANGUAGES = ["fr-FR", "fr"];
const CLAIMED_LANGUAGES = ["en-US", "en"];

interface GetterReport {
	hasGet: boolean;
	hasSet: boolean;
	enumerable: boolean;
	configurable: boolean;
	name: string | null;
	length: number | null;
	pageSource: string | null;
	pristineSource: string | null;
	ownKeys: string[] | null;
	proto: boolean | null;
	instanceOf: boolean | null;
}

interface IntlReport {
	dateTimeLocale: string;
	numberLocale: string;
	number: string;
	dateTime: string;
	dateToString: string;
}

interface WorkerReport {
	language: string;
	languages: string;
}

interface LocaleReport {
	language: string;
	languages: string[];
	languagesFrozen: boolean;
	languagesIdentity: boolean;
	languagesMutation: number | "throw";
	languageGetter: GetterReport | null;
	languagesGetter: GetterReport | null;
	nativeLanguageGetter: GetterReport | null;
	nativeLanguagesGetter: GetterReport | null;
	languageOnPlainReceiver: string | null;
	languagesOnPlainReceiver: string | null;
	header: string | null;
	headerLanguages: string[];
	intl: IntlReport;
	worker: WorkerReport;
	prototype: boolean;
	instanceOf: boolean;
	ownLanguage: boolean;
	ownLanguages: boolean;
	ownPropertyNames: string[];
}

/**
 * Reads the navigator locale, accessors, `Intl`, the header the server saw and a dedicated
 * worker in the page's main world. The pristine-realm `toString` and `Navigator.prototype` come
 * from a fresh same-origin iframe, which a detector would also use.
 */
const PROBE = `//!world=main
(async () => {
	const frame = document.body.appendChild(document.createElement("iframe"));
	const pristineWindow = frame.contentWindow;
	const pristineToString = pristineWindow.Function.prototype.toString;
	const describeGetter = (owner, name) => {
		const descriptor = Object.getOwnPropertyDescriptor(owner, name);
		if (!descriptor) return null;
		return {
			hasGet: typeof descriptor.get === "function",
			hasSet: typeof descriptor.set === "function",
			enumerable: descriptor.enumerable,
			configurable: descriptor.configurable,
			name: typeof descriptor.get === "function" ? descriptor.get.name : null,
			length: typeof descriptor.get === "function" ? descriptor.get.length : null,
			pageSource: typeof descriptor.get === "function" ? descriptor.get.toString() : null,
			pristineSource: typeof descriptor.get === "function" ? pristineToString.call(descriptor.get) : null,
			ownKeys: typeof descriptor.get === "function" ? Object.getOwnPropertyNames(descriptor.get) : null,
			proto: typeof descriptor.get === "function" ? Object.getPrototypeOf(descriptor.get) === Function.prototype : null,
			instanceOf: typeof descriptor.get === "function" ? descriptor.get instanceof Function : null,
		};
	};
	const invocation = (getter, receiver) => {
		try {
			const value = getter.call(receiver);
			return Array.isArray(value) ? value.join(",") : value;
		} catch (error) {
			return error.constructor.name;
		}
	};
	const languages = navigator.languages;
	// Native navigator.languages is a frozen, cached array; a replacement that hands out a fresh
	// mutable array changes both the spread and the identity.
	let mutation;
	try {
		const copy = navigator.languages;
		copy.push("zz");
		mutation = copy.length;
	} catch {
		mutation = "throw";
	}
	const worker = await new Promise((resolve, reject) => {
		const instance = new Worker("/worker.js");
		instance.onmessage = (event) => resolve(event.data);
		instance.onerror = () => reject(new Error("worker failed"));
	});
	const header = await (await fetch("/echo")).json();
	const languageGetter = describeGetter(Navigator.prototype, "language");
	const languagesGetter = describeGetter(Navigator.prototype, "languages");
	const nativeLanguageGetter = describeGetter(pristineWindow.Navigator.prototype, "language");
	const nativeLanguagesGetter = describeGetter(pristineWindow.Navigator.prototype, "languages");
	frame.remove();
	return {
		language: navigator.language,
		languages: [...languages],
		languagesFrozen: Object.isFrozen(languages),
		languagesIdentity: navigator.languages === navigator.languages,
		languagesMutation: mutation,
		languageGetter,
		languagesGetter,
		nativeLanguageGetter,
		nativeLanguagesGetter,
		languageOnPlainReceiver: languageGetter ? invocation(Object.getOwnPropertyDescriptor(Navigator.prototype, "language").get, {}) : null,
		languagesOnPlainReceiver: languagesGetter ? invocation(Object.getOwnPropertyDescriptor(Navigator.prototype, "languages").get, {}) : null,
		header: header.acceptLanguage,
		headerLanguages: (header.acceptLanguage || "").split(",").map((part) => part.split(";")[0].trim()),
		intl: {
			dateTimeLocale: Intl.DateTimeFormat().resolvedOptions().locale,
			numberLocale: new Intl.NumberFormat().resolvedOptions().locale,
			number: new Intl.NumberFormat().format(1234.5),
			dateTime: new Intl.DateTimeFormat().format(new Date(0)),
			dateToString: new Date(0).toString(),
		},
		worker,
		prototype: Object.getPrototypeOf(navigator) === Navigator.prototype,
		instanceOf: navigator instanceof Navigator,
		ownLanguage: Object.getOwnPropertyDescriptor(navigator, "language") !== undefined,
		ownLanguages: Object.getOwnPropertyDescriptor(navigator, "languages") !== undefined,
		ownPropertyNames: Object.getOwnPropertyNames(navigator),
	};
})()`;

/** What the patch leaves behind in the page realm for one of the two accessors. */
const NATIVE_SHAPE = {
	hasGet: true,
	hasSet: false,
	enumerable: true,
	configurable: true,
	name: "get language",
	length: 0,
	ownKeys: ["length", "name"],
	proto: true,
	instanceOf: true,
};

const fixture = browserFixture({
	args: [...HOST_ARGS],
	hostname: "localhost",
	otherHtml:
		"<!doctype html><title>cross-site frame</title><script>document.documentElement.dataset.initialIntlLocale = Intl.DateTimeFormat().resolvedOptions().locale;</script>",
	route(request) {
		const url = new URL(request.url);
		switch (url.pathname) {
			case "/echo":
				return Response.json({ acceptLanguage: request.headers.get("accept-language") });
			case "/worker.js":
				return new Response(
					"postMessage({ language: navigator.language, languages: navigator.languages.join(',') });",
					{ headers: { "content-type": "text/javascript" } },
				);
			default:
				return new Response("<!doctype html><title>locale</title>", {
					headers: { "content-type": "text/html" },
				});
		}
	},
});

const probe = (scripts: string) => fixture.probe<LocaleReport>(PROBE, [scripts]);

describe.skipIf(!fixture.available)("stealth locale patch", () => {
	it("changes page locale without shadowing the navigator or altering other realms", async () => {
		const native = await probe(CONTROL);
		const patched = await probe(PATCH);
		expect(native).toMatchObject({ language: "fr-FR", languages: HOST_LANGUAGES });
		expect(patched).toMatchObject({
			language: "en-US",
			languages: CLAIMED_LANGUAGES,
			prototype: true,
			instanceOf: true,
			ownLanguage: false,
			ownLanguages: false,
			intl: native.intl,
			headerLanguages: HOST_LANGUAGES,
			worker: native.worker,
		});
		expect(native.worker).toEqual({ language: "fr-FR", languages: "fr-FR,fr" });
		expect(patched.header).toStartWith("fr-FR,fr");
		expect(patched.ownPropertyNames.filter(name => /lang/i.test(name))).toEqual([]);
	}, 30_000);

	it("keeps accessor metadata, while documenting foreign receiver and array behavior", async () => {
		const native = await probe(CONTROL);
		const patched = await probe(PATCH);
		for (const [property, name] of [
			["languageGetter", "get language"],
			["languagesGetter", "get languages"],
		] as const) {
			const source = `function ${name}() { [native code] }`;
			expect(patched[property]).toEqual(native[property]);
			expect(patched[property]).toMatchObject({ ...NATIVE_SHAPE, name, pageSource: source, pristineSource: source });
		}
		expect(native).toMatchObject({
			languageOnPlainReceiver: "TypeError",
			languagesOnPlainReceiver: "TypeError",
			languagesFrozen: true,
			languagesIdentity: true,
			languagesMutation: "throw",
		});
		expect(patched).toMatchObject({
			languageOnPlainReceiver: "en-US",
			languagesOnPlainReceiver: "en-US,en",
			languagesFrozen: false,
			languagesIdentity: false,
			languagesMutation: 3,
		});
	}, 30_000);

	it("is redundant under the launcher override, which keeps the header and navigator in step", async () => {
		const browser = await launchHeadlessBrowser({ headless: true, args: [...HOST_ARGS] });
		try {
			expect((await browser.browser.pages()).map(page => page.url())).toEqual(["about:blank"]);
			const state: StealthState = { browserSession: null, override: null };
			const page = await browser.browser.newPage();
			await applyStealthPatches(browser.browser, page, state);
			await page.goto(fixture.url);
			const first = (await page.evaluate(PROBE)) as LocaleReport;
			await page.reload();
			const reloaded = (await page.evaluate(PROBE)) as LocaleReport;
			const other = await browser.browser.newPage();
			await applyStealthPatches(browser.browser, other, state);
			await other.goto(fixture.url);
			const secondTab = (await other.evaluate(PROBE)) as LocaleReport;

			// `Network.setUserAgentOverride` already moved `navigator.language` before the selection
			// probe ran, so modern Chromium never selects the locale patch for this browser.
			expect(state.stealthScripts ?? []).not.toContain(STEALTH_SCRIPTS.locale);

			for (const report of [first, reloaded, secondTab]) {
				expect(report.language).toBe("en-US");
				expect(report.languages).toEqual(CLAIMED_LANGUAGES);
				// Whatever the host's accept language was, the header the server saw carries the
				// same list the page reports, and a reload or a second tab does not desync them.
				expect(report.headerLanguages).toEqual(report.languages);
				expect(report.intl.dateTimeLocale).toBe("en-US");
			}
			await other.emulateLocale("de-DE");
			expect(await other.evaluate(() => Intl.DateTimeFormat().resolvedOptions().locale)).toBe("de-DE");
		} finally {
			await closeLaunchedBrowser(browser);
		}
	}, 60_000);

	it("corrects a mismatched Intl locale across reload, cross-site frames, and separate browser connections", async () => {
		const browser = await launchHeadlessBrowser({ headless: true, args: ["--lang=fr-FR", "--site-per-process"] });
		const secondBrowser = await connectPuppeteer(await loadPuppeteer(), { browserWSEndpoint: browser.wsEndpoint });
		try {
			const page = await browser.browser.newPage();
			await page.goto(fixture.url);
			const readLocale = () => Intl.DateTimeFormat().resolvedOptions().locale;
			const readFrameLocales =
				"(() => ({ initial: document.documentElement.dataset.initialIntlLocale, current: Intl.DateTimeFormat().resolvedOptions().locale }))()";
			// Chromium canonicalizes fr-FR to its packaged "fr" bundle on some platforms; fall back to
			// emulateLocale only if a minimal build lacks the fr pack and starts in en-US.
			if ((await page.evaluate(readLocale)) === "en-US") await page.emulateLocale("fr-FR");
			expect(await page.evaluate(readLocale)).not.toBe("en-US");

			const state: StealthState = { browserSession: null, override: null };
			await applyStealthPatches(browser.browser, page, state);
			await applyStealthPatches(browser.browser, page, state);
			expect(await page.evaluate(readLocale)).toBe("en-US");
			await page.reload();
			expect(await page.evaluate(readLocale)).toBe("en-US");

			const attachCrossSiteFrame = async (url: string) => {
				const pendingFrame = page.waitForFrame(frame => frame.url() === url);
				await page.evaluate(`(() => {
					const iframe = document.createElement("iframe");
					iframe.src = ${JSON.stringify(url)};
					document.body.append(iframe);
				})()`);
				const frame = await pendingFrame;
				expect(frame.client).not.toBe(page.mainFrame().client);
				await frame.waitForFunction("Boolean(document.documentElement.dataset.initialIntlLocale)");
				return frame;
			};
			const frame = await attachCrossSiteFrame(fixture.otherUrl);
			expect(await frame.evaluate(readFrameLocales)).toEqual({ initial: "en-US", current: "en-US" });

			// Mirror production multi-tab workers: a second Puppeteer connection shares Chromium
			// and must own its own locale session so emulateLocale() does not hit a renderer lock.
			const secondTab = await secondBrowser.newPage();
			await secondTab.goto(fixture.url);
			if ((await secondTab.evaluate(readLocale)) === "en-US") await secondTab.emulateLocale("fr-FR");
			expect(await secondTab.evaluate(readLocale)).not.toBe("en-US");
			await applyStealthPatches(secondBrowser, secondTab, { browserSession: null, override: null });
			expect(await secondTab.evaluate(readLocale)).toBe("en-US");

			const baseUserAgent = await page.evaluate(() => navigator.userAgent);
			const emulation = new BrowserEmulationController(page, {}, {}, baseUserAgent, state.locale ?? undefined);
			try {
				await emulation.emulate({ locale: "de-DE" });
				expect(await page.evaluate(readLocale)).toBe("de-DE");
				expect(await frame.evaluate(readLocale)).toBe("de-DE");
				const frameAfterEmulate = await attachCrossSiteFrame(`${fixture.otherUrl}?after-emulate`);
				expect(await frameAfterEmulate.evaluate(readFrameLocales)).toEqual({ initial: "de-DE", current: "de-DE" });

				await secondTab.emulateLocale("de-DE");
				expect(await secondTab.evaluate(readLocale)).toBe("de-DE");
				await secondTab.emulateLocale("en-US");
				expect(await secondTab.evaluate(readLocale)).toBe("en-US");

				await emulation.emulate({ locale: null });
				expect(await page.evaluate(readLocale)).toBe("en-US");
				expect(await frame.evaluate(readLocale)).toBe("en-US");
				expect(await frameAfterEmulate.evaluate(readLocale)).toBe("en-US");
				const frameAfterReset = await attachCrossSiteFrame(`${fixture.otherUrl}?after-reset`);
				expect(await frameAfterReset.evaluate(readFrameLocales)).toEqual({ initial: "en-US", current: "en-US" });
			} finally {
				emulation.dispose();
			}
			await page.close();
			expect(await secondTab.evaluate(readLocale)).toBe("en-US");
		} finally {
			await secondBrowser.disconnect();
			await closeLaunchedBrowser(browser);
		}
	}, 60_000);
});
