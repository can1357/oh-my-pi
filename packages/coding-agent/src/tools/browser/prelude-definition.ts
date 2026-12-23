import { prompt } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import { evalPreludeSummary, type HostEvalPreludeDefinition } from "../../eval/preludes";
import relayGuidance from "../../prompts/system/browser-relay.md" with { type: "text" };
import userSessionGuidance from "../../prompts/system/browser-user-session.md" with { type: "text" };
import x11Guidance from "../../prompts/system/browser-x11.md" with { type: "text" };
import browserCoreDescription from "../../prompts/tools/browser-core.md" with { type: "text" };
import browserDescription from "../../prompts/tools/browser.md" with { type: "text" };
import type { ToolSession } from "../../sdk";
import { redactUrlForLog } from "../../utils/redact-url";
import { isActEnabled } from "../act/decide";
import { withPreludeArguments } from "../prelude-arguments";
import browserJavascript from "./prelude.js" with { type: "text" };
import browserPython from "./prelude.py" with { type: "text" };
import { cloudProviderLabel } from "./cloud";
import type { BrowserKind } from "./registry";
import { isLoopbackRelayUrl } from "./relay/kind";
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
						cloud: fallback?.kind === "cloud" ? cloudProviderLabel(fallback.provider) : undefined,
						cloudProfile: fallback?.kind === "cloud" && fallback.profile !== undefined,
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
		enabled: () => cfgBrowserEnabled.get(session.settings),
		invoke: host.invoke,
		status: host.status,
		describeCall: host.describeCall,
	};
}
