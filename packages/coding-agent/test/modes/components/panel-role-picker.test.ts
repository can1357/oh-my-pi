import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import { PanelRolePicker, type PanelRolePickerOptions } from "../../../src/modes/components/panel-role-picker";
import type { PanelRole } from "../../../src/panel/types";
import { type LayerTerminal, mountLayer } from "../../helpers/layer-terminal";

const views: LayerTerminal[] = [];
function mount(options: PanelRolePickerOptions): LayerTerminal {
	const view = mountLayer(() => PanelRolePicker(options));
	views.push(view);
	return view;
}

function roles(): Record<string, PanelRole> {
	return {
		frontier: {
			strategy: "independent",
			members: [{ model: "anthropic/claude-opus-4-7" }, { model: "openai/gpt-5.5" }],
		},
		quick: {
			strategy: "personas",
			members: [{ model: "openai/gpt-5.5", persona: "analyst" }],
		},
	};
}

describe("PanelRolePicker", () => {
	let previousKeybindings: KeybindingsManager;

	beforeEach(() => {
		previousKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory({ "tui.select.cancel": "ctrl+g" }));
	});

	afterEach(() => {
		for (const view of views.splice(0)) view.dispose();
		setKeybindings(previousKeybindings);
	});

	it("keeps configured rows stable and marks and preselects the default role", () => {
		const onSelect = vi.fn();
		const component = mount({
			roles: roles(),
			defaultRole: "quick",
			onSelect,
			onCancel: vi.fn(),
		});

		const out = component.text();
		expect(out.indexOf("frontier")).toBeLessThan(out.indexOf("quick ✓"));
		expect(out).toContain("independent · 2 members");
		expect(out).toContain("default · personas · 1 member");

		component.press("enter");
		expect(onSelect).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledWith("quick");
	});

	it("filters an overflowing role list by name before picking", () => {
		const onSelect = vi.fn();
		const role = roles().quick!;
		const component = mount({
			roles: Object.fromEntries([
				...Array.from({ length: 10 }, (_, i) => [`role-${i}`, role] as const),
				["triage", role],
			]),
			onSelect,
			onCancel: vi.fn(),
		});

		component.handleInput("triage");
		component.press("enter");
		expect(onSelect).toHaveBeenCalledWith("triage");
	});

	it("forwards the selected role and cancels without selecting", () => {
		const onSelect = vi.fn();
		const onCancel = vi.fn();
		const component = mount({
			roles: roles(),
			onSelect,
			onCancel,
		});

		component.press("down", "enter");
		expect(onSelect).toHaveBeenCalledWith("quick");

		const cancelled = mount({ roles: roles(), onSelect, onCancel });
		cancelled.press("ctrl+g");
		expect(onCancel).toHaveBeenCalledTimes(1);
		expect(onSelect).toHaveBeenCalledTimes(1);
	});
});
