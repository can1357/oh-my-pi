import { getWebKitHostPath } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../registry";
import { resolveToCwd } from "../path-utils";
import { ToolError } from "../tool-errors";
import type { BrowserParams } from "./actions";
import { isCdpWebSocketUrl, normalizeAppArgs, normalizeConnectedCdpUrl } from "./attach";
import { displayCdpUrl } from "./cdp-url";
import { resolveCmuxKind } from "./cmux/rpc";
import type { BrowserKind, PuppeteerBrowserKind } from "./registry";
import { isRelayOnly, resolveRelayEndpoint, selectRelayKind } from "./relay/kind";
import { relayEndpointFor } from "./relay/discovery";
import { ownsTerminal } from "./terminal-owner";
import { resolveTernKind } from "./tern/kind";
import { resolveWebKitKind } from "./webkit/kind";
import {
	cfgBrowserCdpUrl,
	cfgBrowserCmux,
	cfgBrowserHeadless,
	cfgBrowserRelay,
	cfgBrowserRelayUrl,
	cfgBrowserTern,
	cfgBrowserWebKit,
	cfgBrowserWebKitPath,
	cfgOperatorBrowserCloudProfile,
	cfgOperatorBrowserProvider,
} from "./settings";

/** Browsers `app` names by keyword; any other `app` is a CDP endpoint URL or an executable path. */
const APP_KEYWORDS: readonly string[] = ["relay", "tern", "webkit", "chromium", "own", "auto"];

/** A `scheme://` string names a CDP endpoint to attach to; Windows drive paths (`C:\`) do not match. */
export const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

export function configuredRelayUrl(session: ToolSession, env: Record<string, string | undefined>): string | undefined {
	const url = cfgBrowserRelayUrl.get(session.settings);
	return isRelayOnly(env) ? (env.PI_PANEL_RELAY_URL ?? url) : url;
}

/**
 * The browser an open drives, by precedence: an explicit `app` (executable path, CDP URL, or a
 * keyword; `tern`/`webkit` throw when unavailable), the relay, a cloud vendor (`browser.provider`), `browser.cdpUrl`,
 * Tern (`target` adopts a block over the `browser.tern` setting; `headed` does not opt out), a cmux surface, then
 * {@link ownBrowserKind}. `app: "auto"` skips the relay. Tern and cmux are automatic only while no
 * other omp owns the terminal, and no user surface is automatic for a subagent.
 * `PI_BROWSER_RELAY=only` (side-panel sessions) sends every open to the relay and rejects any other `app`.
 */
export function selectBrowserKind(
	params: BrowserParams,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): BrowserKind {
	const app = params.app;
	if (isRelayOnly(env)) {
		if (app !== undefined && app !== "relay") {
			const shown = URL_SCHEME.test(app) ? displayCdpUrl(app) : app;
			throw new ToolError(
				`This session drives the user's Chrome through the omp extension and has no other browser; app: ${JSON.stringify(shown)} is unavailable. Omit app or pass app: "relay".`,
			);
		}
		const relayKind = selectRelayKind({ url: configuredRelayUrl(session, env) }, env);
		if (relayKind) return relayKind;
	}
	if (app !== undefined && URL_SCHEME.test(app)) {
		return { kind: "connected", cdpUrl: normalizeConnectedCdpUrl(app) };
	}
	if (app && !APP_KEYWORDS.includes(app)) {
		const exe = resolveToCwd(app, session.cwd);
		const args = params.argv ?? [];
		const required =
			params.insecure && !args.includes("--ignore-certificate-errors")
				? [...args, "--ignore-certificate-errors"]
				: args;
		return { kind: "spawned", path: exe, args: normalizeAppArgs(exe, required, session.cwd) };
	}
	const relayUrl = cfgBrowserRelayUrl.get(session.settings);
	switch (app) {
		case "relay": {
			// Wins over every setting; PI_BROWSER_RELAY stays the final kill switch
			// (a relay that is down would otherwise brick the tool).
			const relayKind = selectRelayKind({ settingEnabled: true, url: relayUrl }, env);
			if (relayKind) return relayKind;
			break;
		}
		case "tern": {
			const ternKind = resolveTernKind({ settingEnabled: true }, env);
			if (ternKind) return ternKind;
			throw new ToolError(
				'app: "tern" requires running inside a Tern pane (TERN_PANE_SOCKET and TERN_PANE are not set) with PI_BROWSER_TERN not set to 0.',
			);
		}
		case "webkit": {
			const settingPath = cfgBrowserWebKitPath.get(session.settings);
			const webkitKind = resolveWebKitKind({ settingEnabled: true, settingPath }, env);
			if (webkitKind) return webkitKind;
			throw new ToolError(
				`app: "webkit" requires omp's WebKit engine, and none is installed: its host executable must be ${getWebKitHostPath()}, or be named by PI_BROWSER_WEBKIT_PATH or the browser.webkitPath setting, with PI_BROWSER_WEBKIT not set to 0.`,
			);
		}
		case "chromium":
			return chromiumKind(params, session);
		case "own":
			return ownBrowserKind(params, session, env);
	}
	// Relay before cdpUrl among settings: enabling the opt-out-by-default relay is a deliberate
	// mode selection, while cdpUrl is a standing fallback endpoint; an explicit app wins over both.
	// A `/tan` clone (task depth 0) keeps its parent's defaults.
	const subagent = (session.taskDepth ?? 0) > 0;
	if (app !== "auto" && !subagent) {
		const relayKind = selectRelayKind({ settingEnabled: cfgBrowserRelay.get(session.settings), url: relayUrl }, env);
		if (relayKind) return relayKind;
	}
	// A cloud vendor is as deliberate a choice as the relay, and outranks the standing cdpUrl fallback; subagents use
	// it too, since it is not a surface in anyone's terminal. Only the operator's settings choose it: it bills their
	// key and keeps their logins, so a project layer naming a vendor or profile is ignored.
	const provider = cfgOperatorBrowserProvider.get(session.settings);
	if (provider !== "local") {
		const profile = cfgOperatorBrowserCloudProfile.get(session.settings)?.trim() || undefined;
		return { kind: "cloud", provider, profile };
	}
	const configuredCdpUrl = cfgBrowserCdpUrl.get(session.settings)?.trim();
	if (configuredCdpUrl) return { kind: "connected", cdpUrl: normalizeConnectedCdpUrl(configuredCdpUrl) };
	// Tern and cmux show the tab beside the omp drawn in that terminal. An omp started from that
	// session's commands inherited the pane env, and its tabs would float over the other session's
	// work. A subagent has no pane either (its tabs would pile over the parent's), so it skips both
	// even when PI_BROWSER_TERN=1 or PI_BROWSER_CMUX=1 forces them for the parent.
	const ownsPane = ownsTerminal(env);
	if (!subagent || params.target !== undefined) {
		// `target` inside Tern names a browser block to adopt: an explicit request, like `app: "tern"`.
		const ternKind = resolveTernKind(
			{ settingEnabled: params.target !== undefined || (ownsPane && cfgBrowserTern.get(session.settings)) },
			env,
		);
		if (ternKind) return ternKind;
	}
	if (!subagent) {
		const cmuxKind = resolveCmuxKind({ settingEnabled: ownsPane && cfgBrowserCmux.get(session.settings) }, env);
		if (cmuxKind) return cmuxKind;
	}
	return ownBrowserKind(params, session, env);
}

/** Select the browser and, for a relay operation, discover the live endpoint. */
export async function resolveBrowserKind(
	params: BrowserParams,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): Promise<BrowserKind> {
	const kind = selectBrowserKind(params, session, env);
	if (kind.kind === "relay") return resolveRelayEndpoint(kind);
	// A running relay's URL as `app` drives that relay (one runs per Chrome profile with the
	// extension), not a bare CDP attach; PI_BROWSER_RELAY=0 leaves it a browser to attach to. A browser websocket
	// (`ws://…/devtools/browser/<id>`) names a browser to attach to, never a relay.
	if (
		kind.kind === "connected" &&
		params.app !== undefined &&
		URL_SCHEME.test(params.app) &&
		!isCdpWebSocketUrl(kind.cdpUrl)
	) {
		// The endpoint as discovery spells it, so `localhost:<port>` names the same browser as `targets()` and `relay`.
		const endpoint = await relayEndpointFor(kind.cdpUrl, cfgBrowserRelayUrl.get(session.settings));
		const relay = endpoint && selectRelayKind({ settingEnabled: true, url: endpoint }, env);
		if (relay) return relay;
	}
	return kind;
}

/**
 * omp's own browser: its WebKit host when that backend is on (`browser.webkit`, `PI_BROWSER_WEBKIT`)
 * and installed (`PI_BROWSER_WEBKIT_PATH`, `browser.webkitPath`, else `~/.o2/lib/abkit/ABHost`);
 * managed Chromium otherwise, and for a visible window the engine has no viewer to show.
 */
export function ownBrowserKind(
	params: BrowserParams,
	session: ToolSession,
	env: Record<string, string | undefined> = process.env,
): BrowserKind {
	const chromium = chromiumKind(params, session);
	const { settings } = session;
	const webkit = resolveWebKitKind(
		{ settingEnabled: cfgBrowserWebKit.get(settings), settingPath: cfgBrowserWebKitPath.get(settings) },
		env,
	);
	// A window is the viewer's to show: an engine without one leaves visible tabs to Chromium.
	if (!webkit || (!chromium.headless && !webkit.viewer)) return chromium;
	return webkit;
}

/** The Chromium browser an open launches when no attach/app mode applies and omp's WebKit host does not take it. */
export function chromiumKind(
	params: BrowserParams,
	session: ToolSession,
): Extract<PuppeteerBrowserKind, { kind: "headless" }> {
	const headless = params.headed === undefined ? cfgBrowserHeadless.get(session.settings) : !params.headed;
	return { kind: "headless", headless, insecure: params.insecure };
}
