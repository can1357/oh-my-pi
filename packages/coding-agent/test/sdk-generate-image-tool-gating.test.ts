import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const customTool = (name: string, extra: Partial<CustomTool> = {}) =>
	({
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [] }),
		...extra,
	}) as CustomTool;
const rpcTool = (name: string): AgentTool => ({
	name,
	label: name,
	description: "Search RPC host data",
	parameters: type({}),
	loadMode: "discoverable",
	execute: async () => ({ content: [] }),
});
const commandNames = (session: AgentSession) => session.getToolCommandEntries().map(entry => entry.name);

// Regression for issue #5305: image-gen is registered as a custom tool, and custom tools are force-activated
// regardless of the `toolNames` filter. Before the fix, `generate_image` survived `--no-tools` (an empty
// `toolNames`), any explicit whitelist that omitted it, and had no `generate_image.enabled` settings toggle.
describe("generate_image tool gating", () => {
	const kit = new LeanSessionKit("@pi-generate-image-gating-");
	afterEach(() => kit.disposeSessions());
	afterAll(() => kit[Symbol.asyncDispose]());

	const start = (options: Partial<CreateAgentSessionOptions> = {}) =>
		kit.start({
			rules: [],
			workspaceTree: { rootPath: kit.dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			skipPythonPreflight: undefined,
			...options,
		});
	const explicit = (toolNames: string[], customTools: CustomTool[]) =>
		start({ settings: Settings.isolated({ "plan.enabled": false }), toolNames, customTools });

	it.each<{ lane: string; setting?: boolean; toolNames: string[]; active: boolean }>([
		{ lane: "a whitelist omitting it", setting: undefined, toolNames: ["read"], active: false },
		{ lane: "--no-tools (empty whitelist)", setting: undefined, toolNames: [], active: false },
		{ lane: "generate_image.enabled=false", setting: false, toolNames: ["read", "generate_image"], active: false },
		{ lane: "an explicit, enabled request", setting: true, toolNames: ["read", "generate_image"], active: true },
	])("activates generate_image top-level under $lane: $active", async ({ setting, toolNames, active }) => {
		const settings = Settings.isolated(setting === undefined ? {} : { "generate_image.enabled": setting });
		const session = await start({ settings, toolNames });
		expect(session.getActiveToolNames().includes("generate_image")).toBe(active);
	});

	it("mounts generate_image as a command in a default session", async () => {
		const session = await start({ settings: Settings.isolated({ "generate_image.enabled": true }) });
		expect(session.getActiveToolNames()).not.toContain("generate_image");
		expect(commandNames(session)).toContain("generate_image");
	});

	it("keeps ambient MCP-shaped and newly discovered RPC tools top-level when the explicit list omits bash", async () => {
		let mcpCalls = 0;
		const mcpTool = customTool("mcp__test__search", {
			mcpServerName: "test",
			mcpToolName: "search",
			execute: async () => {
				mcpCalls++;
				return { content: [{ type: "text", text: "ok" }] };
			},
		});
		const session = await start({
			settings: Settings.isolated({ "generate_image.enabled": true }),
			toolNames: ["read", "generate_image"],
			customTools: [mcpTool],
		});
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["generate_image", mcpTool.name]));
		expect(session.getActiveToolNames()).not.toContain("write");
		expect(commandNames(session)).not.toContain(mcpTool.name);
		const result = await session.getToolByName(mcpTool.name)!.execute("mcp-direct-dispatch", {});
		expect(result.content.find(part => part.type === "text")?.text).toBe("ok");
		expect(mcpCalls).toBe(1);
		await session.refreshRpcHostTools([rpcTool("rpc_search")]);
		expect(session.getActiveToolNames()).toContain("rpc_search");
		expect(commandNames(session)).not.toContain("rpc_search");
	});

	it("preserves an explicitly requested write after MCP tools disconnect", async () => {
		const mcpTool = customTool("mcp__test__search", { mcpServerName: "test", mcpToolName: "search" });
		const session = await explicit(["read", "write"], [mcpTool]);
		await session.refreshMCPTools([]);
		expect(session.getActiveToolNames()).toContain("write");
	});

	it("mounts ambient custom tools when an explicit session includes bash", async () => {
		const session = await explicit(["bash"], [customTool("ambient_search")]);
		expect(session.getActiveToolNames()).toContain("bash");
		expect(session.getActiveToolNames()).not.toContain("ambient_search");
		expect(commandNames(session)).toContain("ambient_search");
	});

	it.each(["write", "read"])(
		"keeps ambient and RPC tools top-level when %s is shadowed by a custom tool",
		async shadowed => {
			const session = await explicit(["read"], [customTool("ambient_search"), customTool(shadowed)]);
			expect(session.hasBuiltInTool(shadowed)).toBe(false);
			await session.refreshRpcHostTools([rpcTool("rpc_shadow_search")]);
			expect(session.hasBuiltInTool(shadowed)).toBe(false);
			for (const name of ["ambient_search", "rpc_shadow_search"]) {
				expect(session.getActiveToolNames()).toContain(name);
				expect(commandNames(session)).not.toContain(name);
			}
		},
	);

	it("mounts newly discovered RPC tools while bash stays active", async () => {
		const session = await explicit(["read", "bash"], []);
		await session.setActiveToolsByName(["bash"]);
		await session.refreshRpcHostTools([rpcTool("rpc_without_read")]);
		expect(session.getActiveToolNames()).toEqual(["bash"]);
		expect(commandNames(session)).toContain("rpc_without_read");
	});
});
