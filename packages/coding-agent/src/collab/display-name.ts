import * as os from "node:os";
import type { CollabModeContext } from "./mode-context";

import { cfgCollabDisplayName } from "./settings";

/** Display name for this process's user in collab sessions. */
export function collabDisplayName(ctx: CollabModeContext): string {
	const configured = cfgCollabDisplayName.get(ctx.settings).trim();
	if (configured) return configured;
	try {
		return os.userInfo().username;
	} catch {
		return "anonymous";
	}
}
