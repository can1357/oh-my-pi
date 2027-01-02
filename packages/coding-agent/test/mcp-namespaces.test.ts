import { describe, expect, it } from "bun:test";
import { buildMCPServerTrees, namespacedMCPToolNames } from "@oh-my-pi/pi-coding-agent/mcp/namespaces";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";

function mcpTool(server: string, tool: string) {
	return { name: createMCPToolName(server, tool), mcpServerName: server, mcpToolName: tool };
}

const STENCIL = {
	auth: ["admit_app", "get_user", "list_users"],
	build: ["get_status", "list_builds", "trigger"],
	catalog: ["get_item", "list_items", "search"],
	cloud: ["create_instance", "delete_instance", "list_instances", "resize"],
	live: ["get_stream", "list_streams", "stop_stream"],
	sentinel: ["get_alert", "list_alerts", "mute_alert"],
	skills: ["get_skill", "install", "list_skills"],
};

describe("buildMCPServerTrees", () => {
	it("groups a large server by domain prefix", () => {
		const tools = Object.entries(STENCIL).flatMap(([prefix, rest]) =>
			rest.map(r => mcpTool("stencil-admin", `${prefix}_${r}`)),
		);
		const [tree] = buildMCPServerTrees(tools, { groupAbove: 12 });
		expect(tree.base).toBe("stencil_admin");
		expect(tree.members).toEqual([]);
		expect(tree.size).toBe(tools.length);
		expect(tree.groups.map(g => g.name)).toEqual(Object.keys(STENCIL));
		const auth = tree.groups[0];
		expect(auth.members.map(m => m.name)).toEqual(["admit_app", "get_user", "list_users"]);
		expect(auth.members[1].tool.name).toBe(createMCPToolName("stencil-admin", "auth_get_user"));
		expect(namespacedMCPToolNames(tools, 12).size).toBe(tools.length);
	});

	it("keeps verb-first servers flat", () => {
		const names = [
			"get_issue",
			"list_issues",
			"create_issue",
			"get_pr",
			"list_prs",
			"create_pr",
			"search_code",
			"search_repos",
			"update_issue",
		];
		const [tree] = buildMCPServerTrees(
			names.map(n => mcpTool("github", n)),
			{ groupAbove: 3 },
		);
		expect(tree.groups).toEqual([]);
		expect(tree.members).toHaveLength(names.length);
	});

	it("groups and namespaces only above the threshold", () => {
		const tools = ["a_one", "a_two", "a_three", "b_one", "b_two", "b_three"].map(n => mcpTool("srv", n));
		expect(buildMCPServerTrees(tools, { groupAbove: 6 })[0].groups).toEqual([]);
		expect(namespacedMCPToolNames(tools, 6).size).toBe(0);
		expect(buildMCPServerTrees(tools, { groupAbove: 5 })[0].groups.map(g => g.name)).toEqual(["a", "b"]);
		expect(namespacedMCPToolNames(tools, 5).size).toBe(6);
	});

	it("rejects a prefix equal to another member's full name", () => {
		const names = ["a_one", "a_two", "a_three", "b_one", "b_two", "b_three", "b"];
		const [tree] = buildMCPServerTrees(
			names.map(n => mcpTool("srv", n)),
			{ groupAbove: 1 },
		);
		expect(tree.groups).toEqual([]);
	});

	it("rejects Python-keyword prefixes", () => {
		const names = ["a_one", "a_two", "a_three", "import_x", "import_y", "import_z"];
		const [tree] = buildMCPServerTrees(
			names.map(n => mcpTool("srv", n)),
			{ groupAbove: 1 },
		);
		expect(tree.groups).toEqual([]);
	});

	it("stays flat below half coverage", () => {
		const names = ["a_one", "a_two", "a_three", "b_one", "b_two", "b_three", ..."cdefghi".split("")];
		const [tree] = buildMCPServerTrees(
			names.map(n => mcpTool("srv", n)),
			{ groupAbove: 1 },
		);
		expect(tree.groups).toEqual([]);
	});

	it("stays flat with only one kept group", () => {
		const names = ["a_one", "a_two", "a_three", "a_four", "b_one", "b_two"];
		const [tree] = buildMCPServerTrees(
			names.map(n => mcpTool("srv", n)),
			{ groupAbove: 1 },
		);
		expect(tree.groups).toEqual([]);
	});

	it("merges servers that sanitize alike", () => {
		const trees = buildMCPServerTrees([mcpTool("my-srv", "x"), mcpTool("my_srv", "y")], { groupAbove: 0 });
		expect(trees).toHaveLength(1);
		expect(trees[0].servers).toEqual(["my-srv", "my_srv"]);
		expect(trees[0].members.map(m => m.name)).toEqual(["x", "y"]);
	});
});

describe("namespacedMCPToolNames", () => {
	it("is empty at threshold 0 and ignores non-MCP tools", () => {
		const tools = [...["a", "b", "c"].map(n => mcpTool("srv", n)), { name: "bash" }];
		expect(namespacedMCPToolNames(tools, 0).size).toBe(0);
		expect([...namespacedMCPToolNames(tools, 1)].sort()).toEqual(
			["a", "b", "c"].map(n => createMCPToolName("srv", n)).sort(),
		);
	});
});
