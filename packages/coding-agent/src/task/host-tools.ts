import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { ToolSession } from "../tools";

/** A session that can lend its host tools: it owns them, knows which are active, and hands out the adapter. */
export interface HostToolSource {
	/** The RPC host's own adapter for `name`, before the session wrapped it for its registry. */
	getRpcHostTool(name: string): AgentTool | undefined;
	/** Whether `name` is in the session's active tool set. */
	isToolActive(name: string): boolean;
}

/**
 * {@link HostToolSource} for a session, or `undefined` when it cannot lend tools. The lookups are
 * optional on `ToolSession`, and a session built without them (an owner stand-in, a test double, a
 * handle that mirrors another thread's state) has no live registry to forward from.
 */
export function hostToolSource(
	session: ToolSession | AgentSessionHandle | null | undefined,
): HostToolSource | undefined {
	const getRpcHostTool = session?.getRpcHostTool;
	const isToolActive = session?.isToolActive;
	return getRpcHostTool && isToolActive
		? {
				getRpcHostTool: name => getRpcHostTool.call(session, name),
				isToolActive: name => isToolActive.call(session, name),
			}
		: undefined;
}

/**
 * The host tools (`set_host_tools` / `refreshRpcHostTools`) a subagent may call: only the ones its
 * agent definition names in `tools` and the spawning session still has active.
 *
 * A child never inherits host tools implicitly, and the adapter it gets is the parent's own, so a
 * call runs with the parent's authority. Nothing is forwarded from an agent that declares no tool
 * list.
 */
export function listedHostTools(source: HostToolSource, names: readonly string[] | undefined): AgentTool[] {
	if (!names?.length) return [];
	const tools: AgentTool[] = [];
	for (const name of names) {
		if (!source.isToolActive(name)) continue;
		const tool = source.getRpcHostTool(name);
		if (tool) tools.push(tool);
	}
	return tools;
}
