import { describe, expect, it } from "bun:test";
import * as vm from "node:vm";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { type DownloadActivity, onDownloadActivity } from "@oh-my-pi/pi-coding-agent/downloads/activity";
import { SkillDescriptionStore } from "@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import {
	EVAL_MCP_BRIDGE_NAME,
	MCPEvalNamespaceCatalog,
	mcpNamespaceValue,
} from "@oh-my-pi/pi-coding-agent/mcp/eval-namespaces";
import { planMCPNamespaces } from "@oh-my-pi/pi-coding-agent/mcp/namespaces";
import { getEvalDocTopics } from "@oh-my-pi/pi-coding-agent/tools/eval-doc-topics";
import { createMCPToolName } from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import { TempDir } from "@oh-my-pi/pi-utils";

function mcpTool(server: string, tool: string, description = `${tool} on ${server}`): AgentTool {
	// A registry entry carries its MCP route beside the AgentTool fields.
	const entry = {
		name: createMCPToolName(server, tool),
		label: `${server}/${tool}`,
		description,
		parameters: type({ "query?": "string" }),
		mcpServerName: server,
		mcpToolName: tool,
		async execute() {
			return { content: [] };
		},
	};
	return entry;
}

describe("planMCPNamespaces naming", () => {
	it("names namespaces after the minted server half, avoiding globals either kernel already binds", () => {
		const namespaces = planMCPNamespaces(
			[
				mcpTool("github", "github_search"),
				mcpTool("github", "import"),
				mcpTool("fetch", "get"),
				mcpTool("browser", "open"),
				mcpTool("media", "search"),
				mcpTool("123", "ping"),
				mcpTool("linear", "list"),
				mcpTool("foo.bar", "a"),
				mcpTool("foo_bar", "b"),
			],
			{ taken: new Set(["linear"]), groupAbove: 0 },
		).namespaces;
		expect(
			namespaces.map(namespace => ({
				name: namespace.name,
				servers: namespace.servers,
				methods: namespace.methods.map(method => `${method.name}→${method.tool.name}`),
			})),
		).toEqual([
			{ name: "mcp_123", servers: ["123"], methods: ["ping→mcp__123_ping"] },
			{ name: "browser_mcp", servers: ["browser"], methods: ["open→mcp__browser_open"] },
			{ name: "fetch_mcp", servers: ["fetch"], methods: ["get→mcp__fetch_get"] },
			{ name: "foo_bar", servers: ["foo.bar", "foo_bar"], methods: ["a→mcp__foo_bar_a", "b→mcp__foo_bar_b"] },
			{ name: "github", servers: ["github"], methods: ["import_→mcp__github_import", "search→mcp__github_search"] },
			{ name: "linear_mcp", servers: ["linear"], methods: ["list→mcp__linear_list"] },
			{ name: "media_mcp", servers: ["media"], methods: ["search→mcp__media_search"] },
		]);
	});
});

describe("MCPEvalNamespaceCatalog", () => {
	it("lists a namespace without a hint until generated, then reuses the cached hint", async () => {
		using temp = TempDir.createSync("mcp-eval-ns-");
		const store = SkillDescriptionStore.open(temp.join("hints.db"));
		try {
			const requests: string[] = [];
			const compress = {
				modelKey: () => "test/fast",
				compress: async (_name: string, _description: string, request: string) => {
					requests.push(request);
					return "GitHub issues and pull requests";
				},
			};
			const tools = [mcpTool("github", "search_issues", "Search issues by query.")];
			const first = new MCPEvalNamespaceCatalog({ store, compress });
			expect(first.preludes(tools, { taken: new Set(), groupAbove: 0 }).map(prelude => prelude.summary)).toEqual([
				"",
			]);
			await first.waitForPending();
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("search_issues: Search issues by query.");
			// The session that asked keeps its rendered (empty) hint; the next one gets the answer.
			expect(first.preludes(tools, { taken: new Set(), groupAbove: 0 })[0].summary).toBe("");
			const second = new MCPEvalNamespaceCatalog({ store, compress });
			expect(second.preludes(tools, { taken: new Set(), groupAbove: 0 })[0].summary).toBe(
				"GitHub issues and pull requests",
			);
			// A changed function listing is a new request.
			const changed = [...tools, mcpTool("github", "create_issue", "Open an issue.")];
			expect(second.preludes(changed, { taken: new Set(), groupAbove: 0 })[0].summary).toBe("");
		} finally {
			await store.close();
		}
	});

	it("names the MCP server, not its namespace, in the activity shown while a hint is generated", async () => {
		using temp = TempDir.createSync("mcp-eval-ns-");
		const store = SkillDescriptionStore.open(temp.join("hints.db"));
		const seen: DownloadActivity[] = [];
		const stop = onDownloadActivity(activity => seen.push(activity));
		try {
			const catalog = new MCPEvalNamespaceCatalog({
				store,
				compress: { modelKey: () => "test/fast", compress: async () => "Fetch web pages by URL" },
			});
			expect(catalog.preludes([mcpTool("fetch", "get")], { taken: new Set(), groupAbove: 0 })[0].name).toBe(
				"fetch_mcp",
			);
			await catalog.waitForPending();

			expect(seen.map(activity => [activity.label, activity.state])).toEqual([
				["Optimizing MCP: fetch", "running"],
				["Optimizing MCP: fetch", "done"],
			]);
		} finally {
			stop();
			await store.close();
		}
	});

	it("installs methods that send their tool and arguments to the __mcp__ bridge op", async () => {
		const [prelude] = new MCPEvalNamespaceCatalog().preludes([mcpTool("github", "search_issues")], {
			taken: new Set(),
			groupAbove: 0,
		});
		const calls: Array<[string, unknown]> = [];
		const context = vm.createContext({
			__omp_call_tool__: async (name: string, args: unknown) => {
				calls.push([name, args]);
				return "ok";
			},
		});
		vm.runInContext(prelude.javascript, context);
		expect(await vm.runInContext("github.search_issues({ query: 'x' })", context)).toBe("ok");
		expect(calls).toEqual([
			[
				EVAL_MCP_BRIDGE_NAME,
				{ tool: "mcp__github_search_issues", label: "github.search_issues", args: { query: "x" } },
			],
		]);
	});
});

describe("grouped MCP namespaces", () => {
	const grouped = [
		...["get_user", "list_users", "import"].map(tool => mcpTool("admin", `auth_${tool}`)),
		...["start", "status", "logs"].map(tool => mcpTool("admin", `build_${tool}`)),
		mcpTool("admin", "ping"),
	];

	it("splits a server above the threshold into prefix groups with escaped member names", () => {
		const [namespace] = planMCPNamespaces(grouped, { taken: new Set(), groupAbove: 3 }).namespaces;
		expect({
			methods: namespace.methods.map(method => method.name),
			groups: namespace.groups.map(group => [group.name, group.methods.map(method => method.name)]),
		}).toEqual({
			methods: ["ping"],
			groups: [
				["auth", ["get_user", "import_", "list_users"]],
				["build", ["logs", "start", "status"]],
			],
		});
	});

	it("installs group methods that send qualified labels to the __mcp__ bridge op", async () => {
		const [prelude] = new MCPEvalNamespaceCatalog().preludes(grouped, { taken: new Set(), groupAbove: 3 });
		const calls: Array<[string, unknown]> = [];
		const context = vm.createContext({
			__omp_call_tool__: async (name: string, args: unknown) => {
				calls.push([name, args]);
				return "ok";
			},
		});
		vm.runInContext(prelude.javascript, context);
		expect(await vm.runInContext("admin.auth.get_user({ query: 'x' })", context)).toBe("ok");
		expect(calls).toEqual([
			[
				EVAL_MCP_BRIDGE_NAME,
				{ tool: "mcp__admin_auth_get_user", label: "admin.auth.get_user", args: { query: "x" } },
			],
		]);
	});

	it("serves an index topic and one topic per group", () => {
		const preludes = new MCPEvalNamespaceCatalog().preludes(grouped, { taken: new Set(), groupAbove: 3 });
		const topics = getEvalDocTopics({ preludes });
		expect(topics.admin).toContain("help://eval/admin.auth");
		expect(topics.admin).toContain("## admin.ping");
		expect(topics.admin).not.toContain("## admin.auth.get_user");
		expect(topics["admin.auth"]).toContain("## admin.auth.get_user (`mcp__admin_auth_get_user`)");
		expect(topics["admin.auth"]).not.toContain("admin.build.start");
		expect(topics["admin.build"]).toContain("## admin.build.start");
	});

	it("serves no extra topics for a flat namespace", () => {
		const preludes = new MCPEvalNamespaceCatalog().preludes(grouped, { taken: new Set(), groupAbove: 0 });
		const topics = getEvalDocTopics({ preludes });
		expect(Object.keys(topics).filter(topic => topic.startsWith("admin"))).toEqual(["admin"]);
	});
});

describe("mcpNamespaceValue", () => {
	const localOptions = (dir: string) => ({ getArtifactsDir: () => dir, getSessionId: () => "session" });
	const value = (result: Parameters<typeof mcpNamespaceValue>[1], local = localOptions("/tmp")) =>
		mcpNamespaceValue("github.shot", result, local);

	it("preserves raw text alongside structured data, leaving single-kind results bare", async () => {
		const text = (text: string) => ({ type: "text" as const, text });
		const structured = { hits: 2 };
		expect(await value({ content: [text("plain")] })).toBe("plain");
		expect(
			await value({ content: [text('{"hits":2}')], details: { rawContent: [], structuredContent: structured } }),
		).toEqual(structured);
		// Eval only treats record-shaped structuredContent as a bare value; text wins otherwise.
		expect(await value({ content: [text("done")], details: { structuredContent: null } })).toBe("done");
		expect(await value({ content: [text("done")], details: { structuredContent: [7, 9] } })).toBe("done");
		const rawContent = [text("Player:4: local speed = 16"), text("Camera:9: local speed = 8")];
		expect(
			await value({
				content: [text("model-facing summary")],
				details: { rawContent, structuredContent: structured },
			}),
		).toEqual({
			text: rawContent.map(block => block.text).join("\n\n"),
			structured,
		});
	});

	it("saves images and binary resources under local:// and maps resource links", async () => {
		using temp = TempDir.createSync("mcp-eval-ns-local-");
		const local = localOptions(temp.path());
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
		const value = await mcpNamespaceValue(
			"github.shot",
			{
				content: [{ type: "text", text: "rendered for the model" }],
				details: {
					rawContent: [
						{ type: "text", text: "caption" },
						{ type: "image", data: png, mimeType: "image/png" },
						{ type: "resource", resource: { uri: "repo://readme", mimeType: "text/markdown", text: "# Hi" } },
						{ type: "resource", resource: { uri: "repo://logo", mimeType: "application/pdf", blob: png } },
						{ type: "resource_link", uri: "repo://issues/1", name: "Issue 1", mimeType: "application/json" },
					],
				},
			},
			local,
		);
		if (
			value === null ||
			typeof value !== "object" ||
			Array.isArray(value) ||
			!("images" in value) ||
			!Array.isArray(value.images) ||
			!("resources" in value) ||
			!Array.isArray(value.resources)
		) {
			throw new Error(`expected a media result, got ${JSON.stringify(value)}`);
		}
		expect(value.text).toBe("caption");
		expect(value.images).toEqual([expect.stringMatching(/^local:\/\/mcp\/github\.shot-[0-9a-f]+\.png$/)]);
		expect([...(await Bun.file(resolveLocalUrlToPath(value.images[0], local)).bytes())]).toEqual([
			0x89, 0x50, 0x4e, 0x47,
		]);
		const [readme, logo, link] = value.resources;
		expect(readme).toEqual({ uri: "repo://readme", mimeType: "text/markdown", text: "# Hi" });
		expect(logo).toEqual({ uri: "repo://logo", mimeType: "application/pdf", path: expect.stringMatching(/\.pdf$/) });
		expect(await Bun.file(resolveLocalUrlToPath(logo.path ?? "", local)).exists()).toBe(true);
		expect(link).toEqual({ uri: "repo://issues/1", name: "Issue 1", mimeType: "application/json" });
	});

	it("throws the tool's error text", async () => {
		await expect(
			mcpNamespaceValue(
				"github.search",
				{ content: [{ type: "text", text: "Error: rate limited" }], details: { isError: true }, isError: true },
				localOptions("/tmp"),
			),
		).rejects.toThrow("Error: rate limited");
	});
});
