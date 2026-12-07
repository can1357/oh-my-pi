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
