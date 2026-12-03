/**
 * Client side of the browser relay: waiting for it to drive a browser, and asking an outdated one to restart. Nothing
 * on the port means no browser with the extension runs (or its next host is starting); a 503 means no hello yet.
 */
import { untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { ToolError, throwIfAborted } from "../../tool-errors";
import { probeCdpResponse } from "../attach";
import type { RelayKind } from "./kind";
import { DISCARDED_TABS_PROTOCOL_VERSION, isOlderOmpVersion, RELAY_RESTART_PATH } from "./protocol";
import { discoverWindowsRelay } from "./windows-discovery";

/** How long a relay that is up may go without its browser's hello. */
const HELLO_WINDOW_MS = 10_000;
/** How long a restarted relay may take to come back: extension backoff, Chrome starting the host, bind, hello. */
const RESTART_WINDOW_MS = 20_000;
const PROBE_TIMEOUT_MS = 2_000;
const WSL_RELAY_PROBE_TIMEOUT_MS = 500;
const POLL_INTERVAL_MS = 150;

/**
 * Outcome of {@link waitForRelayExtension}: `unreachable` when no relay serves, `no-extension` when its browser sent no
 * hello in the window, `idle-older-relay` for a ready relay of an older omp without CDP clients.
 */
export type RelayWaitOutcome =
	| "ready"
	| "unreachable"
	| "no-extension"
	| "outdated-relay"
	| "idle-older-relay"
	| "outdated-extension";

type VersionBody = Record<string, unknown>;

/** CDP clients a parsed `/json/version` body (ready or waiting) reports; null for a relay too old to report them. */
export function relayCdpClientsOf(parsed: object): number | null {
	return "ompRelayCdpClients" in parsed && typeof parsed.ompRelayCdpClients === "number"
		? parsed.ompRelayCdpClients
		: null;
}

function relayVersionOf(parsed: VersionBody): string {
	return typeof parsed.ompRelayVersion === "string" ? parsed.ompRelayVersion : "";
}

function reportedRelayInstance(info: VersionBody | null): string | undefined {
	if (info && relayVersionOf(info) && typeof info.ompRelayInstance === "string") return info.ompRelayInstance;
}

/** The `/json/version` status and body (null when not an object) at `cdpUrl`; null when nothing answers. */
async function probeVersion(
	cdpUrl: string,
	signal?: AbortSignal,
	timeoutMs = PROBE_TIMEOUT_MS,
): Promise<{ status: number; body: VersionBody | null } | null> {
	const response = await probeCdpResponse(`${cdpUrl}/json/version`, { timeoutMs, signal });
	if (response === null) return null;
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(response.body);
	} catch {}
	return {
		status: response.status,
		body: typeof parsed === "object" && parsed !== null ? (parsed as VersionBody) : null,
	};
}

/** The Windows relay discovery last verified; reused only after its identity answers again. */
let lastWindowsRelay: RelayKind | undefined;
/** The discovery in flight, shared so concurrent opens start one helper. */
let pendingWindowsDiscovery: Promise<RelayKind> | undefined;

function discoverWindowsRelayShared(signal?: AbortSignal): Promise<RelayKind> {
	// Runs to its own deadline: one caller cancelling must not fail the others waiting on it.
	pendingWindowsDiscovery ??= discoverWindowsRelay()
		.then(relay => {
			lastWindowsRelay = relay;
			return relay;
		})
		.finally(() => {
			pendingWindowsDiscovery = undefined;
		});
	return untilAborted(signal, pendingWindowsDiscovery);
}

/** `readyOnly` rejects a relay whose browser is gone (503): a native host that lost Chrome is about to exit. */
async function probeRelayIdentity(
	cdpUrl: string,
	signal?: AbortSignal,
	readyOnly = false,
): Promise<string | undefined> {
	// The raw probe bounds its response but still awaits the TCP connect.
	const reply = await withTimeout(
		probeVersion(cdpUrl, signal, WSL_RELAY_PROBE_TIMEOUT_MS),
		WSL_RELAY_PROBE_TIMEOUT_MS,
		"Relay identity probe timed out",
		signal,
	).catch(() => null);
	throwIfAborted(signal);
	if (reply && (reply.status === 200 || (!readyOnly && reply.status === 503)))
		return reportedRelayInstance(reply.body);
}

/** A stale local record can outlive its relay even when the PID and port are both reused. */
export async function resolveWslRelay(local: RelayKind, signal?: AbortSignal, bound?: RelayKind): Promise<RelayKind> {
	const windows = bound?.windowsInstance === undefined ? undefined : bound;
	const instance = windows ? await probeRelayIdentity(windows.cdpUrl, signal) : undefined;
	if (windows && instance === windows.windowsInstance) return windows;
	if (local.cdpUrl && (local.cdpUrl === windows?.cdpUrl ? instance : await probeRelayIdentity(local.cdpUrl, signal)))
		return local;

	// The bound relay already failed its probe above; any other last-verified relay saves a helper launch.
	const cached = lastWindowsRelay;
	if (
		cached &&
		cached.windowsInstance !== windows?.windowsInstance &&
		(await probeRelayIdentity(cached.cdpUrl, signal, true)) === cached.windowsInstance
	)
		return cached;

	const discovered = await discoverWindowsRelayShared(signal);
	if (windows && discovered.cdpUrl === windows.cdpUrl && discovered.windowsInstance === windows.windowsInstance) {
		// Windows can still see its relay when WSL's loopback no longer reaches it.
		throw new ToolError(
			`The bound Windows omp browser relay at ${windows.cdpUrl} did not answer from WSL. Retry or close the tab before reopening it.`,
		);
	}
	return discovered;
}

/** The id of the relay server answering at `cdpUrl`, ready or waiting; null when none answers. */
async function relayInstanceAt(cdpUrl: string, signal?: AbortSignal): Promise<string | null> {
	const response = await probeVersion(cdpUrl, signal);
	if (response === null) return null;
	const instance = response.body?.ompRelayInstance;
	return typeof instance === "string" ? instance : "";
}

function readyOutcome(parsed: VersionBody | null, windowsRelay: boolean): RelayWaitOutcome {
	const protocol = String(DISCARDED_TABS_PROTOCOL_VERSION);
	if (parsed?.ompRelayDiscardedTabsProtocol !== protocol) return "outdated-relay";
	if (parsed.ompExtensionDiscardedTabsProtocol !== protocol) {
		// A local relay from another OMP version is the likelier culprit than the extension.
		return !windowsRelay && relayVersionOf(parsed) !== VERSION ? "outdated-relay" : "outdated-extension";
	}
	if (!windowsRelay && isOlderOmpVersion(relayVersionOf(parsed), VERSION) && relayCdpClientsOf(parsed) === 0)
		return "idle-older-relay";
	return "ready";
}

/** Poll until the relay's browser said hello; `restarted` waits for the next host instead of giving up when unreachable. */
export async function waitForRelayExtension(
	cdpUrl: string,
	signal?: AbortSignal,
	options?: { restarted?: boolean; windowsInstance?: string },
): Promise<RelayWaitOutcome> {
	const reachableBy = Date.now() + (options?.restarted ? RESTART_WINDOW_MS : 0);
	const windowsInstance = options?.windowsInstance;
	let helloBy: number | null = null;
	for (;;) {
		throwIfAborted(signal);
		const response = await probeVersion(cdpUrl, signal);
		throwIfAborted(signal);
		if (response === null) {
			if (Date.now() >= reachableBy) return "unreachable";
		} else {
			const parsed = response.body;
			if (windowsInstance !== undefined && reportedRelayInstance(parsed) !== windowsInstance) return "unreachable";
			if (response.status >= 200 && response.status < 300)
				return readyOutcome(parsed, windowsInstance !== undefined);
			if (response.status !== 503) return "unreachable";
			helloBy ??= Date.now() + HELLO_WINDOW_MS;
			if (Date.now() >= helloBy) {
				// A relay from another version reads as outdated: no browser is behind it to blame instead.
				return windowsInstance === undefined && parsed !== null && relayVersionOf(parsed) !== VERSION
					? "outdated-relay"
					: "no-extension";
			}
		}
		await Bun.sleep(POLL_INTERVAL_MS);
	}
}

/** Ask an older relay's native host to exit (`idleOnly`: only without CDP clients); true once the old server is gone. */
export async function requestRelayRestart(
	cdpUrl: string,
	options: { idleOnly: boolean; signal?: AbortSignal },
): Promise<boolean> {
	const { signal } = options;
	const before = await relayInstanceAt(cdpUrl, signal);
	if (before === null) return false;
	const query = `version=${encodeURIComponent(VERSION)}${options.idleOnly ? "&idle=1" : ""}`;
	try {
		const response = await fetch(`${cdpUrl}${RELAY_RESTART_PATH}?${query}`, { method: "POST", signal });
		if (response.status !== 202) return false;
	} catch {
		throwIfAborted(signal);
		return false;
	}
	const deadline = Date.now() + RESTART_WINDOW_MS;
	while (Date.now() < deadline) {
		await Bun.sleep(POLL_INTERVAL_MS);
		throwIfAborted(signal);
		// Gone, or already replaced by another browser's host: either way the old server stopped.
		if ((await relayInstanceAt(cdpUrl, signal)) !== before) return true;
	}
	return false;
}

/** The steps that replace an out-of-date relay extension. */
export const UPDATE_RELAY_EXTENSION = "Run `omp browser-relay install` and reload the omp extension in Chrome.";

/** Notice for an open through a ready relay whose extension an older omp installed (relay fixes stay inactive), or null. */
export async function relayExtensionNotice(cdpUrl: string, signal?: AbortSignal): Promise<string | null> {
	const response = await probeVersion(cdpUrl, signal);
	if (response === null || response.status < 200 || response.status >= 300) return null;
	const installedBy = response.body?.ompExtensionVersion;
	if (typeof installedBy !== "string" || !isOlderOmpVersion(installedBy, VERSION)) return null;
	const origin = installedBy === "" ? "an older omp" : `omp ${installedBy}; this is omp ${VERSION}`;
	return `The omp extension is out of date (installed by ${origin}). ${UPDATE_RELAY_EXTENSION}`;
}
