import { describe, expect, it } from "bun:test";
import {
	canonicalMCPToolNameCandidates,
	createMCPToolName,
	resolveMCPToolAlias,
} from "@oh-my-pi/pi-coding-agent/mcp/tool-bridge";
import {
	resolveMountedToolCommandExecutable,
	type ToolCommandState,
} from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools/index";

const long = "a_very_long_tool_name_that_definitely_overflows_the_sixty_four_char_cap";

// Models can emit Claude Code's doubled separator instead of the registry's canonical spelling.
describe("canonicalMCPToolNameCandidates", () => {
	it.each([
		["seedpatch-client", "bank", "seedpatch-client__bank"],
		["seedpatch-client", "bank", "seedpatch-client_bank"],
		["osrs-wiki", "search_cache", "osrs_wiki__search_cache"],
		["context7", "resolve-library-id", "context7__resolve_library_id"],
		["MaaS Slack 7", "send", "MaaS Slack 7__send"],
		["puppeteer", "puppeteer_screenshot", "puppeteer__puppeteer_screenshot"],
		["foo__bar", "foo_bar_baz", "foo__bar__foo_bar_baz"],
		["srv", long, `srv__${long}`],
		["seedpatch-client", long, `seedpatch-client_${long}`],
		["...", "bank", "...__bank"],
	])("recovers %s / %s from %s", (server, tool, emitted) => {
		expect(canonicalMCPToolNameCandidates(`mcp__${emitted}`)).toContain(createMCPToolName(server, tool));
	});

	it("ranks the obvious boundary first", () => {
		expect(canonicalMCPToolNameCandidates("mcp__seedpatch-client__bank")[0]).toBe("mcp__seedpatch_client_bank");
	});

	it.each(["read", "mcp__", "mcp____", "mcp__seedpatch_client_bank"])("offers no aliases for %s", name => {
		expect(canonicalMCPToolNameCandidates(name)).toEqual([]);
	});

	it("does not mint placeholder halves from absent input", () => {
		expect(canonicalMCPToolNameCandidates("mcp____bank")).not.toContain("mcp__server_bank");
		expect(canonicalMCPToolNameCandidates("mcp__srv__")).not.toContain("mcp__srv_tool");
	});

	it("keeps servers with colliding prefixes distinct", () => {
		const short = createMCPToolName("atlassian", "get_issue");
		const colon = createMCPToolName("atlassian:atlassian", "get_issue");
		const candidates = canonicalMCPToolNameCandidates("mcp__atlassian__get_issue");
		expect(candidates).toContain(short);
		expect(candidates).not.toContain(colon);
		expect(canonicalMCPToolNameCandidates("mcp__atlassian:atlassian__get_issue")).toContain(colon);
	});
});

/** Minimal state exposing the fields the mounted resolver reads. */
function toolCommandStateWith(options: { mounted?: string[]; active?: string[] }): ToolCommandState {
	const mounted = options.mounted ?? [];
	const active = options.active ?? [];
	const tools = new Map<string, Tool>();
	for (const name of [...mounted, ...active]) tools.set(name, { name } as Tool);
	return {
		tools,
		mountedNames: new Set(mounted),
		builtInNames: new Set(),
		isActive: name => active.includes(name),
	};
}

describe("resolveMountedToolCommandExecutable", () => {
	it("resolves mounted tools only, never the active set", () => {
		const bank = createMCPToolName("seedpatch-client", "bank");
		const state = toolCommandStateWith({ mounted: ["github"], active: [bank] });

		expect(resolveMountedToolCommandExecutable(state, "github")?.name).toBe("github");
		expect(resolveMountedToolCommandExecutable(state, bank)).toBeUndefined();
	});
});

describe("resolveMCPToolAlias", () => {
	const bank = createMCPToolName("seedpatch-client", "bank");
	/** Lookup over one explicit name set — the shape every caller passes. */
	const over =
		(names: readonly string[]) =>
		(candidate: string): { name: string } | undefined =>
			names.includes(candidate) ? { name: candidate } : undefined;
	// What the isolated auto-learn capture agent advertises.
	const captureTools = ["autolearn_learn", "autolearn_manage_skill"];

	it("resolves only through the lookup it is given", () => {
		expect(resolveMCPToolAlias("mcp__seedpatch-client__bank", over(["read", bank]))?.name).toBe(bank);
		expect(resolveMCPToolAlias("mcp__seedpatch-client__bank", over(captureTools))).toBeUndefined();
	});

	it("never resolves a non-MCP name even when that tool is advertised", () => {
		expect(resolveMCPToolAlias("read", over(["read", bank]))).toBeUndefined();
		expect(resolveMCPToolAlias("autolearn_learn", over(captureTools))).toBeUndefined();
	});

	it("leaves an exactly-advertised name to the caller's own exact match", () => {
		expect(resolveMCPToolAlias(bank, over([bank]))).toBeUndefined();
	});

	it("refuses an alias that resolves to two tools across presentation sets", () => {
		const mountedName = createMCPToolName("foo", "bar__foo_bar_baz");
		const advertisedName = createMCPToolName("foo__bar", "foo_bar_baz");
		const state = toolCommandStateWith({ mounted: [mountedName] });
		const advertised = [{ name: advertisedName }];
		const emitted = "mcp__foo__bar__foo_bar_baz";

		const union = (candidate: string): { name: string } | undefined =>
			resolveMountedToolCommandExecutable(state, candidate) ?? advertised.find(t => t.name === candidate);
		expect(resolveMCPToolAlias(emitted, union)).toBeUndefined();

		expect(
			resolveMCPToolAlias(emitted, candidate => resolveMountedToolCommandExecutable(state, candidate))?.name,
		).toBe(mountedName);
		expect(resolveMCPToolAlias(emitted, over([advertisedName]))?.name).toBe(advertisedName);
	});
});
