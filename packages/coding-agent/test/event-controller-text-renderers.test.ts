import { describe, expect, it, vi } from "bun:test";
import type { AssistantTextRenderer } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/render-types";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { assistant, emit, useEventControllerEnv } from "./helpers/t-coding-agen-1";
import { blockText } from "./helpers/transcript-text";

const FULL = "The cache key only hashes package.json, so it keeps hitting while the lockfile drifts.";

/** A streaming reply whose extension runner serves `renderers()` as its assistant text renderers. */
async function startReply(renderers: () => AssistantTextRenderer[]) {
	const extensionRunner = {
		getAssistantThinkingRenderers: () => [],
		getAssistantTextRenderers: renderers,
	} as unknown as ExtensionRunner;
	const ctx = createInteractiveModeContext({ viewSession: { extensionRunner, agent: { state: {} } } });
	const controller = new EventController(ctx);
	await emit(controller, "message_start", { message: assistant("") });
	return {
		ctx,
		controller,
		update: (text: string) => emit(controller, "message_update", { message: assistant(text) }),
	};
}

// Smooth streaming stays on: with fake timers no reveal tick runs unless a test advances them.
describe("EventController smooth streaming", () => {
	useEventControllerEnv({ smoothStreaming: true, fakeTimers: true });

	it("hands renderers the full text of every drawn update instead of smooth-reveal frames", async () => {
		const seen: [string, boolean][] = [];
		const { ctx, update } = await startReply(() => [
			({ text, streaming }) => {
				seen.push([text, streaming]);
				return undefined;
			},
		]);
		const deltas = ["The cache key", "The cache key only hashes package.json,", FULL];
		for (const text of deltas) {
			await update(text);
			// Renderers run when the reply is drawn.
			blockText(ctx.streaming!.block);
		}

		const drawn = seen.filter(([text], index) => index === 0 || text !== seen[index - 1]![0]);
		expect(drawn).toEqual(deltas.map(text => [text, true]));
	});

	it("hands renderers the full text at once when they are enabled during a smooth reveal", async () => {
		let renderers: AssistantTextRenderer[] = [];
		const seen: string[] = [];
		const { ctx, controller, update } = await startReply(() => renderers);
		await update(FULL); // a reveal backlog is now pending

		renderers = [
			({ text }) => {
				seen.push(text);
				return undefined;
			},
		];
		controller.applyAssistantTextRenderers();
		vi.advanceTimersByTime(200);
		blockText(ctx.streaming!.block);

		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every(text => text === FULL)).toBe(true);
	});

	it.each([
		// A text terminal: omp types the reply out, so the delta waits for reveal ticks.
		[false, false],
		// Tern renders natively and paces streamed `md` itself: omp hands over the text as it arrives.
		[true, true],
	])("on a native surface (%p) draws a delta whole: %p", async (native, whole) => {
		const ctx = createInteractiveModeContext();
		vi.spyOn(ctx.shell, "native").mockReturnValue(native);
		const controller = new EventController(ctx);
		try {
			await emit(controller, "message_start", { message: assistant("") });
			const view = ctx.streaming!;
			await emit(controller, "message_update", { message: assistant(FULL) });
			const block = view.message.peek()?.content[0];
			expect(block?.type === "text" && block.text === FULL).toBe(whole);
		} finally {
			controller.dispose();
		}
	});
});
