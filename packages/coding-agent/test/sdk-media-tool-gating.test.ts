import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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

// Regression for issue #5305: media generation is registered as a custom tool, and custom tools are
// force-activated regardless of the `toolNames` filter. Before the fix, it survived `--no-tools` (an empty
// `toolNames`) and any explicit whitelist that omitted it.
describe("generate_media tool gating", () => {
	const kit = new LeanSessionKit("pi-generate-media-gating-", { keys: ["openai"] });
	// The developer's own keys and Tern pane would count as logins.
	const ambient = Object.keys(process.env)
		.filter(name => /_API_KEY|_TOKEN|^TERN_PANE_SOCKET$|^STENCIL_CLOUD_URL$/.test(name))
		.map(name => [name, process.env[name]] as const);
	beforeAll(() => {
		for (const [name] of ambient) delete process.env[name];
	});
	afterEach(() => kit.disposeSessions());
	afterAll(async () => {
		for (const [name, value] of ambient) if (value !== undefined) process.env[name] = value;
		await kit[Symbol.asyncDispose]();
	});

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
		{ lane: "generate_media.enabled=false", setting: false, toolNames: ["read", "generate_media"], active: false },
		{ lane: "an explicit, enabled request", setting: true, toolNames: ["read", "generate_media"], active: true },
	])("activates generate_media top-level under $lane: $active", async ({ setting, toolNames, active }) => {
		const settings = Settings.isolated(setting === undefined ? {} : { "generate_media.enabled": setting });
		const session = await start({ settings, toolNames });
		expect(session.getActiveToolNames().includes("generate_media")).toBe(active);
	});

	describe("across logins", () => {
		it.each([
			["as a top-level tool", ["read", "generate_media"]],
			["as a tool command", undefined],
		])("offers on-device speech without a login, then follows each login's shape %s", async (_as, toolNames) => {
			await using keyless = new LeanSessionKit("pi-generate-media-logins-");
			await using cloud = Bun.serve({
				port: 0,
				fetch(request) {
					const url = new URL(request.url);
					if (url.pathname !== "/v1/media/models") return Response.json({ data: [] });
					const kind = url.searchParams.get("kind") ?? "";
					const row = { id: `fal/${kind}`, name: kind, kind, category: kind, description: "" };
					return Response.json({ data: kind === "video" ? [row] : [], next_cursor: null });
				},
			});
			process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${cloud.port}`;
			try {
				const session = await keyless.start({
					rules: [],
					settings: Settings.isolated({ "generate_media.enabled": true }),
					toolNames,
					model: { ...getBundledModel("openai", "gpt-4o-mini") },
				});
				const { authStorage } = session.modelRegistry;
				const media = () =>
					toolNames
						? session.agent.state.tools.find(tool => tool.name === "generate_media")
						: session.getToolByName("generate_media");
				/** The tool once `ready` holds for it, as tool changes land in the background. */
				const until = async (ready: (tool: AgentTool | undefined) => boolean) => {
					const deadline = Date.now() + 5_000;
					while (!ready(media()) && Date.now() < deadline) await Bun.sleep(5); // real HTTP to the fake Cloud
					return media();
				};
				const keylessTool = media();
				expect(keylessTool?.description).toContain("on-device");
				expect(keylessTool?.description).not.toMatch(/image|video/);

				await authStorage.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
				const hosted = await until(tool => tool?.description.includes("video") === true);
				expect(hosted?.description).toContain("video");

				authStorage.keys.setRuntime("openai", "test-key");
				await authStorage.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-other" }]);
				const both = await until(tool => tool?.description.includes('op: "image"') === true);
				expect(both?.description).toContain('op: "image"');

				await authStorage.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-third" }]);
				await session.reconcileBuiltinTools();
				expect(media()).toBe(both);

				await authStorage.credentials.set("stencil", []);
				const loggedOut = await until(tool => tool?.description.includes("video") === false);
				expect(loggedOut?.description).toContain('op: "image"');
				expect(loggedOut?.description).toContain('op: "speech"');
			} finally {
				delete process.env.STENCIL_CLOUD_URL;
			}
		});
	});

	it("mounts generate_media as a command in a default session", async () => {
		const session = await start({ settings: Settings.isolated({ "generate_media.enabled": true }) });
		expect(session.getActiveToolNames()).not.toContain("generate_media");
		expect(commandNames(session)).toContain("generate_media");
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
			settings: Settings.isolated({ "generate_media.enabled": true }),
			toolNames: ["read", "generate_media"],
			customTools: [mcpTool],
		});
		expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["generate_media", mcpTool.name]));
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
