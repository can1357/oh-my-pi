/**
 * Both compaction paths (`auto_compaction_end` and manual `/compact`) rebuild the transcript
 * whether or not `display.collapseCompacted` is on; otherwise each compaction re-emits the
 * whole transcript over native scrollback (#12140).
 */
import { describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

describe.each([false, true])("compaction scrollback pairing (collapseCompacted=%p)", collapseCompacted => {
	async function initSettings() {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.collapseCompacted": collapseCompacted } });
	}

	it("rebuilds the transcript at auto_compaction_end", async () => {
		await initSettings();
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		await controller.handleEvent({
			type: "auto_compaction_end",
			action: "snapcompact",
			result: { summary: "compacted summary", firstKeptEntryId: "entry-1", tokensBefore: 100_000 },
			aborted: false,
			willRetry: false,
		});
		controller.dispose();
		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledTimes(1);
		expect(ctx.statusLine.refresh).toHaveBeenCalled();
	});

	it("rebuilds the transcript after /compact", async () => {
		await initSettings();
		const ctx = createInteractiveModeContext({
			session: { compact: vi.fn(async () => ({ summary: "s", firstKeptEntryId: "e", tokensBefore: 1 })) },
			eventController: {
				compactionWorkingSpec: () => undefined,
				setManualCompactionSpec: () => {},
				clearManualCompactionSpec: () => {},
			},
		});
		await new CommandController(ctx).executeCompaction();
		expect(ctx.showWorking).toHaveBeenCalledWith(
			"maintenance",
			expect.objectContaining({ label: "Compacting context…" }),
		);
		expect(ctx.working).toBeUndefined();
		expect(ctx.rebuildChatFromMessages).toHaveBeenCalledTimes(1);
	});
});
