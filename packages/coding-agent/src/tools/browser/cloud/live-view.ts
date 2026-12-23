import { isRecord } from "@oh-my-pi/pi-utils";

/**
 * Event bus channel carrying a cloud browser tab's live view link to the user's UI, on the bus the spawn tree shares
 * or the session's own. The link grants control of a session that may be signed in, so it travels here and never in
 * tool output the model reads.
 */
export const BROWSER_LIVE_VIEW_EVENT_CHANNEL = "browser:cloud-live-view";

export interface BrowserLiveViewEvent {
	/** The browser tool's tab name. */
	tab: string;
	/** The vendor's label (Steel, Browserbase, …). */
	vendor: string;
	/** The vendor's session id. */
	session: string;
	url: string;
}

export function isBrowserLiveViewEvent(data: unknown): data is BrowserLiveViewEvent {
	return (
		isRecord(data) &&
		typeof data.tab === "string" &&
		typeof data.vendor === "string" &&
		typeof data.session === "string" &&
		typeof data.url === "string"
	);
}
