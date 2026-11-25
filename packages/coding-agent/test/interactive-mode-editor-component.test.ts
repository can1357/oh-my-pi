import { describe, expect, it, vi } from "bun:test";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspText } from "@oh-my-pi/pi-wire";
import { useModeHarness } from "./helpers/tcodingagen19";

function plainTspText(value: TspText | undefined): string {
	if (!value) return "";
	if (typeof value === "string") return value;
	return value.map(span => (typeof span === "string" ? span : span.t)).join("");
}

// Custom editor components (`setEditorComponent`) are gone: extensions hook the composer
// (`addKeyHandler`/`addDecorator`/`setSubmitTransform`/`setShape`). What stays is the startup gate.
describe("InteractiveMode composer startup submit gate", () => {
	const h = useModeHarness();

	it("keeps Enter from sending (or clearing) a draft typed before init finishes", () => {
		h.mode.composer.setText("draft prompt");
		h.mode.composer.submit();
		expect(h.mode.composer.text()).toBe("draft prompt");
	});

	it("shows stash feedback in the composer placeholder and restores the current hint", () => {
		vi.useFakeTimers();
		try {
			const ordinaryHint = plainTspText(h.mode.composer.placeholder());
			const setPlaceholder = vi.spyOn(h.mode.composer, "setPlaceholder");

			h.mode.notifyComposerStash();

			expect(plainTspText(h.mode.composer.placeholder())).toBe("Prompt stashed");
			expect(h.mode.composer.placeholder()).toEqual([{ t: "Prompt stashed", s: "dim" }]);
			const rendered = plainRows([
				...paintNode(staticEnvironment(currentTheme()), h.mode.composer.node, 80).rows,
			]).join("\n");
			expect(rendered).toContain("Prompt stashed");
			expect(setPlaceholder).toHaveBeenCalledTimes(1);
			vi.advanceTimersByTime(100);
			expect(plainTspText(h.mode.composer.placeholder())).toBe("Prompt stashed");

			vi.advanceTimersByTime(10_000);
			expect(plainTspText(h.mode.composer.placeholder())).toBe(ordinaryHint);
			expect(setPlaceholder).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels stash feedback when a saved draft is restored", () => {
		vi.useFakeTimers();
		try {
			const ordinaryHint = plainTspText(h.mode.composer.placeholder());
			const setPlaceholder = vi.spyOn(h.mode.composer, "setPlaceholder");

			h.mode.notifyComposerStash();
			expect(plainTspText(h.mode.composer.placeholder())).toBe("Prompt stashed");

			vi.advanceTimersByTime(100);
			h.mode.cancelComposerStashNotice();

			expect(plainTspText(h.mode.composer.placeholder())).toBe(ordinaryHint);
			expect(setPlaceholder).toHaveBeenCalledTimes(2);

			vi.advanceTimersByTime(10_000);
			expect(plainTspText(h.mode.composer.placeholder())).toBe(ordinaryHint);
			expect(setPlaceholder).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels the stash feedback timer when transient session UI is cleared", () => {
		vi.useFakeTimers();
		try {
			const ordinaryHint = plainTspText(h.mode.composer.placeholder());
			const setPlaceholder = vi.spyOn(h.mode.composer, "setPlaceholder");

			h.mode.notifyComposerStash();
			expect(plainTspText(h.mode.composer.placeholder())).toBe("Prompt stashed");

			h.mode.clearTransientSessionUi();
			setPlaceholder.mockClear();
			vi.advanceTimersByTime(10_000);

			expect(plainTspText(h.mode.composer.placeholder())).toBe(ordinaryHint);
			expect(setPlaceholder).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});
