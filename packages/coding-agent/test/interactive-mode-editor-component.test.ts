import { describe, expect, it } from "bun:test";
import { useModeHarness } from "./helpers/tcodingagen19";

// Custom editor components (`setEditorComponent`) are gone: extensions hook the composer
// (`addKeyHandler`/`addDecorator`/`setSubmitTransform`/`setShape`). What stays is the startup gate.
describe("InteractiveMode composer startup submit gate", () => {
	const h = useModeHarness();

	it("keeps Enter from sending (or clearing) a draft typed before init finishes", () => {
		h.mode.composer.setText("draft prompt");
		h.mode.composer.submit();
		expect(h.mode.composer.text()).toBe("draft prompt");
	});
});
