import { isRecord } from "@oh-my-pi/pi-utils";
import type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";
import { dropHeadlessTabs, setWebKitTabsShown } from "./browser/tab-supervisor";

export { createBrowserPrelude } from "./browser/host-prelude";
export { resolveBrowserKind } from "./browser/select-kind";
export type { AriaSnapshotOptions } from "./browser/aria/aria-snapshot";

/** First-use boundary for the generated Playwright ARIA evaluator bundle. */
export function buildAriaSnapshotScript(selector: string | undefined, options: AriaSnapshotOptions = {}): string {
	return require("./browser/aria/aria-snapshot").buildAriaSnapshotScript(selector, options);
}

/** First-use boundary for ARIA-ref parsing; keeps evaluator construction out of tool registration. */
export function parseAriaRefSelector(selector: string): string | null {
	return require("./browser/aria/aria-snapshot").parseAriaRefSelector(selector);
}

export { cmuxSnapshotToObservation, mapWaitUntil, resolveCmuxKind, serializeEval } from "./browser/cmux/rpc";
export { CmuxSocketClient } from "./browser/cmux/socket-client";
export * from "./browser/readable";
export * from "./browser/snapshot-plus";
export { isRelayOnly, type RelayKind, resolveRelayKind } from "./browser/relay/kind";
export { type TernKind, resolveTernKind } from "./browser/tern/kind";
export { resolveWebKitKind, type WebKitKind } from "./browser/webkit/kind";
export type { Observation, ObservationEntry } from "./browser/tab-protocol";

/**
 * Apply `/browser headless|visible`: WebKit tabs gain or lose their window in place; a running Chromium
 * cannot switch, so its headless tabs are dropped and the next open launches in the new mode.
 */
export async function applyBrowserModeChange(headless: boolean): Promise<void> {
	try {
		await setWebKitTabsShown(!headless);
	} finally {
		await dropHeadlessTabs();
	}
}

/**
 * `parameters` with an object `app` (`{tern: false}`, `{relay: true, target}`, `{cdp_url}`, `{path, args}`), the
 * shape `app` had before it became one string, read as the string call that means the same: its `target` and
 * `args` go top-level unless given there too.
 */
export function withStringApp(parameters: unknown): unknown {
	if (!isRecord(parameters) || !isRecord(parameters.app)) return parameters;
	const legacy = parameters.app;
	const { app: _, ...rest } = parameters;
	const cdpUrl = legacy.cdp_url ?? legacy.cdpUrl;
	let app: string | undefined;
	if (typeof cdpUrl === "string") app = cdpUrl;
	else if (typeof legacy.path === "string") app = legacy.path;
	else if (legacy.relay === true) app = "relay";
	else if (legacy.tern === true) app = "tern";
	else if (legacy.tern === false) app = "own";
	else if (legacy.relay === false) app = "auto";
	const normalized: Record<string, unknown> = { ...rest };
	if (app !== undefined) normalized.app = app;
	const argv = legacy.args ?? legacy.argv;
	if (normalized.argv === undefined && Array.isArray(argv)) normalized.argv = argv;
	if (normalized.target === undefined && typeof legacy.target === "string") normalized.target = legacy.target;
	return normalized;
}
