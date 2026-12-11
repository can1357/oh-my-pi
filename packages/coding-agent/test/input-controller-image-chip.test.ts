/**
 * Contract: an image attached to the draft becomes one chip token in the composer's own
 * glyphs (the symbol preset's `chip.*`), like the chips the composer makes itself for pastes
 * and restored drafts. Failure mode: the token falls back to the unicode preset's camera emoji,
 * so a Nerd Font session shows an emoji chip in the draft and on its card.
 */
import { afterEach, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";

const ONE_PX_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);

afterEach(() => {
	resetSettingsForTest();
});

it("labels a pasted image with the composer's chip glyph, and its card with the same token", async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, overrides: { "images.noAutoResize": true } });
	using dir = TempDir.createSync("@omp-image-chip-");
	const nerd = presetSymbols("nerd");
	const composer = new Composer({ symbol: key => nerd[key] ?? "" });
	const ctx = {
		composer,
		shell: { focused: () => composer.field },
		sessionManager: {
			getCwd: () => dir.path(),
			putBlob: async () => ({ hash: "h", path: "/tmp/h.png", displayPath: "/tmp/h.png" }),
		},
		showStatus: () => {},
	} as unknown as InteractiveModeContext;
	const file = dir.join("shot.png");
	await Bun.write(file, ONE_PX_PNG);

	await new InputController(ctx).handleImagePathPaste(file);

	const token = `${nerd["chip.image"]} #1`;
	expect(composer.text()).toBe(`${token} `);
	expect(composer.richText()).toEqual([expect.objectContaining({ type: "image", n: 1, dims: { w: 1, h: 1 } }), " "]);
	// The XML definition the model reads is unchanged by the glyph.
	expect(composer.expandedText()).toBe(`<IMG id="1" size="1x1" path="${file}"/> `);
});
