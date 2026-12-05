/**
 * An `ask` card's Change answer names the call by its current id: a streamed call whose provider
 * settled its id later (`rename`) must not send the provisional one, which the session never saved,
 * and a card drawn before its message sends no message time (not the clock's), so the lookup takes
 * the current run's call.
 */
import { describe, expect, it, vi } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { type PresenterHost, TranscriptPresenter } from "../../../src/modes/interactive/transcript";
import { Transcript } from "../../../src/ui/shell";
import { ASK_REANSWER_ACTION } from "../../../src/ui/tools/ask";

function presenter(onToolAction: PresenterHost["onToolAction"]): TranscriptPresenter {
	const off = signal(false);
	return new TranscriptPresenter({
		shell: {
			transcript: new Transcript(),
			host: undefined,
			overlays: undefined,
			size: () => ({ columns: 80, rows: 24 }),
		},
		viewSession: { hasBuiltInTool: () => true },
		display: {
			shellVisualization: off,
			mcpMarkdown: off,
			toolOutputExpanded: off,
			showImages: off,
			toolActivity: signal("detailed"),
		},
		onToolAction,
	} as unknown as PresenterHost);
}

const SPEC = { name: "ask", args: { html: "<form></form>" }, tool: undefined, cwd: "/", timestamp: 1000 };

describe("ask card Change answer in the transcript", () => {
	it("names the call by its id after a rename", () => {
		const onToolAction = vi.fn();
		const pending = presenter(onToolAction).presentToolCall({ ...SPEC, id: "provisional" });
		pending.rename?.("call-1");
		pending.call?.onAction?.(ASK_REANSWER_ACTION);
		expect(onToolAction).toHaveBeenCalledWith(ASK_REANSWER_ACTION, "call-1", 1000);
	});

	it("sends no message time for a card drawn before its message", () => {
		const onToolAction = vi.fn();
		const { timestamp: _, ...live } = SPEC;
		const pending = presenter(onToolAction).presentToolCall({ ...live, id: "call-1" });
		pending.call?.onAction?.(ASK_REANSWER_ACTION);
		expect(onToolAction).toHaveBeenCalledWith(ASK_REANSWER_ACTION, "call-1", undefined);
	});

	it("gives the card no action without a host that runs it", () => {
		const pending = presenter(undefined).presentToolCall({ ...SPEC, id: "call-1" });
		expect(pending.call?.onAction).toBeUndefined();
	});
});
