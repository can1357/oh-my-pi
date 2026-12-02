import { describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { resolveAssistantErrorPresentation } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-render-helpers";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, useEventControllerEnv } from "./helpers/t-coding-agen-1";

const silentAbort = AIError.create(AIError.Flag.SilentAbort);

describe("EventController message_end abort labeling", () => {
	useEventControllerEnv();

	// Silent aborts draw as a normal stop but keep the persisted reason (it drives replay suppression);
	// other aborts draw as-is, with a threaded reason kept verbatim or the generic label stamped in place.
	it.each([
		{ name: "silent-abort marker", errorMessage: SILENT_ABORT_MARKER, drawn: "stop", persisted: SILENT_ABORT_MARKER },
		{ name: "silent-abort errorId without marker", errorId: silentAbort, drawn: "stop", persisted: undefined },
		{
			name: "TTSR abort (SilentAbort flag + rule reason)",
			errorMessage: "TTSR matched rule: no-unwrap",
			errorId: silentAbort,
			ttsr: true,
			drawn: "stop",
			persisted: "TTSR matched rule: no-unwrap",
		},
		{ name: "no threaded reason", drawn: "aborted", persisted: "Operation aborted" },
		{
			name: "threaded user interrupt",
			errorMessage: USER_INTERRUPT_LABEL,
			drawn: "aborted",
			persisted: USER_INTERRUPT_LABEL,
		},
	])("$name", async ({ errorMessage, errorId, ttsr, drawn, persisted }) => {
		const message = assistant("draft", { stopReason: "aborted", errorMessage, errorId });
		const ctx = createInteractiveModeContext({
			streamingMessage: message,
			session: { isTtsrAbortPending: ttsr ?? false, retryAttempt: 0 },
		});
		ctx.streaming = ctx.presentAssistant();
		const draw = vi.spyOn(ctx.streaming.message, "set");

		await emit(new EventController(ctx), "message_end", { message });

		expect(draw).toHaveBeenCalledTimes(1);
		const shown = draw.mock.calls[0]![0]!;
		expect(shown.stopReason).toBe(drawn);
		expect(shown.errorMessage).toBe(persisted);
		expect(message.errorMessage).toBe(persisted);
		expect(ctx.streamingMessage).toBeUndefined();
		if (drawn === "stop") {
			// Rebuild path (resume, `/tree`): the persisted aborted message renders no error line.
			expect(resolveAssistantErrorPresentation(message)).toEqual({ kind: "none" });
		} else {
			expect(shown).toBe(message);
		}
	});
});
