import * as fs from "node:fs";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import { evalPreludeSummary, type HostEvalPreludeDefinition } from "../../eval/preludes";
import relayGuidance from "../../prompts/system/browser-relay.md" with { type: "text" };
import userSessionGuidance from "../../prompts/system/browser-user-session.md" with { type: "text" };
import x11Guidance from "../../prompts/system/browser-x11.md" with { type: "text" };
import browserCoreDescription from "../../prompts/tools/browser-core.md" with { type: "text" };
import browserDescription from "../../prompts/tools/browser.md" with { type: "text" };
import type { ToolSession } from "../../sdk";
import { resolveToCwd } from "../path-utils";
import { redactUrlForLog } from "../../utils/redact-url";
import { isActEnabled } from "../act/decide";
import { withPreludeArguments } from "../prelude-arguments";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import browserJavascript from "./prelude.js" with { type: "text" };
import browserPython from "./prelude.py" with { type: "text" };
import type { BrowserKind } from "./registry";
import { isLoopbackRelayUrl } from "./relay/kind";
import { APP_KEYWORDS, URL_SCHEME, withStringApp } from "./select-kind";
import { cfgBrowserCdpUrl, cfgBrowserEnabled, cfgBrowserRelayUrl } from "./settings";

const javascript = withPreludeArguments(browserJavascript);
// Only the body depends on the act/X11 gates. The listing uses the template's literal first line.
const browserSummary = evalPreludeSummary({ documentation: browserDescription });

/** What the browser documentation covers beyond the settings: the host platform, and whether the act helpers are on. */
export interface BrowserDocumentationOptions {
	platform?: NodeJS.Platform;
	/** `tab.act`/`tab.expect` are on ({@link isActEnabled}); default off. */
	act?: boolean;
}

const BROWSER_PATH_OBJECT_KEYS = ["path", "file", "files", "baseline", "output", "outputPath", "dir", "directory"];
const BROWSER_FILE_URI_RE = /^file:\/\//i;
const BROWSER_PATH_METHOD_RE = /file|state|shot|diff|trace|record|har|pdf|download|upload|save|load/i;

/**
 * The browser eval documentation. Its Linux X11 notes follow the browser's host: they reach agents on Linux, and
 * elsewhere when a configured browser (`browser.cdpUrl`, `browser.relayUrl`) is on another machine, which may be Linux.
 */
export function browserDocumentation(settings: Settings, options: BrowserDocumentationOptions = {}): string {
	return prompt.render(browserDescription, {
		x11Guidance: browserX11Guidance(settings, options.platform ?? process.platform),
		act: options.act === true,
	});
}

function browserX11Guidance(settings: Settings, platform: NodeJS.Platform = process.platform): string | undefined {
	const remoteBrowser = [cfgBrowserCdpUrl.get(settings), cfgBrowserRelayUrl.get(settings)].some(
		url => typeof url === "string" && url.trim() !== "" && !isLoopbackRelayUrl(url.trim()),
	);
	return platform === "linux" || remoteBrowser ? x11Guidance.trim() : undefined;
}

/**
 * What the relay guidance tells the model: `only` when the relay is the session's only browser
 * (`PI_BROWSER_RELAY=only`), `default` when an open without `app` goes to the relay and `app: "auto"` to `fallback`.
 */
export type BrowserRelayGuidance = { mode: "only" } | { mode: "default"; fallback: BrowserKind };

/** Build the browser eval facade after an eval runtime first requests preludes. */
export function createBrowserPreludeDefinition(
	session: ToolSession,
	host: Pick<HostEvalPreludeDefinition, "invoke" | "status" | "describeCall"> & {
		/** Relay guidance to render; unset while an open without `app` stays out of the user's Chrome. */
		relay?: BrowserRelayGuidance;
	},
): HostEvalPreludeDefinition {
	return {
		name: "browser",
		summary: browserSummary,
		hasFirstCallGuide: true,
		// Read per use: the definition is built once per session, while the browser settings it follows can change.
		get documentation() {
			return browserDocumentation(session.settings, { act: isActEnabled(session) });
		},
		get firstCallDocumentation() {
			return prompt.render(browserCoreDescription, { act: isActEnabled(session) });
		},
		get guidance() {
			const mode = host.relay;
			const fallback = mode?.mode === "default" ? mode.fallback : undefined;
			const guidance = prompt.doc(userSessionGuidance, {});
			if (mode) {
				guidance.block("relay").append(
					prompt.fragment(relayGuidance, {
						only: mode.mode === "only",
						// The block reaches the model provider: never echo userinfo or token params.
						cdpUrl: fallback?.kind === "connected" ? redactUrlForLog(fallback.cdpUrl) : undefined,
						tern: fallback?.kind === "tern",
						cmux: fallback?.kind === "cmux",
					}),
					{ level: 1 },
				);
			}
			const x11 = browserX11Guidance(session.settings);
			if (x11) guidance.block("x11").append(x11);
			return guidance.render().trim();
		},
		javascript,
		python: browserPython,
		exports: ["browser"],
		approval: "exec",
		approvalRestrictionPaths: parameters => {
			const normalized = withStringApp(parameters);
			if (!isRecord(normalized)) return undefined;
			const paths: string[] = [];
			const addCandidate = (value: unknown, requireExists = false): void => {
				if (Array.isArray(value)) {
					for (const item of value) addCandidate(item, requireExists);
					return;
				}
				if (typeof value !== "string") return;
				const trimmed = value.trim();
				if (!trimmed || (URL_SCHEME.test(trimmed) && !BROWSER_FILE_URI_RE.test(trimmed))) return;
				const candidates = BROWSER_FILE_URI_RE.test(trimmed) || trimmed === value ? [trimmed] : [value, trimmed];
				for (const candidate of candidates) {
					try {
						const resolved = resolveToCwd(candidate, session.cwd);
						if ((!requireExists || fs.existsSync(resolved)) && !paths.includes(resolved)) paths.push(resolved);
					} catch {
						// Ignore non-path strings / internal URLs.
					}
				}
			};
			addCandidate(normalized.init_scripts ?? normalized.initScripts, true);
			addCandidate(normalized.downloads);
			addCandidate(normalized.url);
			if (typeof normalized.app === "string" && !APP_KEYWORDS.includes(normalized.app.trim())) {
				addCandidate(normalized.app);
			}
			if (Array.isArray(normalized.chain)) {
				for (const step of normalized.chain) {
					if (!isRecord(step) || !Array.isArray(step.args)) continue;
					const method = typeof step.method === "string" ? step.method : "";
					for (const arg of step.args) {
						if (
							typeof arg === "string" &&
							(BROWSER_PATH_METHOD_RE.test(method) || BROWSER_FILE_URI_RE.test(arg.trim()))
						) {
							addCandidate(arg);
						} else if (Array.isArray(arg)) {
							addCandidate(arg);
						} else if (isRecord(arg)) {
							for (const key of BROWSER_PATH_OBJECT_KEYS) {
								addCandidate(arg[key]);
							}
						}
					}
				}
			}
			return paths.length > 0 ? paths : undefined;
		},
		enabled: () => cfgBrowserEnabled.get(session.settings),
		invoke: host.invoke,
		status: host.status,
		describeCall: host.describeCall,
	};
}
