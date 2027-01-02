import type { EditModeSetting } from "../edit/settings";
import { cfgTaskMaxRecursionDepth } from "../task/settings";
import { canSpawnAtDepth } from "../task/types";
import { resolveAdvertisedEvalBackends } from "./eval-backends";
import { isFindEnabled } from "./jfind";
import type { ToolSession } from "./registry";
import { settingsAllowTool } from "./settings";

export function canUseTaskTool(session: Pick<ToolSession, "settings" | "taskDepth">): boolean {
	return canSpawnAtDepth(cfgTaskMaxRecursionDepth.get(session.settings), session.taskDepth ?? 0);
}

/**
 * The synchronous gate for explicit grants, shared by the registry and `task` before a child exists.
 * Registration supplies its eval preflight result; a description may only consult the cached probe.
 */
export function isBuiltinToolEnabled(
	session: Pick<ToolSession, "settings" | "cwd" | "taskDepth" | "enableLsp" | "modelRegistry" | "getActiveModel">,
	name: string,
	plan?: { allowEval: boolean; editMode: EditModeSetting; enableLsp: boolean },
): boolean {
	if (name === "find") return isFindEnabled(session);
	if (name === "task") return canUseTaskTool(session);
	if (name === "lsp" && (plan?.enableLsp ?? session.enableLsp) === false) return false;
	if (name === "eval") {
		if (plan) return plan.allowEval;
		const backends = resolveAdvertisedEvalBackends(session);
		return backends.js || backends.python;
	}
	return settingsAllowTool(session.settings, name, plan?.editMode);
}
