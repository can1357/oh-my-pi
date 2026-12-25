/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { nativeShell } from "../../../helpers/native-shell";
import { ExtensionDashboard } from "../../../../src/ui/overlays/panels/extensions-dashboard";
import { applyFileLinkSetting } from "../../../../src/utils/file-links";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import type { ExtensionDashboardRuntime } from "../../../../src/extensibility/inventory/extension-dashboard";
import type {
	MCPConnectionDisplay,
	MCPRuntimeSource,
	MCPServerDisplay,
} from "../../../../src/extensibility/inventory/mcp-runtime";
import type { Extension, ExtensionProvider } from "../../../../src/extensibility/inventory/types";
import { ExtensionDashboardModel } from "../../../../src/ui/overlays/panels/extensions-dashboard-model";
import { listRows } from "../../../../src/ui/styles/panels/extensions";
import { keyFromRaw } from "../harness";

// ─── Fixtures (the corpus builder's inventory) ──────────────────────────────

const src = (provider = "native", providerName = "OMP", level: "user" | "project" | "native" = "user") => ({
	provider,
	providerName,
	level,
});

const githubServer = {
	name: "github",
	command: "/usr/bin/github-mcp-server",
	args: ["stdio"],
	transport: "stdio",
	_source: {
		provider: "native",
		providerName: "OMP (User)",
		path: "/home/sf/.omp/agent/mcp.json",
		level: "user" as const,
	},
} satisfies MCPServerDisplay;

function mcpExt(state: Extension["state"] = "active", name = "github"): Extension {
	return {
		id: `mcp:${name}`,
		kind: "mcp",
		name,
		displayName: name,
		path: githubServer._source.path,
		source: { provider: "native", providerName: "OMP (User)", level: "user" },
		state,
		raw: { ...githubServer, name },
	};
}

function mcpSource(status: "connected" | "connecting" | "disconnected" = "connected", many = false): MCPRuntimeSource {
	const tools = [
		{
			name: "search_code",
			description: "Search code across GitHub repositories.\nSecond line of description.",
			inputSchema: {
				type: "object",
				required: ["query"],
				properties: {
					query: { type: "string", description: "Search query" },
					language: { type: "string" },
					page: { type: "number" },
					perPage: { type: "number" },
				},
			},
		},
		{
			name: "create_issue",
			title: "Create Issue",
			description: "Create a new issue in a repository.",
			inputSchema: {
				type: "object",
				required: ["title"],
				properties: { title: { type: "string", description: "Issue title" } },
			},
		},
		...(many
			? Array.from({ length: 12 }, (_, i) => ({
					name: `tool_${i}`,
					description: `Tool ${i}`,
					inputSchema: { type: "object", properties: {} },
				}))
			: []),
	];
	const prompts = many ? Array.from({ length: 7 }, (_, i) => ({ name: `prompt_${i}` })) : [];
	const conn = {
		name: "github",
		config: { command: "/usr/bin/github-mcp-server", args: ["stdio"], env: { A: "1", B: "2" } },
		serverInfo: {
			name: "github-mcp-server",
			title: "GitHub MCP Server",
			version: "0.19.0",
			description:
				"Access GitHub repositories, issues, and pull requests. This description is long enough to wrap over several lines when the inspector is narrow, and then some more words.",
			websiteUrl: "https://github.com/github/github-mcp-server",
		},
		tools,
		resources: Array.from({ length: many ? 9 : 1 }, (_, i) => ({ uri: `github://repo${i}`, name: `repo${i}` })),
		prompts,
		instructions: "Prefer search_code over cloning.",
	} as unknown as MCPConnectionDisplay;
	return {
		getConnectionStatus: () => status,
		getConnection: () => (status === "connected" ? conn : undefined),
		getTools: () =>
			tools.map(tool => ({ mcpServerName: "github", mcpToolName: tool.name, description: tool.description })),
		getServerResources: () => ({ resources: conn.resources ?? [], templates: [] }),
		getServerPrompts: () => prompts,
	};
}

function extensions(): Extension[] {
	const longDesc =
		"A very long description that goes on and on — 日本語のテキスト and emoji 🎉 — to exercise wrapping and truncation at narrow widths.";
	return [
		{
			id: "skill:alpha",
			kind: "skill",
			name: "alpha",
			displayName: "alpha",
			description: longDesc,
			path: "/home/u/.omp/skills/alpha/SKILL.md",
			source: src(),
			state: "active",
			raw: {
				content: `# Alpha\n\n- one\n- two\n1. first\n\`\`\`ts\ncode\n\`\`\`\n${"line\n".repeat(40)}`,
				frontmatter: { globs: ["src/**/*.ts"], alwaysApply: true },
			},
		},
		{
			id: "skill:beta",
			kind: "skill",
			name: "beta",
			displayName: "béta ünïcode 名前",
			path: "/home/u/.omp/skills/beta/SKILL.md",
			source: src("claude", "Claude Code", "project"),
			state: "disabled",
			disabledReason: "item-disabled",
			raw: { content: "", frontmatter: { hide: true } },
		},
		{
			id: "rule:dirty",
			kind: "rule",
			name: "dirty",
			displayName: "dirty",
			path: "/tmp/dirty.md",
			trigger: "src/**/*.ts\nextra",
			source: src("native", "Native", "native"),
			state: "active",
			raw: {
				content: "rule body",
				condition: ["a", "b", "c", "d", "e", "f"],
				globs: ["*.ts", "*.tsx"],
				scope: ["x"],
				alwaysApply: false,
			},
		},
		{
			id: "slash-command:deploy",
			kind: "slash-command",
			name: "deploy",
			displayName: "deploy",
			description: "Deploy things",
			path: "/home/u/.omp/commands/deploy.md",
			source: src("claude", "Claude Code"),
			state: "active",
			raw: { content: "---\nargument-hint: <env>\n---\nDeploy $ARGUMENTS now" },
		},
		{
			id: "tool:gmail_send",
			kind: "tool",
			name: "gmail_send",
			displayName: "gmail_send",
			description: "gmail_send custom tool",
			path: "/home/u/.omp/tools/gmail_send.ts",
			source: src(),
			state: "active",
			raw: { name: "gmail_send", path: "/home/u/.omp/tools/gmail_send.ts" },
		},
		{
			id: "hook:pre",
			kind: "hook",
			name: "pre",
			displayName: "pre",
			path: "/home/u/.omp/hooks/pre.ts",
			source: src(),
			state: "shadowed",
			shadowedBy: "claude",
			raw: { type: "pre", tool: "bash" },
		},
		{
			id: "prompt:p",
			kind: "prompt",
			name: "p",
			displayName: "p",
			description: "a prompt",
			path: "/home/u/.omp/prompts/p.md",
			source: src(),
			state: "active",
			raw: { content: "prompt text\n\tindented" },
		},
		{
			id: "context-file:agents",
			kind: "context-file",
			name: "AGENTS.md",
			displayName: "AGENTS.md",
			path: "/home/u/AGENTS.md",
			source: src(),
			state: "active",
			raw: { content: "# Agents\ncontext" },
		},
		{
			id: "instruction:i",
			kind: "instruction",
			name: "i",
			displayName: "i",
			path: "/home/u/.github/i.instructions.md",
			source: src(),
			state: "active",
			raw: { content: "do this", applyTo: "**/*.py" },
		},
		{
			id: "extension-module:m",
			kind: "extension-module",
			name: "m",
			displayName: "module m",
			path: "/home/u/.omp/extensions/m",
			trigger: "on load",
			source: src(),
			state: "active",
			raw: {},
		},
		mcpExt(),
		{ ...mcpExt("shadowed"), shadowedBy: "claude", path: "/home/u/.claude/mcp.json" },
	];
}

function providers(): ExtensionProvider[] {
	return [
		{ id: "native", displayName: "OMP", enabled: true },
		{ id: "claude", displayName: "Claude Code", enabled: false },
	];
}

// ─── Dashboard ──────────────────────────────────────────────────────────────

function runtime(all: () => Extension[]): ExtensionDashboardRuntime {
	const disabled: string[] = [];
	const provs = providers();
	return {
		getDisabledExtensions: () => disabled,
		setExtensionDisabled: (id, off) => {
			const at = disabled.indexOf(id);
			if (off && at === -1) disabled.push(id);
			else if (!off && at !== -1) disabled.splice(at, 1);
		},
		getToggleBlocks: () => ({ ids: new Map() }),
		getProviders: () => provs,
		loadExtensions: async ids =>
			all().map(ext =>
				ids.includes(ext.id) ? { ...ext, state: "disabled", disabledReason: "item-disabled" } : ext,
			),
		toggleProvider: id => {
			const provider = provs.find(entry => entry.id === id)!;
			provider.enabled = !provider.enabled;
			return provider.enabled;
		},
		persistMcpToggle: async () => {},
		applyMcpToggle: async () => {},
		subscribeMcpChanges: () => [],
		mcpSource: mcpSource(),
	};
}

async function searchDashboard(all = extensions()) {
	const ids = ["skill:alpha", "skill:beta", "rule:dirty", "slash-command:deploy"];
	const inventory = all.filter(ext => ids.includes(ext.id));
	const env = corpusEnvironment("dark");
	const model = await ExtensionDashboardModel.create({
		runtime: runtime(() => inventory),
		terminal: { theme: env.theme, size: () => ({ columns: 120, rows: 30 }) },
	});
	return {
		model,
		press(raw: string) {
			for (const char of raw) {
				const key = keyFromRaw(char);
				model.key(key.id, key.text);
			}
		},
		listText: () =>
			listRows(model.list, 60, env.theme())
				.map(line => Bun.stripANSI(line).trim())
				.join("\n"),
	};
}

it("opens the displayed skill path literally, including URI delimiters and percent escapes", async () => {
	const filePath = path.resolve("/tmp/C#/intro%20text/what now?/SKILL.md");
	const { model, press } = await searchDashboard([{ ...extensions()[0]!, path: filePath }]);
	try {
		await using ui = await nativeShell();
		applyFileLinkSetting({});
		press("alpha");
		ui.shell.overlays.show(() => <ExtensionDashboard model={model} />);
		const items = ui.node("kv", "facts").p.items as { v: string | { t: string; href?: string }[] }[];
		const spans = items.flatMap(item => (typeof item.v === "string" ? [] : item.v));
		const link = spans.find(span => span.t === filePath);
		expect(fileURLToPath(link!.href!)).toBe(filePath);
	} finally {
		applyFileLinkSetting();
		model.dispose();
	}
});

it.each(["before", "after"])("restores ALL when search is cleared %s the toggle reload", async timing => {
	const { model, press, listText } = await searchDashboard();
	try {
		press("alpha");
		expect(listText()).not.toContain("béta");
		press(" ");
		// The fixture's async load is already resolved, so its reload runs by the next microtask.
		if (timing === "after") await Promise.resolve();
		expect(model.list.selectedSwitch()).toEqual({ on: false });
		expect(listText()).not.toContain("béta");

		press("\x7f".repeat(5));
		const text = listText();
		expect(text).toStartWith("Search:\n");
		expect(text).toContain("Skills (2)");
		expect(text).toContain("alpha");
		expect(text).toContain("béta");
		expect(text).toContain("dirty");
	} finally {
		model.dispose();
	}
});

it("restores the provider's master switch and items after tabbing with an active search", async () => {
	const { model, press, listText } = await searchDashboard();
	try {
		press("deploy\t");
		expect(listText()).toMatch(/\n[^\n]*\bdeploy\b/);
		expect(listText()).not.toContain("béta");
		expect(listText()).not.toContain("Master Switch");

		press("\x7f".repeat(6));
		const text = listText();
		expect(text).toStartWith("Search:\n");
		expect(text).toContain("Enable Claude Code");
		expect(text).toContain("deploy");
		expect(text).toContain("béta");
		expect(text).not.toContain("alpha");
	} finally {
		model.dispose();
	}
});
