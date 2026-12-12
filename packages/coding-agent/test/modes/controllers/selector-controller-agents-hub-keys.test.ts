import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as agentsHubDepsModule from "@oh-my-pi/pi-coding-agent/modes/agents-hub-deps";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import type { ModelBrowserSource } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/model-browser";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { AgentsHubDeps, PropertyKind } from "../../../src/ui/overlays/pickers/agents-hub";
import { attachTerminal, createInteractiveModeContext } from "../../helpers/interactive-mode-context";

afterEach(() => {
	vi.restoreAllMocks();
});

function hubDeps(saved: [PropertyKind, string, string | undefined][]): AgentsHubDeps {
	return {
		browserSource: {
			revision: 0,
			modelProviderOrder: [],
			knownRoleIds: [],
			mruOrder: [],
			modelPerf: new Map(),
			getModelRole: () => undefined,
		} as unknown as ModelBrowserSource,
		loadAgents: async () => [
			{ name: "planner", description: "Plans", systemPrompt: "", source: "user", disabled: false, model: ["@plan"] },
		],
		getAvailableModels: () => [],
		effectiveModelSelection: agent => ({ source: agent.overrideModel ?? agent.model, patterns: ["openai/not-listed", "anthropic/claude-sonnet-4-5"] }),
		resolvePatterns: () => "anthropic/claude-sonnet-4-5",
		effectivePrewalkPattern: () => undefined,
		effectiveAdvisorPattern: () => undefined,
		setAgentDisabled: () => {},
		setAgentOverride: (property, name, value) => saved.push([property, name, value]),
		generateAgent: async () => "",
		saveAgent: async () => "",
	};
}

// Regression for #20552: opening the model pattern input swaps the hub's root
// from a picker to a card, which left keyboard focus on the detached picker —
// typed keys, Enter and Esc all went nowhere.
it("keeps typing into the /agents model pattern input after the hub rebuilds its root", async () => {
	const saved: [PropertyKind, string, string | undefined][] = [];
	spyOn(agentsHubDepsModule, "createAgentsHubDeps").mockReturnValue(hubDeps(saved));
	const ctx = createInteractiveModeContext();
	const term = attachTerminal(ctx, { columns: 120, rows: 30 });
	await new SelectorController(ctx).showAgentsDashboard();
	term.render();
	const initial = term.fullscreen()?.join("\n") ?? "";
	expect(initial).toContain("model: @plan → anthropic/claude-sonnet-4-5");
	expect(initial).toContain("candidates: openai/not-listed, anthropic/claude-sonnet-4-5");

	term.press("enter"); // planner's strip, on its model chip
	term.press("enter"); // model strip: pick model…, pattern…
	term.press("right");
	term.press("enter"); // pattern input
	term.type("@smol");
	expect(term.fullscreen()?.join("\n")).toContain("planner model pattern: > @smol");

	term.press("enter");
	expect(saved).toEqual([["model", "planner", "@smol"]]);
	term.press("escape");
	expect(ctx.shell.overlays.open()).toBe(false);
	term.dispose();
});

it("wraps fallback candidates in a narrow terminal", async () => {
	const host = hubDeps([]);
	spyOn(agentsHubDepsModule, "createAgentsHubDeps").mockReturnValue(host);
	const ctx = createInteractiveModeContext();
	const term = attachTerminal(ctx, { columns: 68, rows: 20 });
	spyOn(ctx.shell, "size").mockReturnValue({ columns: 68, rows: 20 });
	await new SelectorController(ctx).showAgentsDashboard();
	term.render();
	const screen = term.screen();
	const index = screen.findIndex(line => line.includes("candidates:"));
	expect(screen[index]).toContain("│  candidates: openai/not-listed,");
	expect(screen[index + 1]).toContain("│  anthropic/claude-sonnet-4-5 ");
	term.dispose();
});

it("truncates wrapped candidates within the terminal frame", async () => {
	const host = hubDeps([]);
	host.effectiveModelSelection = agent => ({
		source: agent.model,
		patterns: ["openai/not-listed", "anthropic/claude-sonnet-4-5", "openai/also-not-listed-with-a-long-id"],
	});
	spyOn(agentsHubDepsModule, "createAgentsHubDeps").mockReturnValue(host);
	const ctx = createInteractiveModeContext();
	const term = attachTerminal(ctx, { columns: 68, rows: 16 });
	spyOn(ctx.shell, "size").mockReturnValue({ columns: 68, rows: 16 });
	await new SelectorController(ctx).showAgentsDashboard();
	term.render();
	const screen = term.screen();
	const index = screen.findIndex(line => line.includes("candidates:"));
	expect(screen[index + 1]).toContain("anthropic/claude-sonnet-4-5,…");
	expect(screen[index + 1]).toContain("│");
	expect(visibleWidth(screen[index + 1]!)).toBe(68);
	expect(screen[index + 2]).toContain("prewalk:");
	term.dispose();
});

it("keeps scrolled agent rows aligned with mouse selection", async () => {
	const host = hubDeps([]);
	host.loadAgents = async () => Array.from({ length: 15 }, (_, i) => ({
		name: `agent-${String(i).padStart(2, "0")}`,
		description: `Description ${i}`,
		systemPrompt: "",
		source: "user" as const,
		disabled: false,
		model: ["@plan"],
	}));
	spyOn(agentsHubDepsModule, "createAgentsHubDeps").mockReturnValue(host);
	const ctx = createInteractiveModeContext();
	const term = attachTerminal(ctx, { columns: 80, rows: 20 });
	await new SelectorController(ctx).showAgentsDashboard();
	for (let i = 0; i < 12; i++) term.press("down");
	const lines = term.fullscreen() ?? [];
	const row = lines.findIndex(line => line.includes("agent-11"));
	expect(row).toBeGreaterThanOrEqual(0);
	const col = lines[row]!.indexOf("agent-11");
	term.mouse({ row, col, button: "left", action: "press", mods: [] });
	term.mouse({ row, col, button: "left", action: "release", mods: [] });
	expect(term.fullscreen()?.join("\n")).toContain("Description 11");
	term.dispose();
});

it("saves a multiline model override without changing its value", async () => {
	const saved: [PropertyKind, string, string | undefined][] = [];
	const host = hubDeps(saved);
	const load = host.loadAgents;
	const raw = "@slow,\r\n openai/gpt-5";
	host.loadAgents = async () => (await load()).map(agent => ({ ...agent, overrideModel: raw }));
	spyOn(agentsHubDepsModule, "createAgentsHubDeps").mockReturnValue(host);
	const ctx = createInteractiveModeContext();
	const term = attachTerminal(ctx, { columns: 120, rows: 30 });
	await new SelectorController(ctx).showAgentsDashboard();
	term.press("enter");
	term.press("enter");
	term.press("right");
	term.press("enter");
	term.press("enter");
	expect(saved).toEqual([["model", "planner", raw]]);
	const screen = term.fullscreen()?.join("\n") ?? "";
	expect(screen).toContain("planner model: @slow,openai/gpt-5");
	term.dispose();
});
