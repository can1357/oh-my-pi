import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { Settings } from "../../../src/config/settings";
import {
	PanelLineupBuilder,
	type PanelLineupBuilderCallbacks,
} from "../../../src/modes/components/panel-lineup-builder";
import type { PanelPersona, PanelRole } from "../../../src/panel/types";
import "../../../src/ui/styles/apps/screen/look";

const darkTheme = loadThemeSync("dark");
const CANCEL = "ctrl+g";

function makeModel(provider: string, id: string): Model {
	return {
		...buildModel({
			id,
			name: id,
			api: "mock",
			provider,
			baseUrl: "mock://",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_768,
		}),
		reasoning: false,
	};
}

const ANTHROPIC_A = makeModel("anthropic-fam", "claude-opus-4-7");
const ANTHROPIC_B = makeModel("anthropic-fam2", "claude-opus-4-8");
const OPENAI = makeModel("openai-fam", "gpt-5.4");
const GEMINI = makeModel("gemini-fam", "gemini-3-pro");
const GLM = makeModel("glm-fam", "glm-5.2");

function selectorOf(model: Model): string {
	return `${model.provider}/${model.id}`;
}

let terminal: TestTerminal | undefined;
let previousKeybindings: KeybindingsManager;

function mount(
	models: readonly Model[],
	options?: { personas?: Readonly<Record<string, PanelPersona>>; onSubmit?: PanelLineupBuilderCallbacks["onSubmit"] },
) {
	const callbacks = {
		onSubmit: vi.fn(options?.onSubmit ?? (async (_role: PanelRole) => {})),
		onAbort: vi.fn(async () => {}),
		onClose: vi.fn(),
		notify: vi.fn(),
	} satisfies PanelLineupBuilderCallbacks;
	const term = (terminal = createTestTerminal(
		() => ({
			layer: jsx("overlay", {
				role: "omp.app.screen",
				size: "full",
				page: {},
				children: () =>
					PanelLineupBuilder({
						deps: {
							modelRegistry: {} as never,
							settings: Settings.isolated({}),
							scopedModels: models.map(model => ({ model })),
						},
						context: {
							panelSettings: { defaultRole: undefined, roles: {}, personas: options?.personas ?? {} },
							taskMode: "answer",
							request: "Investigate the outage.",
						},
						callbacks,
					}),
			}),
		}),
		{ columns: 140, rows: 40, theme: darkTheme },
	));
	term.focus(term.surface.layer()[0]!.children()[0]!);
	return { term, callbacks };
}

/** Activate the Add row and search for the specified model. */
function addMember(term: TestTerminal, model: Model): void {
	term.press("enter");
	term.type(selectorOf(model));
	term.press("enter");
}

function goToRun(term: TestTerminal): void {
	term.press("end"); // Close
	term.press("up");
}

describe("PanelLineupBuilder", () => {
	beforeEach(() => {
		previousKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": CANCEL }));
	});

	afterEach(() => {
		terminal?.dispose();
		terminal = undefined;
		setKeybindings(previousKeybindings);
	});

	it("blocks Run below two members and never dispatches", () => {
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI]);
		goToRun(term);
		term.press("enter");

		expect(callbacks.notify).toHaveBeenCalledWith("Panel lineup: needs at least 2 members (0 configured)");
		expect(callbacks.onSubmit).not.toHaveBeenCalled();
	});

	it("dispatches the exact frozen lineup once two independent members clear family diversity", () => {
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI]);
		addMember(term, ANTHROPIC_A);
		term.press("down");
		addMember(term, OPENAI);
		goToRun(term);
		expect(term.screen().join("\n")).toContain("Investigate the outage.");
		term.press("enter");

		expect(callbacks.onSubmit).toHaveBeenCalledTimes(1);
		const role = callbacks.onSubmit.mock.calls[0]![0];
		expect(role).toEqual({
			strategy: "independent",
			members: [{ model: selectorOf(ANTHROPIC_A) }, { model: selectorOf(OPENAI) }],
		});
		expect(Object.isFrozen(role)).toBe(true);
		expect(Object.isFrozen(role.members)).toBe(true);
		expect(role.members.every(Object.isFrozen)).toBe(true);
		expect(callbacks.notify).not.toHaveBeenCalled();
	});

	it("aborts a deferred panel submission once and keeps other controls locked until it settles", async () => {
		const pending = Promise.withResolvers<void>();
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI], { onSubmit: () => pending.promise });
		addMember(term, ANTHROPIC_A);
		term.press("down");
		addMember(term, OPENAI);
		goToRun(term);
		term.press("enter");
		expect(callbacks.onSubmit).toHaveBeenCalledTimes(1);

		term.press(CANCEL);
		term.press(CANCEL);
		expect(callbacks.onAbort).toHaveBeenCalledTimes(1);
		expect(term.screen().join("\n")).toContain("Cancelling panel");
		term.press("down");
		term.press("enter");
		expect(callbacks.onClose).not.toHaveBeenCalled();
		expect(term.screen().join("\n")).not.toContain("Close");

		pending.resolve();
		await pending.promise;
		term.press("down");
		term.press("enter");
		expect(callbacks.onClose).toHaveBeenCalledTimes(1);
	});

	it("surfaces a submission rejection and lets the user remove a member", async () => {
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI], {
			onSubmit: async () => {
				throw new Error("dispatch failed");
			},
		});
		addMember(term, ANTHROPIC_A);
		term.press("down");
		addMember(term, OPENAI);
		goToRun(term);
		term.press("enter");
		await Promise.resolve();
		expect(callbacks.notify).toHaveBeenCalledWith("Panel run failed: dispatch failed");
		expect(callbacks.onClose).not.toHaveBeenCalled();

		term.press("up"); // Add
		term.press("up"); // Second member
		term.press("enter");
		term.press("down"); // Remove this member
		term.press("enter");
		goToRun(term);
		term.press("enter");
		expect(callbacks.notify).toHaveBeenLastCalledWith("Panel lineup: needs at least 2 members (1 configured)");
		expect(callbacks.onSubmit).toHaveBeenCalledTimes(1);
	});

	it("blocks Run when two independent members share a model family", () => {
		const { term, callbacks } = mount([ANTHROPIC_A, ANTHROPIC_B]);
		addMember(term, ANTHROPIC_A);
		term.press("down");
		addMember(term, ANTHROPIC_B);
		goToRun(term);
		term.press("enter");

		expect(callbacks.notify).toHaveBeenCalledWith('Panel lineup: members 1 and 2 share the "anthropic" model family');
		expect(callbacks.onSubmit).not.toHaveBeenCalled();
	});

	it("caps the lineup at four members and hides the add row once full", () => {
		const models = [ANTHROPIC_A, OPENAI, GEMINI, GLM];
		const { term } = mount(models);
		for (const [index, model] of models.entries()) {
			if (index > 0) term.press("down");
			addMember(term, model);
		}

		const out = term.screen().join("\n");
		expect(out).not.toContain("+ Add member");
		expect(out).toContain("Member 4");
	});

	it("filters persona choices by task mode and forwards the exact persona lineup on Run", () => {
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI], {
			personas: {
				"planner-only": { label: "Planner", modes: ["plan"], instructions: "plan only", tools: "none" },
			},
		});
		term.press("up"); // Strategy
		term.press("enter"); // Personas
		term.press("down");
		addMember(term, ANTHROPIC_A);

		const personaScreen = term.screen().join("\n");
		expect(personaScreen).toContain("analyst");
		expect(personaScreen).toContain("workspace read");
		expect(personaScreen).not.toContain("planner-only");

		term.press("enter"); // Analyst
		term.press("down");
		addMember(term, OPENAI);
		term.press("down");
		term.press("enter"); // Implementer
		goToRun(term);
		term.press("enter");

		expect(callbacks.onSubmit).toHaveBeenCalledWith({
			strategy: "personas",
			members: [
				{ model: selectorOf(ANTHROPIC_A), persona: "analyst" },
				{ model: selectorOf(OPENAI), persona: "implementer" },
			],
		});
	});

	it("requires a persona for members added before switching strategy", () => {
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI]);
		addMember(term, ANTHROPIC_A);
		term.press("down");
		addMember(term, OPENAI);
		term.press("home");
		term.press("enter");
		goToRun(term);
		term.press("enter");
		expect(callbacks.notify).toHaveBeenCalledWith("Panel lineup: member 1 needs a persona");
		expect(callbacks.onSubmit).not.toHaveBeenCalled();
	});

	it("offers only supported thinking levels and clears the level when a replacement has no effort control", () => {
		const reasoning: Model = {
			...ANTHROPIC_A,
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High] },
		};
		const { term } = mount([reasoning, OPENAI]);
		addMember(term, reasoning);
		const thinking = term.screen().join("\n");
		expect(thinking).toContain("model default thinking");
		expect(thinking).toContain("low");
		expect(thinking).toContain("high");
		expect(thinking).not.toContain("medium");
		term.press("end");
		term.press("enter");
		expect(term.screen().join("\n")).toContain("Thinking: high");

		term.press("enter"); // Member detail
		term.press("enter"); // Model browser
		term.type(selectorOf(OPENAI));
		term.press("enter"); // No effort picker
		term.press(CANCEL);
		const edited = term.screen().join("\n");
		expect(edited).toContain(`Model: ${selectorOf(OPENAI)}`);
		expect(edited).toContain("Thinking: model default (no effort control)");
	});

	it("scrolls the run preview without moving the active lineup action", () => {
		const { term, callbacks } = mount([ANTHROPIC_A, OPENAI]);
		addMember(term, ANTHROPIC_A);
		term.press("down");
		addMember(term, OPENAI);
		goToRun(term);
		term.resize(140, 12);
		expect(term.screen().join("\n")).not.toContain("Investigate the outage.");
		for (let i = 0; i < 4; i++) term.mouse({ row: 4, col: 100, button: "wheel-down", action: "press", mods: [] });
		expect(term.screen().join("\n")).toContain("Investigate the outage.");
		term.press("enter");
		expect(callbacks.onSubmit).toHaveBeenCalledTimes(1);
	});
});
