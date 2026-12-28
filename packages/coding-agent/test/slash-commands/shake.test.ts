import { describe, expect, it, vi } from "bun:test";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { ShakeMode, ShakeResult } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

describe("/shake dispatch", () => {
	const acp = () => {
		const shake = vi.fn(async (mode: ShakeMode) => ({
			mode,
			toolResultsDropped: 1,
			blocksDropped: 0,
			tokensFreed: 100,
		}));
		return { shake, ...acpSlash({ shake }) };
	};
	const tui = () => tuiSlash({ handleShakeCommand: vi.fn(async () => {}) });

	it.each([
		["/shake", "elide"],
		["/shake elide", "elide"],
		["/shake images", "images"],
		["/shake thinking", "thinking"],
	])("runs %j in %s mode over ACP and the TUI", async (input, mode) => {
		const a = acp();
		await a.run(input);
		expect(a.shake).toHaveBeenCalledWith(mode);
		const t = tui();
		expect(await t.run(input)).toBe(true);
		expect(t.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
		expect(t.handleShakeCommand).toHaveBeenCalledWith(mode);
	});

	it("rejects an unknown mode without shaking", async () => {
		const a = acp();
		expect(await a.run("/shake bogus")).toEqual({ consumed: true, failed: true });
		expect(a.shake).not.toHaveBeenCalled();
		expect(a.printed()).toContain("bogus");
		const t = tui();
		await t.run("/shake nope");
		expect(t.handleShakeCommand).not.toHaveBeenCalled();
		expect(t.showWarning).toHaveBeenCalled();
	});
});

describe("CommandController /shake", () => {
	const shakeThinking = async (counts: Partial<ShakeResult>) => {
		const ctx = {
			session: {
				shake: vi.fn(async () => ({
					mode: "thinking",
					toolResultsDropped: 0,
					blocksDropped: 0,
					tokensFreed: 0,
					...counts,
				})),
			},
			rebuildChatFromMessages: vi.fn(),
			statusLine: { refresh: vi.fn() },
			shell: { host: { replayHistory: vi.fn() } },
			showStatus: vi.fn(),
			showError: vi.fn(),
		};
		await new CommandController(ctx as unknown as InteractiveModeContext).handleShakeCommand("thinking");
		const redraws = [ctx.rebuildChatFromMessages, ctx.statusLine.refresh, ctx.shell.host.replayHistory];
		return {
			redrawn: redraws.map(fn => fn.mock.calls.length),
			statuses: ctx.showStatus.mock.calls.map(call => call[0]),
		};
	};

	it.each([
		[{ thinkingBlocksDropped: 2, interruptedThinkingNotesDropped: 0 }, "2 thinking blocks"],
		[{ thinkingBlocksDropped: 0, interruptedThinkingNotesDropped: 1 }, "1 interrupted-thinking note"],
	])("reports dropping %p without replacing the visible transcript", async (counts, description) => {
		expect(await shakeThinking(counts)).toEqual({
			redrawn: [0, 1, 0],
			statuses: [expect.stringContaining(`Shaken: dropped ${description} from the model context.`)],
		});
	});

	it("reports kept thinking without rebuilding the transcript", async () => {
		const { redrawn, statuses } = await shakeThinking({ thinkingBlocksDropped: 0, thinkingBlocksKept: 3 });
		// Nothing changed on disk or on screen, so only the status line speaks.
		expect(redrawn).toEqual([0, 0, 0]);
		expect(statuses).toEqual([expect.stringMatching(/3 thinking blocks.*kept|kept.*3 thinking blocks/)]);
	});
});
