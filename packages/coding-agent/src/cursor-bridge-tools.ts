/**
 * Per-call tools the Cursor exec bridge needs but the model-facing registry cannot supply. Both bridge callsites (the
 * primary session and the advisor roster) build them here, wrapped in the session's approval gate: a raw tool would
 * silently escape the gate every registry call goes through.
 */

import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { EditTool } from "./edit";
import type { ExtensionAgentIdentity, ExtensionRunner } from "./extensibility/extensions";
import { ExtensionToolWrapper } from "./extensibility/extensions/wrapper";
import type { GrepToolOptions, Tool, ToolSession } from "./tools";
import { GrepTool } from "./tools/grep";

/**
 * Build the bridge's `createGrepTool` factory for one tool session. A `pi_grep` frame carries its own context width
 * and match cap, which the shared `grep` instance fixes at construction, so each call gets a fresh, wrapped tool.
 * `agent` is the `ctx.agent` its extension events report.
 */
export function createBridgeGrepFactory(
	session: ToolSession,
	extensionRunner: ExtensionRunner,
	agent?: ExtensionAgentIdentity,
): (options: GrepToolOptions) => AgentTool {
	return options => {
		const grepTool: Tool = new GrepTool(session, options);
		return new ExtensionToolWrapper(grepTool, extensionRunner, agent);
	};
}

/**
 * Build the `replace`-mode `edit` the bridge answers `pi_edit` with (`old_string`/`new_string` is exactly `replace`'s
 * schema; the session's own instance follows `edit.mode`). Callers MUST gate this on the session having been granted
 * `edit`: building one unconditionally hands a restricted agent a mutating tool it was denied (issue #5680).
 */
export function createBridgeEditTool(
	session: ToolSession,
	extensionRunner: ExtensionRunner,
	agent?: ExtensionAgentIdentity,
): AgentTool {
	const editTool: Tool = new EditTool(session, "replace");
	return new ExtensionToolWrapper(editTool, extensionRunner, agent);
}

/**
 * The tool map the exec bridge should run, given the map a caller granted: `edit` is swapped for the `replace`-mode
 * instance only when it was granted (issue #5680). The granted map is never mutated. The advisor roster uses this; the
 * primary session serves the replace-mode instance through the bridge's `getEditReplaceTool` accessor instead.
 */
export function bridgeToolMap(
	granted: ReadonlyMap<string, AgentTool>,
	createEditTool: (() => AgentTool | undefined) | undefined,
): Map<string, AgentTool> {
	const bridged = new Map(granted);
	if (!granted.has("edit") || !createEditTool) return bridged;
	const bridgeEdit = createEditTool();
	if (bridgeEdit) bridged.set("edit", bridgeEdit);
	return bridged;
}

export * from "./cursor-replace-args";
