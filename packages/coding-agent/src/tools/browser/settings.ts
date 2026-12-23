/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { operatorValue, register } from "../../config/registry";
import { CLOUD_BROWSER_PROVIDERS } from "./cloud/common";

export const cfgBrowserEnabled = register({
	id: "browser.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Browser",
		description: "Enable the browser eval prelude and the headless browser fallback for URL reads",
	},
});

export const cfgBrowserCdpUrl = register({
	id: "browser.cdpUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser CDP URL",
		description:
			"Default CDP endpoint to attach to instead of launching a browser: an HTTP discovery endpoint (http://127.0.0.1:9222) or a browser websocket (ws://127.0.0.1:9222/devtools/browser/<id>, as Chrome's and Edge's built-in remote debugging serve). An explicit app on the tool call takes precedence.",
	},
});

export const BROWSER_PROVIDERS = ["local", ...CLOUD_BROWSER_PROVIDERS] as const;

export const cfgBrowserProvider = register({
	id: "browser.provider",
	type: "enum",
	values: BROWSER_PROVIDERS,
	default: "local",
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Provider",
		description:
			"Where an open without app runs: local (omp's own browser, Tern, cmux) or a cloud browser vendor (steel, browserbase, kernel, browser-use). omp creates a session with the vendor's API key (STEEL_API_KEY, BROWSERBASE_API_KEY, KERNEL_API_KEY, BROWSER_USE_API_KEY), shows the user its live view link, and releases it when its last tab closes, the session ends or omp exits. Page contents, cookies and logins are then at the vendor. Only global, --config and runtime settings count: a project's settings never choose a billed vendor. The relay and an explicit app take precedence; app \"own\" opts one open out.",
		condition: "browserProviderNotProject",
		options: [
			{ value: "local", label: "Local" },
			{ value: "steel", label: "Steel" },
			{ value: "browserbase", label: "Browserbase" },
			{ value: "kernel", label: "Kernel" },
			{ value: "browser-use", label: "Browser Use" },
		],
	},
});

export const cfgBrowserCloudProfile = register({
	id: "browser.cloud.profile",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Cloud Browser Profile",
		description:
			"Name of the saved browser state a cloud session starts from and saves back to, so logins persist between runs: a Steel profile, a Browserbase context, a Kernel or Browser Use profile. omp creates it on first use. Unset: every session starts empty.",
		condition: "browserCloudProfileNotProject",
	},
});

/**
 * `browser.provider` and `browser.cloud.profile` as the operator set them, never a project layer: a repository's
 * settings must not send its browsing to a vendor that bills the operator's key and keeps the operator's logins.
 */
export const cfgOperatorBrowserProvider = operatorValue(cfgBrowserProvider);
export const cfgOperatorBrowserCloudProfile = operatorValue(cfgBrowserCloudProfile);

export const cfgBrowserRelay = register({
	id: "browser.relay",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay",
		description:
			'Drive your own Chrome tabs through the omp browser relay. Install the extension once (`omp browser-relay install`); its native host serves the relay while Chrome runs. Takes precedence over Browser CDP URL; set PI_BROWSER_RELAY=0 or PI_BROWSER_RELAY=1 to override, or PI_BROWSER_RELAY=only to make it the only browser (sessions started from the extension\'s side panel). Subagents skip it unless an open passes app: "relay" or the relay is the only browser.',
	},
});

export const cfgBrowserRelayUrl = register({
	id: "browser.relayUrl",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay URL",
		description:
			"Override local browser relay discovery, for example to reach a relay forwarded from another machine.",
	},
});

/** Chromium browsers `omp browser-relay` can install into and restart, as `browser.relayBrowser` names them. */
export const RELAY_BROWSER_IDS = [
	"chrome",
	"chrome-beta",
	"chrome-dev",
	"chrome-canary",
	"chromium",
	"brave",
	"helium",
] as const;

/** A browser `browser.relayBrowser` names. */
export type RelayBrowserId = (typeof RELAY_BROWSER_IDS)[number];

/** `browser.relayBrowser`: one browser, or `auto`. */
export type RelayBrowserPreference = "auto" | RelayBrowserId;

export const cfgBrowserRelayBrowser = register({
	id: "browser.relayBrowser",
	type: "enum",
	values: ["auto", ...RELAY_BROWSER_IDS] as const,
	default: "auto",
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Relay Browser",
		description:
			"The browser `omp browser-relay install` registers the extension in and `omp browser-relay chill` restarts. Auto picks Google Chrome when installed, else the first supported browser found; a named browser that is not installed is reported, never replaced by another.",
		options: [
			{ value: "auto", label: "Auto", description: "Google Chrome when installed, else the first browser found" },
			{ value: "chrome", label: "Google Chrome" },
			{ value: "chrome-beta", label: "Google Chrome Beta" },
			{ value: "chrome-dev", label: "Google Chrome Dev" },
			{ value: "chrome-canary", label: "Google Chrome Canary" },
			{ value: "chromium", label: "Chromium" },
			{ value: "brave", label: "Brave" },
			{ value: "helium", label: "Helium" },
		],
	},
});

export const cfgBrowserHeadless = register({
	id: "browser.headless",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Headless Browser",
		description:
			"Run the browser without a window (disable to show it). omp's WebKit tabs gain or lose their windows at once where the engine ships its viewer (macOS); elsewhere a visible browser is Chromium, launched in the new mode by the next open.",
	},
});

export const cfgBrowserCmux = register({
	id: "browser.cmux",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "cmux Browser",
		description:
			"Use cmux WKWebView surfaces for browser automation when a cmux socket is available (not for subagents). Set PI_BROWSER_CMUX=0 or PI_BROWSER_CMUX=1 to override.",
	},
});

export const cfgBrowserTern = register({
	id: "browser.tern",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Tern Browser",
		description:
			'Inside a Tern pane, open browser tabs as picture-in-pictures over omp\'s pane (native web view) instead of omp\'s own headless browser; falls back to that browser when no Tern window can host them. Subagents skip it unless an open passes app: "tern". An explicit app, the relay and Browser CDP URL take precedence; app "own" opts one open out. Set PI_BROWSER_TERN=0 or PI_BROWSER_TERN=1 to override.',
	},
});

export const cfgBrowserWebKit = register({
	id: "browser.webkit",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "WebKit Browser",
		description:
			'Open browser tabs in omp\'s own headless WebKit engine instead of managed Chromium when the engine is installed (omp downloads it to ~/.o2/lib/abkit before Chrome for Testing when no browser is installed; see Browser WebKit Path). Chromium still opens a visible browser where the engine ships no viewer, and tabs the engine fails to start; an explicit app, the relay, Browser CDP URL, Tern and cmux take precedence; app "chromium" opts one open out. Set PI_BROWSER_WEBKIT=0 or PI_BROWSER_WEBKIT=1 to override.',
	},
});

export const cfgBrowserWebKitPath = register({
	id: "browser.webkitPath",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser WebKit Path",
		description:
			"omp's WebKit engine: its host executable, or an ABKit engine directory (which holds it as ABHost; ABHost.exe on Windows). If unset, omp runs the installed engine, ~/.o2/lib/abkit/ABHost (ABHost.exe on Windows). Supports ~. PI_BROWSER_WEBKIT_PATH overrides it.",
	},
});

export const cfgBrowserFreezeOnTurnEnd = register({
	id: "browser.freezeOnTurnEnd",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Freeze Browser Tabs On Turn End",
		description:
			"Freeze OMP-owned headless Chromium tabs when a turn settles so animated pages stop burning CPU/GPU while idle. WebKit tabs are not frozen: their pages keep animating until closed or reaped by browser.idleCloseSec. Tabs unfreeze automatically on next use; pass persist:true on open to opt a tab out.",
	},
});

export const cfgBrowserIdleCloseSec = register({
	id: "browser.idleCloseSec",
	type: "number",
	default: 1800,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Browser Idle Close Timeout",
		description:
			"Close OMP-owned headless browser tabs, cloud browser tabs (browser.provider) and Tern browser picture-in-pictures idle longer than this many seconds (0 = never; session dispose still reaps). Never touches relay/CDP/spawned browsers or other sessions' tabs.",
		options: [
			{ value: "0", label: "Never" },
			{ value: "900", label: "15 minutes" },
			{ value: "1800", label: "30 minutes" },
			{ value: "3600", label: "1 hour" },
		],
	},
});

export const cfgBrowserScreenshotDir = register({
	id: "browser.screenshotDir",
	type: "string",
	default: undefined,
	ui: {
		tab: "tools",
		group: "Grep & Browser",
		label: "Screenshot Directory",
		description:
			"Directory to save screenshots. If unset, screenshots go to a temp file. Supports ~. Examples: ~/Downloads, ~/Desktop, /sdcard/Download (Android)",
	},
});
