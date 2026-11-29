import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { PanelConfirmation, type PanelConfirmationOptions } from "../../../src/modes/components/panel-confirmation";
import { type LayerTerminal, mountLayer } from "../../helpers/layer-terminal";

const views: LayerTerminal[] = [];
function mount(options: PanelConfirmationOptions): LayerTerminal {
	const view = mountLayer(() => PanelConfirmation(options));
	views.push(view);
	return view;
}

describe("PanelConfirmation", () => {
	let previousKeybindings: KeybindingsManager;

	beforeEach(() => {
		previousKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "ctrl+g" }));
	});

	afterEach(() => {
		for (const view of views.splice(0)) view.dispose();
		setKeybindings(previousKeybindings);
	});

	it("renders a resolved lineup and confirms the explicit primary action", () => {
		const onConfirm = vi.fn();
		const component = mount({
			title: "Run panel?",
			details: ["Role: @frontier · independent", "1. anthropic/claude-opus-4-5"],
			confirmLabel: "Run 2-member panel",
			cancelLabel: "Cancel",
			onConfirm,
			onCancel: vi.fn(),
		});

		expect(component.text()).toContain("Role: @frontier · independent");
		component.press("enter");
		expect(onConfirm).toHaveBeenCalledTimes(1);
	});

	it("takes the cancel path for the secondary action and Escape", () => {
		const onCancel = vi.fn();
		const component = mount({
			title: "Panel cancelled",
			details: ["1 completed · 0 failed · 1 aborted"],
			confirmLabel: "Synthesize partial results",
			cancelLabel: "Discard partial results",
			onConfirm: vi.fn(),
			onCancel,
		});

		component.press("down", "enter");
		expect(onCancel).toHaveBeenCalledTimes(1);

		const escaped = mount({
			title: "Panel cancelled",
			details: [],
			confirmLabel: "Synthesize partial results",
			cancelLabel: "Discard partial results",
			onConfirm: vi.fn(),
			onCancel,
		});
		escaped.press("ctrl+g");
		expect(onCancel).toHaveBeenCalledTimes(2);
	});
});
