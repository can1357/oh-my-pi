import { nativeAddonStatus } from "./loader-state.js";

const REQUIRED_METHODS = [
	"click",
	"capture",
	"captureRegion",
	"cancel",
	"retire",
	"setRunDeadline",
	"observe",
	"listApplications",
	"openApplication",
	"menuItems",
	"menuSelect",
	"holdKeys",
	"holdMouse",
	"acquireControl",
	"releaseControl",
	"controlState",
	"bringToCurrentSpace",
	"axSelectText",
	"axFind",
	"holdDisplayUntilReleased",
	"releaseDisplayAwake",
];

// Observation-bound helpers are opt-in. An older, safe base addon can still
// serve ordinary window reads; a partially upgraded addon must not serve a
// sensitive helper under incomplete scope or cancellation semantics.
const SCOPED_METHODS = [
	"featureCapabilities",
	"captureScoped",
	"openFrameFeed",
	"axSnapshotDelta",
	"gesture",
	"paste",
	"canvasScene",
	"presentCanvas",
	"dismissCanvas",
	"bindViewer",
	"captureViewer",
	"revokeViewer",
	"systemAudioBackend",
	"systemAudioRecord",
	"systemAudioStop",
];

/** Getters the computer worker reads; without `escapeStops` it would read every run as stopped by the user's Escape. */
const REQUIRED_GETTERS = ["escapeStops"];

/**
 * Require the current desktop ABI; partial legacy emulation cannot preserve input ownership.
 * @param {unknown} NativeDesktopSession the addon's `DesktopSession` export
 * @param {ReturnType<typeof nativeAddonStatus>} [addon] identity of the addon that export came from
 */
export function adaptDesktopSession(NativeDesktopSession, addon = nativeAddonStatus()) {
	const prototype = NativeDesktopSession?.prototype;
	const scoped =
		typeof prototype?.canvasBasis === "function" || SCOPED_METHODS.some(method => typeof prototype?.[method] === "function");
	const required = scoped ? [...REQUIRED_METHODS, ...SCOPED_METHODS] : REQUIRED_METHODS;
	const missing = prototype
		? [
				...required.filter(method => typeof prototype[method] !== "function"),
				...REQUIRED_GETTERS.filter(getter => !(getter in prototype)),
			]
		: ["DesktopSession"];
	if (missing.length === 0) {
		return NativeDesktopSession;
	}
	// The shared native entrypoint is also imported by non-desktop tools. Keep
	// their imports usable, but never emulate the new ABI with unsafe fallbacks.
	// Every construction reports the same complete list: one rebuild fixes all.
	const message = outdatedAddonMessage(missing, addon);
	return class UnsupportedDesktopSession {
		constructor() {
			throw new Error(message);
		}
	};
}

/**
 * Names what is missing, which addon file was loaded and which release it is,
 * so a host/addon mismatch reads as a rebuild, not as a desktop permission or
 * platform refusal.
 * @param {string[]} missing
 * @param {ReturnType<typeof nativeAddonStatus>} addon
 */
function outdatedAddonMessage(missing, addon) {
	const loaded = addon
		? ` Loaded ${addon.path} (${addon.version ? `@oh-my-pi/pi-natives@${addon.version}` : "no release stamp"}; this host is @${addon.packageVersion}).`
		: "";
	return (
		`Unsupported: the desktop native addon is older than this host (missing ${missing.join(", ")}).${loaded} ` +
		"Rebuild it with `bun run build:native` from the repository root, or reinstall omp; computer use stays unavailable until then."
	);
}
