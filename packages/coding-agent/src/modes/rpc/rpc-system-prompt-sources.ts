import type { AgentSession } from "../../session/agent-session";
import type { RpcSystemPromptSources, RpcSystemPromptSpan, RpcToolSource } from "./rpc-types";

const TOOL_ORIGINS: Record<string, RpcToolSource["origin"]> = {
	builtin: "builtin",
	extension: "extension",
	mcp: "mcp",
	sdk: "sdk",
};

/** `get_state`'s `systemPromptSources`: one span list per `systemPrompt` block, one origin per `dumpTools` entry. */
export function describeSystemPromptSources(session: AgentSession): RpcSystemPromptSources {
	const effective = session.effectiveSystemPromptSources;
	const blocks = effective.blocks.map(() => ({ spans: [] as RpcSystemPromptSpan[] }));
	for (const { kind, label, path, start, end, block } of effective.sources) {
		blocks[block].spans.push(path === undefined ? { kind, label, start, end } : { kind, label, path, start, end });
	}
	const infos = new Map(session.getAllToolInfos().map(info => [info.name, info]));
	const tools = session.agent.state.tools.map((tool): RpcToolSource => {
		const info = infos.get(tool.name);
		const origin = info?.sourceInfo.source;
		const source: RpcToolSource = {
			name: tool.name,
			origin: origin !== undefined && Object.hasOwn(TOOL_ORIGINS, origin) ? TOOL_ORIGINS[origin] : "unknown",
		};
		// Built-in and inline-factory tools carry a synthetic `<kind:name>` path, not a file.
		if (info && !info.sourceInfo.path.startsWith("<")) source.path = info.sourceInfo.path;
		if (info?.mcpServerName) source.mcpServer = info.mcpServerName;
		return source;
	});
	return { schemaVersion: 1, blocks, tools };
}
