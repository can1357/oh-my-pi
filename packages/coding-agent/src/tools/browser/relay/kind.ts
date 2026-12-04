/**
 * Browser relay mode: drive the user's own Chrome tabs through the local CDP
 * relay (sibling `server.ts`/`bridge.ts`), which the omp extension's native
 * host serves while Chrome runs (`native-relay.ts`; installed via
 * `omp browser-relay install`). The relay impersonates Chrome's CDP discovery
 * endpoint, so beyond kind resolution the entire connected-browser machinery
 * (registry, tab supervisor, tab workers) applies unchanged.
 */
import { discoverRelayEndpoints } from "./discovery";
import { parseFlag } from "@oh-my-pi/pi-utils";
import { ToolError } from "../../tool-errors";

/** Browser kind selecting the omp browser relay. */
export interface RelayKind {
	kind: "relay";
	cdpUrl: string;
	windowsInstance?: string;
}

/** Whether `cdpUrl` names this machine; a browser behind any other endpoint may be on another OS. */
export function isLoopbackRelayUrl(cdpUrl: string): boolean {
	try {
		const { hostname } = new URL(cdpUrl);
		return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
	} catch {
		return false;
	}
}

/**
 * Whether the relay is the session's only browser (`PI_BROWSER_RELAY=only`), as for a session the
 * extension's native host started from Chrome's side panel: every open, a subagent's included, drives the
 * user's Chrome, and no `app` other than `"relay"` is accepted.
 */
export function isRelayOnly(env: Record<string, string | undefined> = process.env): boolean {
	return env.PI_BROWSER_RELAY?.trim().toLowerCase() === "only";
}

export interface ResolveRelayKindOptions {
	/** `browser.relay` setting; `PI_BROWSER_RELAY=0|1|only` overrides it. */
	settingEnabled?: boolean;
	/** `browser.relayUrl` setting; otherwise discovers a local host. */
	url?: string;
}

/**
 * Select the relay without probing the filesystem, or return null when disabled.
 * Mirrors `resolveCmuxKind`: the setting opts in, the env var is the final
 * override in both directions.
 */
export function selectRelayKind(
	options?: ResolveRelayKindOptions | null,
	env: Record<string, string | undefined> = process.env,
): RelayKind | null {
	if (!isRelayOnly(env) && !parseFlag(env.PI_BROWSER_RELAY, options?.settingEnabled ?? false)) {
		return null;
	}
	return { kind: "relay", cdpUrl: options?.url?.trim() ?? "" };
}

/** Resolve a selected relay's endpoint when it is needed for a browser operation. */
export async function resolveRelayEndpoint(kind: RelayKind): Promise<RelayKind> {
	const configured = kind.cdpUrl.replace(/\/+$/, "");
	if (kind.cdpUrl && !configured) {
		// Discovery is skipped for a configured URL, so no local relay or native host could explain this one.
		throw new ToolError(
			"The configured relay URL (browser.relayUrl or PI_PANEL_RELAY_URL) names no address once its trailing slashes are dropped. Set it to the relay's URL, such as http://127.0.0.1:<port>, or clear it to use a local relay.",
		);
	}
	const url = configured || (await discoverRelayEndpoints())[0] || "";
	return { ...kind, cdpUrl: url.replace(/\/+$/, "") };
}

export async function resolveRelayKind(
	options?: ResolveRelayKindOptions | null,
	env: Record<string, string | undefined> = process.env,
): Promise<RelayKind | null> {
	const kind = selectRelayKind(options, env);
	return kind && resolveRelayEndpoint(kind);
}
