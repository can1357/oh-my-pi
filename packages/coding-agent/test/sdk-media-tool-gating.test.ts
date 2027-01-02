import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgMediaEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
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

describe("media prelude and explicit tool lists", () => {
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

	const mediaPrelude = (session: AgentSession) => session.getEvalPreludes().find(prelude => prelude.name === "media");

	it("offers the media prelude by default, never as a tool or command, and follows its setting", async () => {
		const settings = Settings.isolated();
		const session = await start({ settings });
		expect(mediaPrelude(session)).toBeDefined();
		expect(session.getAllToolNames()).not.toContain("generate_media");
		expect(commandNames(session)).not.toContain("generate_media");
		cfgMediaEnabled.override(settings, false);
		expect(mediaPrelude(session)).toBeUndefined();
	});

	it("keeps the media guide out of the prompt, which names only its help topic", async () => {
		const session = await start();
		const description = session.agent.state.tools.find(tool => tool.name === "eval")?.description;
		expect(description).toContain("help://eval/media");
		expect(description).not.toContain("media.speech.speak(");
		expect(mediaPrelude(session)?.documentation).toContain("help://eval/media.speech");
		const read = session.getToolByName("read");
		if (!read) throw new Error("Expected read tool");
		const guide = await read.execute("speech-guide", { path: "help://eval/media.speech" });
		const text = guide.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("media.speech.speak(");
		expect(text).not.toContain("media.speech.convert(");
	});

	it.each([[["read"]], [[]]])("offers no media generation when the tool list %j omits eval", async toolNames => {
		expect(mediaPrelude(await start({ toolNames }))).toBeUndefined();
	});

	it("offers on-device speech without a login, then follows each login", async () => {
		await using keyless = new LeanSessionKit("pi-media-logins-");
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
				settings: Settings.isolated(),
				model: { ...getBundledModel("openai", "gpt-4o-mini") },
			});
			const { authStorage } = session.modelRegistry;
			const guide = () => mediaPrelude(session)?.documentation ?? "";
			expect(guide()).toContain("media.speech");
			expect(guide()).not.toMatch(/media\.(image|job)/);

			await authStorage.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
			const deadline = Date.now() + 5_000;
			while (!guide().includes("video") && Date.now() < deadline) await Bun.sleep(5); // real HTTP to the fake Cloud
			expect(guide()).toContain("media.job");
			expect(mediaPrelude(session)?.topics?.video).toContain("media.video.edit(");

			authStorage.keys.setRuntime("openai", "test-key");
			expect(guide()).toContain("media.image");

			await authStorage.credentials.set("stencil", []);
			expect(guide()).not.toContain("media.job");
			expect(mediaPrelude(session)?.topics?.video).toBeUndefined();
			expect(guide()).toContain("media.image");
			expect(guide()).toContain("media.speech");
		} finally {
			delete process.env.STENCIL_CLOUD_URL;
		}
	});

	it("refreshes hosted kinds for the account a switch signs in to, mid-lookup included", async () => {
		await using accounts = new LeanSessionKit("pi-media-accounts-");
		const asked: string[] = [];
		let served = 0;
		let hold: Promise<void> | undefined;
		let release = (): void => {};
		await using cloud = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname !== "/v1/media/models") return Response.json({ data: [] });
				const login = request.headers.get("authorization")?.split(" ").at(-1) ?? "";
				asked.push(login);
				await hold;
				const kind = url.searchParams.get("kind") ?? "";
				const row = { id: `fal/${kind}`, name: kind, kind, category: kind, description: "" };
				served++;
				return Response.json({
					data: login === "test-account-a" && kind === "video" ? [row] : [],
					next_cursor: null,
				});
			},
		});
		process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${cloud.port}`;
		try {
			const { authStorage } = accounts;
			await authStorage.credentials.set("stencil", [{ type: "api_key", key: "test-account-a" }]);
			// The first account's lookup is sent, then held unanswered while the account changes.
			hold = new Promise<void>(resolve => {
				release = resolve;
			});
			const session = await accounts.start({
				rules: [],
				settings: Settings.isolated(),
				model: { ...getBundledModel("openai", "gpt-4o-mini") },
			});
			const guide = () => mediaPrelude(session)?.documentation ?? "";
			const until = async (settled: () => boolean) => {
				const deadline = Date.now() + 3_000;
				while (!settled() && Date.now() < deadline) await Bun.sleep(5); // real HTTP to the fake Cloud
				return settled();
			};
			expect(await until(() => asked.length > 0)).toBe(true);

			await authStorage.credentials.set("stencil", [{ type: "api_key", key: "test-account-b" }]);
			// The new account asks for itself instead of waiting on the old account's answer.
			expect(await until(() => asked.includes("test-account-b"))).toBe(true);
			hold = undefined;
			release();
			expect(await until(() => served >= 12)).toBe(true);
			await Bun.sleep(50); // both accounts' answers have landed
			expect(guide()).not.toContain("media.job");
			expect(mediaPrelude(session)?.topics?.video).toBeUndefined();

			const before = asked.length;
			await authStorage.credentials.set("stencil", [{ type: "api_key", key: "test-account-a" }]);
			// Switching back asks again inside the ten-minute window, and asks as the first account.
			expect(await until(() => asked.length > before && guide().includes("media.job"))).toBe(true);
			expect(asked.slice(before)).toContain("test-account-a");
			expect(mediaPrelude(session)?.topics?.video).toContain("media.video.edit(");
		} finally {
			delete process.env.STENCIL_CLOUD_URL;
		}
	}, 15_000);

	it("keeps each session's hosted kinds to its own Stencil account", async () => {
		await using switching = new LeanSessionKit("pi-media-switching-");
		await using steady = new LeanSessionKit("pi-media-steady-");
		await using cloud = Bun.serve({
			port: 0,
			fetch(request) {
				const url = new URL(request.url);
				if (url.pathname !== "/v1/media/models") return Response.json({ data: [] });
				const login = request.headers.get("authorization")?.split(" ").at(-1) ?? "";
				const kind = url.searchParams.get("kind") ?? "";
				const row = { id: `fal/${kind}`, name: kind, kind, category: kind, description: "" };
				return Response.json({
					data: login === "test-account-a" && kind === "video" ? [row] : [],
					next_cursor: null,
				});
			},
		});
		process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${cloud.port}`;
		try {
			const start = (kit: LeanSessionKit) =>
				kit.start({
					rules: [],
					settings: Settings.isolated(),
					model: { ...getBundledModel("openai", "gpt-4o-mini") },
				});
			await switching.authStorage.credentials.set("stencil", [{ type: "api_key", key: "test-account-a" }]);
			await steady.authStorage.credentials.set("stencil", [{ type: "api_key", key: "test-account-a" }]);
			const first = await start(switching);
			const second = await start(steady);
			const guide = (session: AgentSession) => mediaPrelude(session)?.documentation ?? "";
			const until = async (settled: () => boolean) => {
				const deadline = Date.now() + 3_000;
				while (!settled() && Date.now() < deadline) await Bun.sleep(5); // real HTTP to the fake Cloud
				return settled();
			};
			expect(await until(() => guide(first).includes("media.job") && guide(second).includes("media.job"))).toBe(
				true,
			);

			// One session signs in to an account without media; the other session's guide is untouched.
			await switching.authStorage.credentials.set("stencil", [{ type: "api_key", key: "test-account-b" }]);
			expect(await until(() => !guide(first).includes("media.job"))).toBe(true);
			expect(guide(second)).toContain("media.job");
			expect(mediaPrelude(second)?.topics?.video).toContain("media.video.edit(");
		} finally {
			delete process.env.STENCIL_CLOUD_URL;
		}
	}, 15_000);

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
			toolNames: ["read"],
			customTools: [mcpTool],
		});
		expect(session.getActiveToolNames()).toContain(mcpTool.name);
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
