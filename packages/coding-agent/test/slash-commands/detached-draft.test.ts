import { describe, expect, it, vi } from "bun:test";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

describe("builtin commands and detached drafts", () => {
	it.each([
		["/record", true],
		["/record", false],
		["/skills search", true],
		["/skills search", false],
	])("%s runs and clears its own draft only when it was not detached (detached: %p)", async (submitted, detached) => {
		// A detached draft means the editor already holds a newer draft the command must leave alone.
		let text = detached ? "newer draft" : submitted;
		const toggleRecording = vi.fn(async () => {});
		const showError = vi.fn((_message: string) => {});
		const ctx = createInteractiveModeContext({
			composer: {
				text: () => text,
				setText: (next: string) => (text = next),
				clearDraft: () => {
					text = "";
				},
			},
			toggleRecording,
			showError,
		});

		await executeBuiltinSlashCommand(submitted, { ctx, draftDetached: detached || undefined });

		if (submitted === "/record") expect(toggleRecording).toHaveBeenCalledTimes(1);
		else expect(showError).toHaveBeenCalledWith("Usage: /skills search <query>");
		expect(text).toBe(detached ? "newer draft" : "");
	});
});
