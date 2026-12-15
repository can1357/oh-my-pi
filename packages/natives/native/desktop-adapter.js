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

/** Require the current desktop ABI; partial legacy emulation cannot preserve input ownership. */
export function adaptDesktopSession(NativeDesktopSession) {
	const prototype = NativeDesktopSession?.prototype;
	const scoped =
		typeof prototype?.canvasBasis === "function" || SCOPED_METHODS.some(method => typeof prototype?.[method] === "function");
	const required = scoped ? [...REQUIRED_METHODS, ...SCOPED_METHODS] : REQUIRED_METHODS;
	const missing = [
		...required.filter(method => typeof prototype?.[method] !== "function"),
		...REQUIRED_GETTERS.filter(getter => !prototype || !(getter in prototype)),
	];
	if (missing.length === 0) {
		return NativeDesktopSession;
	}
	// The shared native entrypoint is also imported by non-desktop tools. Keep
	// their imports usable, but never emulate the new ABI with unsafe fallbacks.
	return class UnsupportedDesktopSession {
		constructor() {
			throw new Error(
				`Unsupported: desktop native addon is outdated (missing ${missing.join(", ")}). Update the native addon or run bun run build:native from the repository root.`,
			);
		}
	};
}
