import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../../src/config/keybindings/keybindings";
import {
	PanelPersonaEditor,
	type PanelPersonaEditorCallbacks,
} from "../../../src/modes/components/panel-persona-editor";
import { firstOfKind, fullscreenMenuView } from "../../../src/modes/controllers/selector-views";
import { Shell } from "../../../src/ui/shell/shell";

const THEME = loadThemeSync("dark");
const PERSONA = { label: "Existing", modes: ["answer", "plan"], instructions: "Do work.", tools: "workspace-read" };
const dispose: (() => void)[] = [];

function mount(personas: unknown) {
	const shell = new Shell();
	const callbacks: PanelPersonaEditorCallbacks = {
		save: vi.fn(),
		close: vi.fn(() => shell.overlays.closeAll()),
		notify: vi.fn(),
	};
	shell.overlays.show(() => fullscreenMenuView("panel-personas", PanelPersonaEditor({ personas, callbacks })), {
		focus: root => firstOfKind(root, "picker", "input", "editor"),
		mouse: "click",
	});
	const terminal = createTestTerminal(() => ({}), { surface: shell.surface, theme: THEME, columns: 120, rows: 40 });
	dispose.push(() => {
		shell.overlays.closeAll();
		terminal.dispose();
	});
	return { terminal, callbacks, render: () => terminal.screen().join("\n") };
}

describe("PanelPersonaEditor", () => {
	let previousKeybindings: KeybindingsManager;

	beforeEach(() => {
		previousKeybindings = getKeybindings();
		setKeybindings(KeybindingsManager.inMemory());
	});

	afterEach(() => {
		for (const close of dispose.splice(0)) close();
		setKeybindings(previousKeybindings);
	});

	it("creates a persona, writes multiline instructions, and persists only through explicit Save", () => {
		const { terminal, callbacks, render } = mount(undefined);

		terminal.press("enter"); // Add persona
		terminal.type("custom-1");
		terminal.press("enter"); // Open the new persona

		for (let i = 0; i < 3; i++) terminal.press("down"); // ID to Instructions
		terminal.press("enter");
		terminal.type("Investigate root cause carefully.");
		terminal.press("enter");
		terminal.paste("Check the evidence.\nReport failures.");
		terminal.press("ctrl+q");
		terminal.press("escape"); // Back to the roster

		expect(callbacks.save).not.toHaveBeenCalled();
		expect(render()).toContain("● unsaved");
		expect(render()).toContain("Report failures.");

		terminal.press("down"); // Add persona
		terminal.press("down"); // Save personas
		terminal.press("enter");

		expect(callbacks.save).toHaveBeenCalledWith({
			"custom-1": {
				label: "custom-1",
				modes: ["answer", "plan"],
				instructions: "Investigate root cause carefully.\nCheck the evidence.\nReport failures.",
				tools: "workspace-read",
			},
		});
		expect(callbacks.notify).toHaveBeenCalledWith("Panel personas saved.");
		expect(render()).not.toContain("unsaved");
	});

	it("offers only none/workspace-read for tools and persists the updated choice on Save", () => {
		const { terminal, callbacks, render } = mount({ existing: PERSONA });

		terminal.press("enter");
		for (let i = 0; i < 4; i++) terminal.press("down"); // ID to Tools
		terminal.press("enter");

		const toolsScreen = render();
		expect(toolsScreen).toContain("(•) workspace-read");
		expect(toolsScreen).toContain("( ) none");
		expect(toolsScreen).not.toContain("read-write");

		terminal.press("up");
		terminal.press("enter"); // Pick none
		terminal.press("escape");

		terminal.press("down"); // Add persona
		terminal.press("down"); // Save personas
		terminal.press("enter");

		expect(callbacks.save).toHaveBeenCalledWith({ existing: { ...PERSONA, tools: "none" } });
	});

	it("deletes a persona and persists the resulting empty record on Save", () => {
		const { terminal, callbacks, render } = mount({ existing: PERSONA });

		terminal.press("enter");
		for (let i = 0; i < 5; i++) terminal.press("down"); // ID to Delete
		terminal.press("enter");

		expect(render()).not.toContain("Existing");

		terminal.press("down"); // Save personas
		terminal.press("enter");
		expect(callbacks.save).toHaveBeenCalledWith({});
	});

	it("blocks Done in the modes editor when every task mode is deselected", () => {
		const { terminal, callbacks, render } = mount({ existing: PERSONA });

		terminal.press("enter");
		terminal.press("down");
		terminal.press("down"); // Modes
		terminal.press("enter");

		terminal.press("enter"); // Toggle answer off
		terminal.press("down");
		terminal.press("enter"); // Toggle plan off
		terminal.press("down");
		terminal.press("enter"); // Done

		expect(callbacks.notify).toHaveBeenCalledWith("Personas must support at least one task mode.");
		expect(render()).toContain("Enter / click toggle · Done apply · Esc discard");

		terminal.press("escape");
		expect(render()).toContain("answer, plan");
	});

	it("applies id, label and mode edits to the saved record", () => {
		const { terminal, callbacks } = mount({ existing: PERSONA });

		terminal.press("enter");
		terminal.press("enter"); // ID
		terminal.type("-renamed");
		terminal.press("enter");

		terminal.press("down");
		terminal.press("enter"); // Label
		terminal.type(" team");
		terminal.press("enter");

		terminal.press("down");
		terminal.press("down");
		terminal.press("enter"); // Modes
		terminal.press("enter"); // Toggle answer off
		terminal.press("down");
		terminal.press("down");
		terminal.press("enter"); // Done
		terminal.press("escape");

		terminal.press("down");
		terminal.press("down");
		terminal.press("enter"); // Save personas

		expect(callbacks.save).toHaveBeenCalledWith({
			"existing-renamed": { ...PERSONA, label: "Existing team", modes: ["plan"] },
		});
	});

	it("rejects an empty new persona id", () => {
		const { terminal, callbacks, render } = mount(undefined);
		terminal.press("enter"); // Add persona
		terminal.press("enter");

		expect(callbacks.notify).toHaveBeenCalledWith("Persona id must be a non-empty string.");
		expect(render()).toContain("Type a new persona id");
	});

	it("rejects a reserved new persona id", () => {
		const { terminal, callbacks } = mount(undefined);
		terminal.press("enter"); // Add persona
		terminal.type("__proto__");
		terminal.press("enter");

		expect(callbacks.notify).toHaveBeenCalledWith('Persona id "__proto__" is a reserved key name.');
	});

	it("rejects a duplicate new persona id", () => {
		const { terminal, callbacks } = mount({ existing: PERSONA });
		terminal.press("down");
		terminal.press("enter"); // Add persona
		terminal.type("existing");
		terminal.press("enter");

		expect(callbacks.notify).toHaveBeenCalledWith('Persona id "existing" already exists.');
	});

	it("quarantines a malformed entry, exposes its parse error, and saves it back unchanged", () => {
		const broken = { label: "Broken", modes: ["answer"], tools: "workspace-read" };
		const { terminal, callbacks, render } = mount({ ok: PERSONA, broken });

		expect(render()).toContain(`${currentTheme().symbols.symbol("status.warning")} broken`);
		terminal.mouse({ row: 2, col: 4, button: "left", action: "press", mods: [] });
		expect(render()).toContain("panel.personas.broken.instructions: must be a non-empty string");

		terminal.press("escape");
		terminal.press("down"); // broken
		expect(render()).toContain("Raw value (saved back unchanged until deleted)");
		terminal.press("down"); // Add persona
		terminal.press("down"); // Save personas
		terminal.press("enter");

		expect(callbacks.save).toHaveBeenCalledWith({ ok: PERSONA, broken });
	});

	it("scrolls a long preview without moving the roster selection", () => {
		const instructions = `${"Instruction line\n".repeat(40)}Last instruction`;
		const { terminal, render } = mount({ existing: { ...PERSONA, instructions } });
		expect(render()).not.toContain("Last instruction");

		for (let i = 0; i < 16; i++) terminal.mouse({ row: 3, col: 65, button: "wheel-down", action: "press", mods: [] });

		expect(render()).toContain("Last instruction");
		terminal.press("enter");
		expect(render()).toContain('Editing "existing"');
	});

	it("blocks Save when a valid entry is edited into an invalid shape until it is fixed or deleted", () => {
		const { terminal, callbacks, render } = mount({ ok: { ...PERSONA, instructions: "x" } });

		terminal.press("enter");
		for (let i = 0; i < 3; i++) terminal.press("down"); // ID to Instructions
		terminal.press("enter");
		terminal.press("backspace");
		terminal.press("ctrl+q");

		expect(callbacks.notify).toHaveBeenLastCalledWith("Instructions are required; save fails until they are set.");

		terminal.press("escape");
		terminal.press("down");
		terminal.press("down");
		terminal.press("enter");

		expect(callbacks.save).not.toHaveBeenCalled();
		expect(callbacks.notify).toHaveBeenLastCalledWith("panel.personas.ok.instructions: must be a non-empty string");
		expect(render()).toContain('Editing "ok"');
	});

	it("requires a second Close to discard unsaved edits, but closes immediately when clean", () => {
		const { terminal, callbacks } = mount(undefined);
		terminal.press("enter");
		terminal.type("custom-1");
		terminal.press("enter");
		terminal.press("escape");

		terminal.press("escape");
		expect(callbacks.notify).toHaveBeenCalledWith(
			"Unsaved persona edits: pick Save personas to keep them, or Close again to discard.",
		);
		expect(callbacks.close).not.toHaveBeenCalled();

		terminal.press("escape");
		expect(callbacks.close).toHaveBeenCalledTimes(1);
		expect(callbacks.save).not.toHaveBeenCalled();

		const clean = mount(undefined);
		clean.terminal.press("escape");
		expect(clean.callbacks.close).toHaveBeenCalledTimes(1);
		expect(clean.callbacks.notify).not.toHaveBeenCalled();
	});
});
