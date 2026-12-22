/**
 * Wire protocol between the relay server and the Chrome extension: JSON messages over its link. The relay drives the
 * extension with numbered RPCs; the extension pushes tab lifecycle and `chrome.debugger` events as they happen.
 */

/** Minimal view of a Chrome tab shared between extension and relay; pinned tabs are never grouped (Chrome would unpin). */
export interface TabSnapshot {
	tabId: number;
	url: string;
	title: string;
	active: boolean;
	discarded: boolean;
	windowId: number;
	pinned: boolean;
	/** -1 when ungrouped. */
	groupId: number;
	/** The tab that opened this one (a popup, a `target=_blank` link); absent in older extensions. */
	openerTabId?: number;
	/** Chrome's load state (`loading`, `complete`, `unloaded`); absent from older extensions. */
	status?: string;
}

/**
 * One of Chrome's download items (`chrome.downloads`), as the extension forwards it on creation and on each change
 * ({@link DOWNLOADS_PROTOCOL_VERSION}).
 */
export interface RelayDownloadItem {
	id: number;
	url: string;
	finalUrl: string;
	referrer: string;
	/** Absolute path Chrome saves to, on Chrome's machine; "" until Chrome has chosen it. */
	filename: string;
	/** The name Chrome suggested before any rename or " (1)" suffix, once it has suggested one. */
	suggestedFilename?: string;
	mime: string;
	/** -1 when unknown. */
	totalBytes: number;
	/** -1 when unknown. */
	fileSize: number;
	bytesReceived: number;
	state: "in_progress" | "interrupted" | "complete";
	/** Chrome's interrupt reason (`chrome.downloads.InterruptReason`), once interrupted. */
	error?: string;
	/** Chrome's danger verdict (`chrome.downloads.DangerType`); a dangerous download waits for the user. */
	danger: string;
	startTime: string;
	endTime?: string;
}

/** The extension's answer to `allowDownloads`: Chrome's automatic-downloads setting for `origin` once it is done. */
export interface AutomaticDownloadsSetting {
	origin: string;
	/** null when the browser exposes no `contentSettings` API, or the URL is no http(s) site. */
	setting: "allow" | "block" | "ask" | null;
	/** Whether this call turned the setting to allow. */
	changed: boolean;
}

/** A CDP command the relay sends into a tab, or an event the extension forwards from one. */
interface CdpMessage {
	tabId: number;
	sessionId?: string;
	method: string;
	params?: Record<string, unknown>;
}

/** How `navigateTab` moves a tab: to `url`, through its history, or by reloading it. */
export type TabNavigation = "goto" | "back" | "forward" | "reload";

/** RPCs the relay may ask the extension to perform. */
export type RelayRpcRequest =
	/** `clearForeignFrames`: the tab is one omp drives, so another extension's frames may be emptied past a refusal. */
	| { op: "attach"; tabId: number; clearForeignFrames?: boolean }
	| { op: "detach"; tabId: number }
	| ({ op: "send"; clearForeignFrames?: boolean } & CdpMessage)
	/** `active: false` opens the tab without selecting it; absent keeps Chrome's default (selected). */
	| { op: "createTab"; url: string; active?: boolean }
	| { op: "removeTab"; tabId: number }
	/** Select the tab in its window, leaving the window's and the app's focus alone. */
	| { op: "activateTab"; tabId: number }
	| { op: "activateLoadedTab"; tabId: number }
	/**
	 * Navigate a tab with Chrome's tab API, no debugger needed (Chrome keeps it out of PDF viewers and other
	 * extensions' pages); answers `{ tab: TabSnapshot }` once the tab finished loading, or after `timeoutMs` as it is.
	 */
	| { op: "navigateTab"; tabId: number; action: TabNavigation; url?: string; timeoutMs: number }
	/** Add tabs to the per-window omp group (created/reused by title), remembering prior membership. */
	| { op: "group"; tabIds: number[]; title: string; color: string }
	/** Return tabs to their pre-omp group (or ungroup); no-op for tabs the relay never grouped. */
	| { op: "ungroup"; tabIds: number[] }
	/** Let the site of `url` start several downloads without Chrome's prompt; answers an {@link AutomaticDownloadsSetting}. */
	| { op: "allowDownloads"; url: string }
	/**
	 * Whether a driven tab wants its downloads named: while on, Chrome's filename choice for each new download waits
	 * (briefly) for a `nameDownload`; while off it is never held.
	 */
	| { op: "nameDownloads"; active: boolean }
	/** Chrome's filename choice for download `downloadId`: `filename` relative to Chrome's download folder, absent for Chrome's own. */
	| { op: "nameDownload"; downloadId: number; filename?: string }
	/**
	 * Download `url` with the user's session as tab `tabId`'s own download (its `download` messages name the tab);
	 * answers `{ downloadId }`, Chrome's download id.
	 */
	| { op: "download"; tabId: number; url: string }
	/** Overlay lifecycle of a claimed tab: `mount` before the first input, `hide` resolves once invisible (captures). */
	| { op: "overlay"; tabId: number; action: OverlayAction };

/** Where omp releases a cancelled mouse press on both axes: a point no real pointer reports, so no overlay input is drawn. */
export const CANCELLED_RELEASE_POINT = -7919;

/** What a relay `overlay` RPC asks of a tab's page overlay. */
export type OverlayAction = "mount" | "unmount" | "hide" | "show";

/**
 * How the overlay draws the arrow of the agent that sent an input: `dark` for the dark face, and `palette` an index
 * into the agent cursor art the native addon exports (0 is Main's Pass).
 */
export interface OverlayAppearance {
	dark: boolean;
	palette: number;
}

/** Main's light arrow: what the relay draws for a client that never named an appearance. */
export const MAIN_OVERLAY_APPEARANCE: OverlayAppearance = { dark: false, palette: 0 };

/**
 * Acknowledged root-session input for the overlay to draw; `x`/`y` are viewport CSS pixels as sent to
 * `Input.dispatchMouseEvent`, and a move's `buttons` is the pressed-buttons mask it was sent with, if any.
 * `driver` identifies the connection across relay bridges, `slot` the caller on it (omitted for Main), and
 * `appearance` how the caller's arrow looks. Older relays omit all three. A cancellation ends that driver's hold
 * without drawing the off-page release.
 */
export type OverlayInput = { driver?: string; slot?: number; appearance?: OverlayAppearance } & (
	| { kind: "cancel"; driver: string }
	| { kind: "move"; x: number; y: number; buttons?: number }
	| { kind: "release" | "wheel"; x: number; y: number }
	| {
			kind: "press";
			x: number;
			y: number;
			button: "left" | "middle" | "right" | "back" | "forward" | "none";
			clickCount: number;
	  }
	| { kind: "key" }
);

/** Side-panel requests the extension forwards to the relay ({@link PANEL_PROTOCOL_VERSION}). */
export type PanelCall =
	/** Live local omp sessions published to the collab registry, as {@link PanelCollabHost}s. */
	| { op: "collabHosts" }
	/** A full-control browser link for the host with `instanceId`, as `{ url: string }`. */
	| { op: "collabLink"; instanceId: string }
	/** Registered extension install folders, as {@link PanelInstall}s. */
	| { op: "installs" }
	/** The panel's past chats started in any of `cwds`, newest first, as {@link PanelPastSession}s. */
	| { op: "pastSessions"; cwds: string[] };

/** One past side-panel chat on disk; `open{resume: path}` continues it. */
export interface PanelPastSession {
	/** Session file. */
	path: string;
	/** Session id (header `id`); a running chat reports the same id. */
	id: string;
	/** Directory the chat ran in. */
	cwd: string;
	/** The session's own title; null when it never got one. */
	title: string | null;
	/** The first prompt as sent, tab context block included; empty when none was saved. */
	prompt: string;
	/** Last write, epoch ms. */
	modified: number;
}

/** One registered extension install folder: `version` null before registry-aware omp, `missing` without a manifest. */
export interface PanelInstall {
	dir: string;
	version: string | null;
	missing: boolean;
}

/** One local omp session a panel can attach to; the relay's view of a collab registry entry, without links. */
export interface PanelCollabHost {
	instanceId: string;
	generation: number;
	pid: number;
	sessionId: string;
	sessionName: string | null;
	cwd: string;
	model: { provider: string; id: string } | null;
	startedAt: number;
	busy: boolean | null;
	inputRequired: boolean;
	access: "view" | "control";
}

/** Hello capability of an extension that draws the page overlay and answers `overlay` RPCs. */
export const OVERLAY_PROTOCOL_VERSION = 1;

/** Tag of the overlay's host element, the only node it adds to a page; click delivery checks ignore its mutations. */
export const OVERLAY_HOST_TAG = "omp-overlay";

/** Hello capability of an extension whose side panel sends {@link PanelCall}s. */
export const PANEL_PROTOCOL_VERSION = 1;

/** An answer to a numbered request (`rpc` from the relay, `call` from the extension). */
interface RequestResult {
	id: number;
	ok: boolean;
	result?: unknown;
	error?: string;
}

/** Messages sent relay → extension. `reload` (`chrome.runtime.reload()`) follows a rewrite of its files. */
export type RelayToExtMessage =
	| ({ t: "rpc"; id: number } & RelayRpcRequest)
	| { t: "reload" }
	/** Acknowledged input for a tab whose overlay is mounted; fire-and-forget, never delays the driver. */
	| { t: "input"; tabId: number; input: OverlayInput }
	/** Separate tag so older extensions ignore cancellation instead of drawing an unknown kind at an invalid point. */
	| { t: "cancelInput"; tabId: number; driver: string }
	/** The relay's answer to an extension `call`. */
	| ({ t: "callResult" } & RequestResult);

/** Required capability for safe relay target discovery and auto-attach. */
export const DISCARDED_TABS_PROTOCOL_VERSION = 1;

/** Hello capability of an extension that reloads itself on a relay `reload` message. */
export const EXTENSION_RELOAD_PROTOCOL_VERSION = 1;

/** Chrome's refusal of a debugger request while another extension's frame (a password manager's menu) is in the tab. */
export const FOREIGN_FRAME_REFUSAL = /chrome-extension:\/\/ URL of different extension/i;

/**
 * Chrome's refusal of `chrome.debugger.attach` on a tab the calling extension already debugs. DevTools or another
 * extension debugging the tab never causes it: Chrome lets each client attach beside the others.
 */
export const DEBUGGER_ALREADY_ATTACHED = /Another debugger is already attached/i;

/**
 * CDP `{ enabled }` switches Chrome keeps per debugger attachment. Every relay session of a tab shares the one
 * attachment, which outlives them, so a switch stays on while any session asks for it and turns off once none does:
 * the bridge arbitrates between its clients, the extension between the relay links holding the tab.
 */
export const TAB_WIDE_SWITCHES = ["Page.setInterceptFileChooserDialog", "Emulation.setFocusEmulationEnabled"] as const;
/** One of {@link TAB_WIDE_SWITCHES}. */
export type TabWideSwitch = (typeof TAB_WIDE_SWITCHES)[number];

/** Whether `method` is one of {@link TAB_WIDE_SWITCHES}. */
export function isTabWideSwitch(method: string): method is TabWideSwitch {
	return TAB_WIDE_SWITCHES.some(known => known === method);
}

/** Another extension's frame the relay extension emptied and hid in a tab omp drives, so Chrome lets omp attach. */
export interface HiddenFrame {
	extensionId: string;
	/** The frame URL's path, without the query or fragment, which may carry tokens. */
	path: string;
	/** The page's own `<title>`, cut short. */
	title?: string;
}

/** Whether `value`, read off a socket, is a well-formed `HiddenFrame`. */
export function isHiddenFrame(value: unknown): value is HiddenFrame {
	return (
		typeof value === "object" &&
		value !== null &&
		"extensionId" in value &&
		typeof value.extensionId === "string" &&
		"path" in value &&
		typeof value.path === "string" &&
		(!("title" in value) || value.title === undefined || typeof value.title === "string")
	);
}

/**
 * Hello capability of an extension that forwards Chrome's download items (`download` messages) and answers the
 * `allowDownloads`/`nameDownloads`/`nameDownload` RPCs, advertised only while the browser exposes the `downloads` API.
 */
export const DOWNLOADS_PROTOCOL_VERSION = 2;
/** Whether a peer reported a well-formed omp release version; stricter than `Bun.semver.order`, which ranks trailing text. */
export function isOmpVersion(version: string): boolean {
	return /^(?=.{5,64}$)\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/.test(version);
}

/** Whether a reported omp version is provably older than `than`: "" (unreported) is older than any reported one. */
export function isOlderOmpVersion(version: string, than: string): boolean {
	if (version === "") return than !== "";
	return isOmpVersion(version) && isOmpVersion(than) && Bun.semver.order(version, than) < 0;
}

/** The worker script with its hello's version/build stamp declared above it (Chrome restarts keep the old worker). */
export function stampRelayExtensionScript(script: string, ompVersion: string, build: string): string {
	return `const OMP_INSTALL_VERSION = ${JSON.stringify(ompVersion)};\nconst OMP_INSTALL_BUILD = ${JSON.stringify(build)};\n${script}`;
}

/** `POST` path on the relay after install folders change: connected extensions reload into the new files once idle. */
export const RELAY_RECHECK_PATH = "/omp/extensions/recheck";

/** `POST` path asking the relay's native host to exit for a restart; query `version` (asker's), `idle=1` for idle only. */
export const RELAY_RESTART_PATH = "/omp/relay/restart";

/** What an extension build declares above its `background.js`; `ompBuild` null before build stamps. */
export interface RelayExtensionStamp {
	ompVersion: string;
	ompBuild: string | null;
}

/** The stamp declared at the top of an installed `background.js`, or null when the script carries none. */
export function readRelayExtensionStamp(script: string): RelayExtensionStamp | null {
	const [, version, build] =
		/^const OMP_INSTALL_VERSION = ("(?:[^"\\]|\\.)*");\n(?:const OMP_INSTALL_BUILD = ("(?:[^"\\]|\\.)*");\n)?/.exec(
			script,
		) ?? [];
	if (version === undefined) return null;
	const ompVersion: unknown = JSON.parse(version);
	const ompBuild: unknown = build === undefined ? null : JSON.parse(build);
	if (typeof ompVersion !== "string" || (ompBuild !== null && typeof ompBuild !== "string")) return null;
	return { ompVersion, ompBuild };
}

/** The extension's manifest text with `ompVersion` as its `version_name`, which chrome://extensions shows. */
export function stampRelayExtensionManifest(manifestJson: string, ompVersion: string): string {
	return `${JSON.stringify({ ...JSON.parse(manifestJson), version_name: ompVersion }, null, "\t")}\n`;
}

/** Messages sent extension → relay. */
export type ExtToRelayMessage =
	| {
			t: "hello";
			userAgent: string;
			browserVersion: string;
			tabs: TabSnapshot[];
			/** Tabs that already have a `chrome.debugger` attachment (relay reconciles after a service-worker restart). */
			attachedTabIds: number[];
			/** Present when snapshots include Chrome's discarded state. */
			discardedTabsProtocol?: number;
			/** Stable per-install browser identity namespacing its tabs; older extensions share one latest-wins instance. */
			instanceId?: string;
			/** Identity of this browser run, embedded in target ids since Chrome reuses tab ids. */
			browserSession?: string;
			/** The running script's {@link stampRelayExtensionScript} stamp. */
			ompVersion?: string;
			ompBuild?: string;
			/** Capability versions ({@link EXTENSION_RELOAD_PROTOCOL_VERSION} etc.); every optional field is absent in older extensions. */
			reloadProtocol?: number;
			downloadsProtocol?: number;
			overlayProtocol?: number;
			panelProtocol?: number;
	  }
	/** A side-panel request; the relay answers with `callResult` on the same socket. */
	| { t: "call"; id: number; call: PanelCall }
	/** Whether the extension holds work a reload would destroy; self-update reloads wait while true. Sent on change. */
	| { t: "busy"; busy: boolean }
	| ({ t: "cdpEvent" } & CdpMessage)
	/** `url`: where the tab was going when Chrome detached on its own (its pending URL, else its URL), when known. */
	| { t: "detached"; tabId: number; reason: string; relayInitiated?: boolean; url?: string }
	| { t: "framesHidden"; tabId: number; frames: HiddenFrame[] }
	| { t: "tabCreated"; tab: TabSnapshot }
	| { t: "tabUpdated"; tab: TabSnapshot }
	| { t: "tabRemoved"; tabId: number }
	/** A download Chrome created or changed; `tabId` names the driven tab whose page reported it, when one did. */
	| { t: "download"; download: RelayDownloadItem; tabId?: number }
	| ({ t: "rpcResult" } & RequestResult);

/** Native messaging host name registered by `omp browser-relay install`. */
export const NATIVE_HOST = "sh.omp.browser";

/**
 * Extension → native host. The first message picks the port's purpose: `open` a chat (`omp --mode rpc` in `cwd`,
 * continuing the session file `resume` via `--resume` when given, then `rpc` stdin lines) or `link` the browser relay
 * (then `relay` carries {@link ExtToRelayMessage} JSON).
 */
export type ToNativeHost =
	| { t: "open"; cwd: string; extensionId: string; resume?: string }
	| { t: "link"; extensionId: string }
	| { t: "rpc"; line: string }
	| { t: "relay"; line: string }
	/** Extension → host heartbeat; the host consumes it and never forwards it. */
	| { t: "ping" };

/**
 * Native host → extension. Chat ports get `ready`, `rpc` and `exit`; link ports get `linked`, `relay` ({@link
 * RelayToExtMessage} JSON) and `unlinked`. Lines over Chrome's 1 MiB limit arrive as `chunk`s joined in `index` order.
 */
export type FromNativeHost =
	| { t: "ready"; pid: number }
	| { t: "rpc"; line: string }
	| { t: "linked" }
	| { t: "unlinked"; reason: string }
	| { t: "relay"; line: string }
	| { t: "chunk"; relay?: true; id: number; index: number; last: boolean; data: string }
	| { t: "exit"; code: number | null; stderr: string };
