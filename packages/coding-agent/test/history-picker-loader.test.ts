/**
 * A history picker's first paint can take hundreds of milliseconds on a long session: the
 * terminal first presents a frame saying the history is loading, in the composer hint's place,
 * and the next frame shows the picker.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { jsx } from "@oh-my-pi/pi-tui";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useModeHarness } from "./helpers/tcodingagen19";

const LOADER = "Loading the session history";
const PICKER = "pick the point to continue from";

const h = useModeHarness({ terminal: { columns: 120, rows: 32 }, settingsOverrides: { "git.enabled": false } });
afterEach(() => vi.restoreAllMocks());

/** Append `count` prompt/answer exchanges to the session's branch. */
function appendExchanges(count: number): void {
	for (let index = 0; index < count; index++) {
		h.session.sessionManager.appendMessage({ role: "user", content: `prompt ${index}`, timestamp: 2 * index + 1 });
		h.session.sessionManager.appendMessage({
			...createAssistantMessage(`answer ${index}`),
			timestamp: 2 * index + 2,
		});
	}
}

/** A long history: the rewind picker's paint takes a while. */
const LONG = 200;

async function start(exchanges: number): Promise<void> {
	appendExchanges(exchanges);
	// init() defers startup work (status bar finish, prewarms) behind a quiet timer that ends with the
	// model-connection prewarm. Let it land first, or its repaint races the frames under test.
	const startupRan = Promise.withResolvers<void>();
	vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
	await h.mode.init({ suppressWelcomeIntro: true });
	await h.mode.renderInitialMessages();
	void h.mode.getUserInput();
	await startupRan.promise;
	await h.term.settle();
}

it("says the history is loading in the composer hint's place, then shows the picker in the next frame", async () => {
	await start(LONG);
	const steady = h.term.screen();

	// The memory terminal feeds the screen as frames are written: each entry is the screen one frame left.
	const screens: string[][] = [];
	const stopWatching = h.mode.shell.host!.onFrame(() => screens.push(h.term.screen()));
	await h.mode.showUserMessageSelector();
	await h.mode.shell.nextFrame();
	stopWatching();

	// The loading frame moves nothing: it differs from the screen before it in one row, the composer's.
	const loading = screens.at(-2)!;
	expect(loading).toHaveLength(steady.length);
	const changed = loading.flatMap((row, index) => (row === steady[index] ? [] : [row]));
	expect(changed).toHaveLength(1);
	expect(changed[0]).toContain(LOADER);
	expect(loading.join("\n")).not.toContain(PICKER);

	// The picker's first frame directly follows it.
	const picker = screens.at(-1)!.join("\n");
	expect(picker).toContain(PICKER);
	expect(picker).not.toContain(LOADER);
});

it("opens a short history's picker at once, with no loading frame", async () => {
	await start(1);
	const screens: string[][] = [];
	const stopWatching = h.mode.shell.host!.onFrame(() => screens.push(h.term.screen()));
	void h.mode.showUserMessageSelector();
	// Opened before any frame: the keys that follow go to the picker.
	expect(h.mode.shell.overlays.open()).toBe(true);
	await h.mode.shell.nextFrame();
	stopWatching();
	expect(screens.some(screen => screen.join("\n").includes(LOADER))).toBe(false);
});

it("opens the picker over a dialog in the composer's place, whose frame never reads the notice", async () => {
	await start(LONG);
	h.mode.showEditorAreaDialog(() => jsx("text", { text: "a dialog" }));
	await h.term.settle();
	// Nothing on screen reads the notice: the wait asks for its frame instead of waiting on the next change.
	const opening = h.mode.showUserMessageSelector();
	expect(h.mode.shell.overlays.open()).toBe(false);
	await opening;
	expect(h.mode.shell.overlays.open()).toBe(true);
});

it("opens one picker for repeated requests while the first waits for its loading frame", async () => {
	await start(LONG);
	// Esc Esc twice in one terminal read: the composer still holds the keys until the picker opens.
	const first = h.mode.showUserMessageSelector();
	expect(h.mode.shell.overlays.open()).toBe(false);
	await Promise.all([first, h.mode.showUserMessageSelector()]);
	expect(h.mode.shell.overlays.nodes()).toHaveLength(1);
});
