import { expect, it } from "bun:test";
import { sortMCPToolsByName } from "@oh-my-pi/pi-coding-agent/mcp/manager";

it("sorts MCP tools in place so reconnect order does not invalidate the prompt cache", () => {
	const order = ["mcp__atlassian_get_issue", "mcp__glean_chat", "mcp__nucleus_searchCode"];
	for (const names of [
		[order[2], order[0], order[1]],
		[order[1], order[2], order[0]],
	]) {
		const tools = names.map(name => ({ name }));
		expect(sortMCPToolsByName(tools)).toBe(tools);
		expect(tools.map(tool => tool.name)).toEqual(order);
	}
});
