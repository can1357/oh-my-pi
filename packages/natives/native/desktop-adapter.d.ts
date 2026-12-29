import type { DesktopSession } from "./index.js";
import type { NativeAddonStatus } from "./loader-state.js";

/**
 * Return the current native ABI, or a constructor that rejects an outdated addon on first desktop use, naming its
 * missing methods, path and release. `addon` identifies the addon the export came from (default: the loaded one).
 */
export function adaptDesktopSession(
	NativeDesktopSession: unknown,
	addon?: NativeAddonStatus | null,
): typeof DesktopSession;
