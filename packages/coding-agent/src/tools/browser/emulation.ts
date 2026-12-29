import { type } from "@oh-my-pi/omptype";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { Credentials, Device, Frame, NetworkConditions, Page, Permission } from "puppeteer-core";
import { pressKey } from "./interactions";
import { applyViewport } from "./launch";
import { viewportSchema } from "./viewport";

/** Result of a clipboard operation, identifying whether Chromium or the worker shim handled it. */
export interface ClipboardActionResult {
	/** Chromium page clipboard or in-worker round-trip shim. */
	source: "page" | "shim";
}

/** Clipboard text plus the source that supplied it. */
export interface ClipboardReadResult extends ClipboardActionResult {
	/** Clipboard plain text. */
	text: string;
}

/** `null` clears an override; `userAgent: null` keeps an active device UA. */
const emulateOptionsSchema = type({
	"viewport?": viewportSchema,
	"device?": "string",
	"geolocation?": type({ latitude: "number", longitude: "number", "accuracy?": "number", "+": "reject" }).or("null"),
	"offline?": "boolean",
	"colorScheme?": "'dark' | 'light' | 'no-preference'",
	"reducedMotion?": "boolean | 'reduce' | 'no-preference'",
	"media?": "'screen' | 'print' | null",
	"headers?": type("Record<string, string>").or("null"),
	"credentials?": type({ username: "string", password: "string", "+": "reject" }).or("null"),
	"userAgent?": "string | null",
	"timezone?": "string | null",
	"locale?": "string | null",
	"cpuThrottling?": "number | null",
	"network?": type("'slow3g' | 'fast3g' | null").or({
		download: "number",
		upload: "number",
		latency: "number",
		"+": "reject",
	}),
	"+": "reject",
});

/** Independently mergeable device, network, and media overrides for a browser tab. */
export type BrowserEmulateOptions = Omit<typeof emulateOptionsSchema.infer, "reducedMotion"> & {
	reducedMotion?: boolean;
};

/**
 * Check `tab.emulate()` options: unknown keys (`deviceScaleFactor`, `isMobile`, `media`) and wrong types fail, naming
 * the keys it takes. `reducedMotion` also takes the CSS values `"reduce"`/`"no-preference"`.
 */
export function validateEmulateOptions(options: unknown): BrowserEmulateOptions {
	const parsed = emulateOptionsSchema(options ?? {});
	if (parsed instanceof type.errors) {
		throw new ToolError(
			`tab.emulate() received invalid options: ${parsed.summary}. It takes viewport ({width, height, scale?, isMobile?, hasTouch?}), device, geolocation, offline, colorScheme, reducedMotion, media, headers, credentials, userAgent, timezone, locale, cpuThrottling, network.`,
		);
	}
	const { reducedMotion, ...rest } = parsed;
	const result: BrowserEmulateOptions = rest;
	if (reducedMotion !== undefined) result.reducedMotion = reducedMotion === true || reducedMotion === "reduce";
	return result;
}

/** The page's `navigator.clipboard`; the worker compiles without DOM types. */
interface PageClipboard {
	readText(): Promise<string>;
	writeText(text: string): Promise<void>;
}
type PageGlobal = { navigator: { clipboard: PageClipboard } };

const NETWORK_PRESETS = { slow3g: "Slow 3G", fast3g: "Fast 3G" } as const;
const CLIPBOARD_PERMISSIONS: Permission[] = ["clipboard-read", "clipboard-write"];

const hasOwn = <K extends keyof BrowserEmulateOptions>(
	value: BrowserEmulateOptions,
	key: K,
): value is BrowserEmulateOptions & Required<Pick<BrowserEmulateOptions, K>> => Object.hasOwn(value, key);

function pageOrigin(page: Page): string | null {
	try {
		const origin = new URL(page.url()).origin;
		return origin === "null" ? null : origin;
	} catch {
		return null;
	}
}

/** Apply a page-scoped user-agent override that remains active across navigations. */
export async function applyUserAgentOverride(page: Page, userAgent: string): Promise<void> {
	await page.setUserAgent(userAgent);
}

/** Owns persistent runtime emulation and clipboard state for one Puppeteer page. */
export class BrowserEmulationController {
	readonly #page: Page;
	readonly #devices: Readonly<Record<string, Device>>;
	readonly #networkConditions: Readonly<Record<string, NetworkConditions>>;
	readonly #baseUserAgent: string;
	readonly #baseLocale: string | undefined;
	readonly #authenticate: (credentials: Credentials | null) => Promise<void>;
	readonly #state: BrowserEmulateOptions = {};
	readonly #permissionsByOrigin = new Map<string, Set<Permission>>();
	#clipboardShim: string | undefined;
	/** The shim holds text the page clipboard never received (its write was refused). */
	#shimOnly = false;
	readonly #navigationHandler = (frame: Frame): void => {
		if (frame !== this.#page.mainFrame()) return;
		if (this.#state.geolocation) void this.#grantPermissions(["geolocation"]).catch(() => undefined);
	};

	constructor(
		page: Page,
		devices: Readonly<Record<string, Device>>,
		networkConditions: Readonly<Record<string, NetworkConditions>>,
		baseUserAgent: string,
		/** Locale stealth pinned for the tab (`StealthState.locale`); `locale: null` restores it. */
		baseLocale?: string,
		/** Applies `credentials`; a tab passes its network manager's, which makes room for them. */
		authenticate = (credentials: Credentials | null) => page.authenticate(credentials),
	) {
		this.#page = page;
		this.#devices = devices;
		this.#networkConditions = networkConditions;
		this.#baseUserAgent = baseUserAgent;
		this.#baseLocale = baseLocale;
		this.#authenticate = authenticate;
		page.on("framenavigated", this.#navigationHandler);
	}

	/** Return all Puppeteer known-device names in stable order. */
	devices(): string[] {
		return Object.keys(this.#devices).sort();
	}

	/** Merge supplied overrides, apply the effective state, and return a detached state snapshot. */
	async emulate(options: unknown = {}): Promise<BrowserEmulateOptions> {
		Object.assign(this.#state, validateEmulateOptions(options));
		await this.reapply();
		return structuredClone(this.#state);
	}

	/** Re-apply every active override after a browser lifecycle resume. */
	async reapply(): Promise<void> {
		const state = this.#state;
		const page = this.#page;
		if (hasOwn(state, "device")) {
			const device = this.#devices[state.device];
			if (!device)
				throw new ToolError(`Unknown Puppeteer device ${JSON.stringify(state.device)}. Use tab.devices().`);
			await page.emulate(device);
		}
		if (hasOwn(state, "viewport")) {
			const { scale, ...viewport } = state.viewport;
			await applyViewport(page, { ...viewport, deviceScaleFactor: scale });
		}
		if (hasOwn(state, "userAgent")) {
			if (state.userAgent !== null) await applyUserAgentOverride(page, state.userAgent);
			else if (!hasOwn(state, "device")) await applyUserAgentOverride(page, this.#baseUserAgent);
		}
		if (hasOwn(state, "geolocation")) {
			if (state.geolocation) {
				await this.#grantPermissions(["geolocation"]);
				await page.setGeolocation(state.geolocation);
			} else {
				const session = await page.createCDPSession();
				try {
					await session.send("Emulation.clearGeolocationOverride");
				} finally {
					await session.detach().catch(() => undefined);
				}
			}
		}
		if (hasOwn(state, "network")) await page.emulateNetworkConditions(this.#resolveNetworkConditions(state.network));
		if (hasOwn(state, "offline")) await page.setOfflineMode(state.offline);
		const features: Array<{ name: string; value: string }> = [];
		if (hasOwn(state, "colorScheme")) features.push({ name: "prefers-color-scheme", value: state.colorScheme });
		if (hasOwn(state, "reducedMotion")) {
			features.push({ name: "prefers-reduced-motion", value: state.reducedMotion ? "reduce" : "no-preference" });
		}
		if (features.length > 0) await page.emulateMediaFeatures(features);
		if (hasOwn(state, "media")) await page.emulateMediaType(state.media ?? undefined);
		if (hasOwn(state, "headers")) await page.setExtraHTTPHeaders(state.headers ?? {});
		if (hasOwn(state, "credentials")) await this.#authenticate(state.credentials);
		if (hasOwn(state, "timezone")) await page.emulateTimezone(state.timezone ?? undefined);
		if (hasOwn(state, "locale")) await page.emulateLocale(state.locale ?? this.#baseLocale);
		if (hasOwn(state, "cpuThrottling")) await page.emulateCPUThrottling(state.cpuThrottling);
	}

	/** Read text through the page clipboard, falling back only to a prior shim write. */
	async clipboardRead(): Promise<ClipboardReadResult> {
		try {
			await this.#grantPermissions(CLIPBOARD_PERMISSIONS);
			const text = await this.#page.evaluate(() =>
				(globalThis as unknown as PageGlobal).navigator.clipboard.readText(),
			);
			const shim = this.#clipboardShim;
			return shim !== undefined && text !== shim ? { text: shim, source: "shim" } : { text, source: "page" };
		} catch (error) {
			if (this.#clipboardShim !== undefined) return { text: this.#clipboardShim, source: "shim" };
			throw new ToolError("The page clipboard is unavailable and no shim value has been written", { cause: error });
		}
	}

	/** Write clipboard text through the page, retaining a worker shim only when Chromium blocks it. */
	async clipboardWrite(text: string): Promise<ClipboardActionResult> {
		try {
			await this.#grantPermissions(CLIPBOARD_PERMISSIONS);
			await this.#page.evaluate(
				value => (globalThis as unknown as PageGlobal).navigator.clipboard.writeText(value),
				text,
			);
			this.#shimOnly = false;
		} catch {
			this.#shimOnly = true;
		}
		this.#clipboardShim = text;
		return { source: this.#shimOnly ? "shim" : "page" };
	}

	/** Copy the page's current selection using the platform keyboard shortcut. */
	async clipboardCopy(signal?: AbortSignal): Promise<ClipboardActionResult> {
		this.#clipboardShim = undefined;
		this.#shimOnly = false;
		return await this.#pressClipboardShortcut("c", signal);
	}

	/** Paste the page clipboard into the focused control using the platform keyboard shortcut. */
	async clipboardPaste(signal?: AbortSignal): Promise<ClipboardActionResult> {
		const shim = this.#clipboardShim;
		if (this.#shimOnly && shim !== undefined) {
			// The page clipboard never got the shim's text: type it in as one insertion, as a paste would land.
			await untilAborted(signal, () => this.#page.keyboard.sendCharacter(shim));
			return { source: "shim" };
		}
		return await this.#pressClipboardShortcut("v", signal);
	}

	/** Remove page listeners owned by this controller. */
	dispose(): void {
		this.#page.off("framenavigated", this.#navigationHandler);
	}

	async #pressClipboardShortcut(key: "c" | "v", signal: AbortSignal | undefined): Promise<ClipboardActionResult> {
		// Trusted shortcuts need no permission; the grant only helps page script read the clipboard back. The omp relay's
		// extension debugger has no `Browser.grantPermissions`, so a refused grant is ignored.
		await untilAborted(signal, () => this.#grantPermissions(CLIPBOARD_PERMISSIONS).catch(() => undefined));
		const modifier = process.platform === "darwin" ? "Meta" : "Control";
		await pressKey(this.#page, `${modifier}+${key}`, undefined, signal);
		return { source: "page" };
	}

	#resolveNetworkConditions(value: BrowserEmulateOptions["network"]): NetworkConditions | null {
		if (!value) return null;
		if (typeof value !== "string") return { ...value };
		const key = NETWORK_PRESETS[value];
		const conditions = this.#networkConditions[key];
		if (!conditions) throw new ToolError(`Puppeteer network preset ${JSON.stringify(key)} is unavailable`);
		return conditions;
	}

	async #grantPermissions(permissions: Permission[]): Promise<void> {
		const origin = pageOrigin(this.#page);
		if (!origin) return;
		const granted = this.#permissionsByOrigin.get(origin) ?? new Set<Permission>();
		for (const permission of permissions) granted.add(permission);
		this.#permissionsByOrigin.set(origin, granted);
		await this.#page.browserContext().overridePermissions(origin, [...granted]);
	}
}
