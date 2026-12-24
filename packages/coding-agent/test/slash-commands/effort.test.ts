import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { ModelControls, type ModelControlsHost } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import {
	BUILTIN_SLASH_COMMANDS,
	buildTuiBuiltinSlashCommands,
	executeBuiltinSlashCommand,
	lookupBuiltinSlashCommand,
	type SlashCommandRuntime,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import {
	AUTO_THINKING,
	capEffortCeilingAtParent,
	type ThinkingLevelCeiling,
} from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";

function harness(options: { reasoning?: boolean; efforts?: readonly Effort[]; ceiling?: ThinkingLevelCeiling } = {}) {
	const outputs: string[] = [];
	const events: string[] = [];
	let configured: ConfiguredThinkingLevel | undefined;
	let configChanges = 0;
	const model = {
		provider: "test",
		id: "test-model",
		reasoning: options.reasoning ?? true,
		thinking: { efforts: options.efforts ?? [Effort.Low, Effort.Medium, Effort.High] },
	} as unknown as Model;
	// Real ModelControls: the selector list under test is the production one.
	const controls = new ModelControls(
		{
			agent: { setThinkingLevel: () => {}, setDisableReasoning: () => {} },
			model: () => model,
			promptGeneration: () => 0,
			sessionManager: { appendThinkingLevelChange: () => Promise.resolve() },
			notePromptShapeChanging: () => {},
			clearActiveRetryFallback: () => {},
			emit: () => {},
		} as unknown as ModelControlsHost,
		{ thinkingLevelCeiling: options.ceiling },
	);
	const session = {
		model,
		configuredThinkingLevel: () => configured,
		setThinkingLevel: (level: ConfiguredThinkingLevel | undefined) => {
			configured = level;
		},
		getAvailableThinkingLevels: () => controls.getAvailableThinkingLevels(),
		getAvailableEffortSelectors: (capped?: Effort[]) => controls.getAvailableEffortSelectors(capped),
	} as unknown as AgentSession;
	const ctx = {
		session,
		viewSession: session,
		showThinkingSelector: () => events.push("picker"),
		showStatus: (message: string) => events.push(`status:${message}`),
		showError: (message: string) => events.push(`error:${message}`),
	} as unknown as InteractiveModeContext;
	const runtime = {
		session,
		output: (text: string) => outputs.push(text),
		notifyConfigChanged: () => configChanges++,
	} as unknown as SlashCommandRuntime;
	const effort = buildTuiBuiltinSlashCommands({ ctx } as TuiSlashCommandRuntime).find(item => item.name === "effort");
	return {
		outputs,
		events,
		controls,
		effort,
		level: () => configured,
		configChanges: () => configChanges,
		completions: async (prefix = "") =>
			(await Promise.resolve(effort?.getArgumentCompletions?.(prefix)))?.map(item => item.label),
		run: (args: string) =>
			lookupBuiltinSlashCommand("effort")!.handle!(
				{ name: "effort", args, text: `/effort ${args}`.trim() },
				runtime,
			),
		tui: (input: string) => executeBuiltinSlashCommand(input, { ctx, draftDetached: true }),
	};
}

describe("/effort slash command", () => {
	it("is found by thinking and intelligence without registering a thinking alias", async () => {
		const provider = new CombinedAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], process.cwd());
		for (const query of ["/thinking", "/intelligence"]) {
			const suggestions = await provider.getSuggestions([query], 0, query.length);
			expect(suggestions?.items.map(item => lookupBuiltinSlashCommand(item.value)?.name)).toContain("effort");
		}
		const h = harness();
		expect(await h.tui("/thinking high")).toBe(false);
		expect(h.level()).toBeUndefined();
	});

	it("completes exactly the model's effort selectors that the cycle walks", async () => {
		const h = harness({ efforts: [Effort.Low, Effort.Medium] });
		expect(await h.completions()).toEqual(["off", "auto", "low", "medium"]);
		// One source of truth: keyboard cycling enumerates the same selectors as the dropdown.
		expect(Array.from({ length: 4 }, () => String(h.controls.cycleThinkingLevel()))).toEqual(
			(await h.completions()) ?? [],
		);
		expect(h.effort?.getInlineHint?.("x")).toBeNull();
		expect(h.effort?.getInlineHint?.("me")).toBe("dium");
		expect(h.effort?.getInlineHint?.("me ")).toBeNull();
		expect(h.effort?.getInlineHint?.("low")).toBeNull();
	});

	it("offers persistent as an explicit mode only when the model exposes it", async () => {
		const h = harness({ efforts: [Effort.High, Effort.Max, Effort.Persistent] });
		expect(await h.completions("per")).toEqual(["persistent"]);
		await h.tui("/effort persistent");
		expect(h.level()).toBe(ThinkingLevel.Persistent);
		expect(h.events).toEqual(["status:Thinking set to persistent."]);
		const regular = harness({ efforts: [Effort.High, Effort.Max] });
		expect(await regular.completions("per")).toBeUndefined();
		await regular.run("persistent");
		expect(regular.outputs).toEqual([expect.stringContaining("Unknown thinking level: persistent")]);
	});

	it("rejects levels above the session ceiling and keeps cycling within it", async () => {
		const h = harness({ ceiling: Effort.Low });
		expect(await h.completions()).toEqual(["off", "auto", "low"]);
		expect(h.effort?.getInlineHint?.("hi")).toBeNull();
		await h.run("high");
		expect(h.level()).toBeUndefined();
		expect(h.outputs[0]).toContain("Session effort cap blocks high. Available: off, auto, low");
		expect(h.configChanges()).toBe(0);
		const cycled = Array.from({ length: 4 }, () => h.controls.cycleThinkingLevel());
		expect(cycled).toEqual([ThinkingLevel.Off, AUTO_THINKING, ThinkingLevel.Low, ThinkingLevel.Off]);
	});

	it("distinguishes a parent cap from unsupported levels in both command handlers", async () => {
		const h = harness({
			efforts: [Effort.High, Effort.XHigh, Effort.Persistent],
			ceiling: capEffortCeilingAtParent(undefined, Effort.High),
		});
		await h.tui("/effort xhigh");
		await h.run("persistent");
		await h.run("max");
		expect(h.events).toEqual(["error:Session effort cap blocks xhigh. Available: off, auto, high"]);
		expect(h.outputs).toEqual([
			"Session effort cap blocks persistent. Available: off, auto, high",
			"Unknown thinking level: max. Available: off, auto, high",
		]);
		expect(h.level()).toBeUndefined();
		expect(h.configChanges()).toBe(0);
	});

	it("reports the configured level and selectable levels, and sets a supported level as current", async () => {
		const h = harness();
		await h.run("");
		expect(h.outputs[0]).toContain("model default");
		expect(h.outputs[0]).toContain("off, auto, low, medium, high");
		await h.run("high");
		expect(h.level()).toBe(ThinkingLevel.High);
		expect(h.outputs[1]).toContain("set to high");
		expect(h.configChanges()).toBe(1);
		await h.run("");
		expect(h.outputs[2]).toContain("Thinking: high");
		const narrowed = await Promise.resolve(h.effort?.getArgumentCompletions?.("hi"));
		expect(narrowed?.map(item => [item.label, item.description])).toEqual([
			["high", expect.stringContaining("(current)")],
		]);
	});

	it.each([
		["off", ThinkingLevel.Off],
		["auto", AUTO_THINKING],
		// Unambiguous abbreviations work like the --thinking flag.
		["med", ThinkingLevel.Medium],
	])("accepts %j", async (args, level) => {
		const h = harness();
		await h.run(args);
		expect(h.level()).toBe(level);
	});

	it.each([
		// A level the model does not expose is rejected instead of silently clamped.
		["xhigh", "Unknown thinking level: xhigh", { efforts: [Effort.Low, Effort.Medium] }],
		["inherit", "Unknown thinking level", {}],
		["turbo", "Unknown thinking level", {}],
		["high", "test/test-model has no adjustable thinking level.", { reasoning: false }],
	])("rejects %j", async (args, message, options) => {
		const h = harness(options);
		await h.run(args);
		expect(h.level()).toBeUndefined();
		expect(h.outputs).toEqual([expect.stringContaining(message)]);
		expect(h.configChanges()).toBe(0);
	});

	it("opens the picker bare, sets a level by name, and reports bad levels in the TUI", async () => {
		const h = harness({ efforts: [Effort.Low, Effort.Medium] });
		for (const input of ["/effort", "/effort med", "/effort xhigh"]) await h.tui(input);
		expect(h.level()).toBe(ThinkingLevel.Medium);
		expect(h.events).toEqual([
			"picker",
			"status:Thinking set to medium.",
			expect.stringContaining("error:Unknown thinking level: xhigh"),
		]);
	});

	it("tells a non-reasoning TUI session there is nothing to pick, and errors on a level", async () => {
		const h = harness({ reasoning: false });
		for (const input of ["/effort", "/effort high"]) await h.tui(input);
		expect(h.events).toEqual([
			"status:test/test-model has no adjustable thinking level.",
			"error:test/test-model has no adjustable thinking level.",
		]);
		expect(h.level()).toBeUndefined();
	});
});
