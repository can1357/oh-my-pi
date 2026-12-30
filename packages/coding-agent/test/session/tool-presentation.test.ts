import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { partitionToolPresentation } from "@oh-my-pi/pi-coding-agent/session/tool-presentation";

function tool(name: string, loadMode: "essential" | "discoverable" = "discoverable"): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({}),
		loadMode,
		execute: async () => ({ content: [] }),
	} as unknown as AgentTool;
}

function mcpTool(server: string, toolName: string): AgentTool {
	const entry = tool(`mcp__${server}_${toolName}`, "discoverable");
	Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
	return entry;
}

const selectedOf = (tools: readonly AgentTool[]) => tools.map(tool => ({ name: tool.name, tool }));

const defaults = {
	commandTransportConfigured: false,
	commandTransportAvailable: false,
	evalSelected: false,
	exclusiveEvalNamespaces: false,
	mcpNamespaceThreshold: 0,
	codemodeOnly: false,
	planModeEnabled: false,
	isPresentationPinned: () => false,
};

describe("partitionToolPresentation", () => {
	it("mounts discoverable tools only while the effective transport is active", () => {
		const selected = selectedOf([tool("read"), tool("bash", "essential"), tool("glob")]);
		const withTransport = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
		});
		expect(withTransport.commandTransportActive).toBe(true);
		// `read` is not a mountable command name; `glob` is.
		expect([...withTransport.mounted]).toEqual(["glob"]);
		expect(withTransport.topLevel).toEqual(["read", "bash"]);
		expect(withTransport.transportDemoted.size).toBe(0);

		const withoutTransport = partitionToolPresentation(selected, defaults);
		expect(withoutTransport.commandTransportActive).toBe(false);
		expect(withoutTransport.mounted.size).toBe(0);
		expect(withoutTransport.topLevel).toEqual(["read", "bash", "glob"]);
		// No command host at all: nothing can mount or be demoted.
		expect(withoutTransport.transportDemoted.size).toBe(0);

		// A command host exists but `bash` is not selected: mountable names present top-level
		// and are reported as transport-demoted.
		const noBash = partitionToolPresentation(selectedOf([tool("read"), tool("glob")]), {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
		});
		expect(noBash.commandTransportActive).toBe(false);
		expect(noBash.topLevel).toEqual(["read", "glob"]);
		expect([...noBash.transportDemoted]).toEqual(["glob"]);
	});

	it("demotes mountable tools when tool commands are configured but the native host is unavailable", () => {
		const selected = selectedOf([tool("read"), tool("glob")]);
		const partition = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
		});
		expect(partition.commandTransportActive).toBe(false);
		expect(partition.mounted.size).toBe(0);
		expect(partition.topLevel).toEqual(["read", "glob"]);
		expect([...partition.transportDemoted]).toEqual(["glob"]);
	});

	it("treats a hidden bash as no transport, even when the command host is available", () => {
		const selected = selectedOf([
			tool("codemode", "essential"),
			tool("bash", "essential"),
			tool("read"),
			tool("glob"),
		]);
		const partition = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
			codemodeOnly: true,
		});
		expect(partition.hidden.has("bash")).toBe(true);
		expect(partition.commandTransportActive).toBe(false);
		expect(partition.mounted.size).toBe(0);
		expect(partition.topLevel).toEqual(["codemode"]);
		// Hidden tools stay in the enabled capability set; only presentation drops them.
		expect([...partition.hidden].sort()).toEqual(["bash", "glob", "read"]);
		expect(partition.transportDemoted.size).toBe(0);
	});

	it("binds exclusive eval MCP tools off both surfaces while threshold-namespaced ones still mount", () => {
		const selected = selectedOf([
			tool("eval", "essential"),
			tool("bash", "essential"),
			mcpTool("small", "a"),
			mcpTool("small", "b"),
			mcpTool("big", "one"),
			mcpTool("big", "two"),
			mcpTool("big", "three"),
		]);
		const exclusive = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
			evalSelected: true,
			exclusiveEvalNamespaces: true,
		});
		expect([...exclusive.evalBound].sort()).toEqual([
			"mcp__big_one",
			"mcp__big_three",
			"mcp__big_two",
			"mcp__small_a",
			"mcp__small_b",
		]);
		expect(exclusive.mounted.size).toBe(0);
		expect(exclusive.topLevel).toEqual(["eval", "bash"]);

		const autoNamespaced = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
			evalSelected: true,
			exclusiveEvalNamespaces: false,
			mcpNamespaceThreshold: 2,
		});
		expect([...autoNamespaced.evalBound].sort()).toEqual(["mcp__big_one", "mcp__big_three", "mcp__big_two"]);
		// Threshold-namespaced tools still mount as their server's command and leave top-level.
		expect([...autoNamespaced.mounted].sort()).toEqual([
			"mcp__big_one",
			"mcp__big_three",
			"mcp__big_two",
			"mcp__small_a",
			"mcp__small_b",
		]);
		expect(autoNamespaced.topLevel).toEqual(["eval", "bash"]);
	});

	it("keeps pinned tools top-level and reports them as neither mounted nor demoted", () => {
		const selected = selectedOf([tool("bash", "essential"), tool("read")]);
		const partition = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
			isPresentationPinned: name => name === "read",
		});
		expect(partition.mounted.size).toBe(0);
		expect(partition.transportDemoted.size).toBe(0);
		expect(partition.topLevel).toEqual(["bash", "read"]);
	});

	it("keeps write and edit top-level while planning under codemode: only", () => {
		const selected = selectedOf([
			tool("codemode", "essential"),
			tool("read"),
			tool("write"),
			tool("edit"),
			tool("bash", "essential"),
		]);
		const planning = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
			codemodeOnly: true,
			planModeEnabled: true,
		});
		// `bash` is hidden under `only`, so the transport is inactive; while planning, `write`
		// and `edit` are unhidden and present top-level.
		expect(planning.commandTransportActive).toBe(false);
		expect(planning.topLevel).toEqual(["codemode", "write", "edit"]);
		expect(planning.hidden.has("edit")).toBe(false);
		expect(planning.hidden.has("write")).toBe(false);
		expect(planning.mounted.size).toBe(0);
		const afterExit = partitionToolPresentation(selected, {
			...defaults,
			commandTransportConfigured: true,
			commandTransportAvailable: true,
			codemodeOnly: true,
			planModeEnabled: false,
		});
		expect(afterExit.topLevel).toEqual(["codemode"]);
		expect([...afterExit.hidden].sort()).toEqual(["bash", "edit", "read", "write"]);
		expect(afterExit.mounted.size).toBe(0);
	});
});
