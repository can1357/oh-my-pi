import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgSnapcompactSystemPrompt } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { withTimeout } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { useModeHarness } from "./helpers/tcodingagen19";

/** Whether `node` is `root` or inside it. */
function within(root: UiNode, node: UiNode | null): boolean {
	return node !== null && (root === node || root.children().some(child => within(child, node)));
}

/** A node as the native backend describes it. */
interface Described {
	readonly scroll?: unknown;
	readonly c?: readonly Described[];
}

const nodes = (root: Described): Described[] => [root, ...(root.c ?? []).flatMap(nodes)];

describe("InteractiveMode command reports", () => {
	// Reports and sheets run on the shell: keys reach them through the terminal.
	const h = useModeHarness({ terminal: { columns: 100, rows: 40 }, startTerminal: true });
	let streaming = true;

	beforeEach(() => {
		streaming = true;
		Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => streaming });
		h.mode.isInitialized = true;
	});
	afterEach(() => HistoryStorage.close());

	/** Natively, reports open as sheets (Tern). */
	const goNative = () => {
		vi.spyOn(h.mode.shell, "native").mockReturnValue(true);
		streaming = false;
	};
	const report = () => h.mode.shell.dock.slot("report");

	it("docks a short report above the editor without touching the streaming transcript; Esc removes it", async () => {
		const { mode, term } = h;
		const streamedReply = mode.present(() => jsx("text", { text: "agent is streaming" }), { live: true });
		mode.shell.focus(mode.composer.field);
		new InputController(mode).setupKeyHandlers();
		const abort = vi.spyOn(h.session, "abort");

		mode.handleToolsCommand();

		expect(mode.shell.transcript.blocks()).toEqual([streamedReply]);
		await term.waitFor(screen => screen.some(row => row.includes("Available Tools")));
		// The editor keeps focus: typing still goes to the prompt.
		expect(mode.shell.focused()).toBe(mode.composer.field);

		// The editor's Esc closes the report before it would interrupt the streaming turn.
		term.press("escape");
		await term.waitFor(() => !report().occupied());
		expect(abort).not.toHaveBeenCalled();
		expect(mode.shell.transcript.blocks()).toEqual([streamedReply]);
	});

	it("scrolls a full-page changelog in both directions with terminal wheel input", async () => {
		const { mode, term } = h;
		await mode.handleChangelogCommand("last");
		await term.waitFor(screen => screen.some(row => row.includes("Last Release")));
		expect(term.engine.isMainScreen).toBe(false);
		const top = term.screen();

		term.mouse({ x: 5, y: 6, button: "wheel-down" });
		await term.waitFor(screen => screen[2] !== top[2]);
		expect(term.screen()[2]).toBe(top[3]);
		term.mouse({ x: 5, y: 6, button: "wheel-up" });
		await term.waitFor(screen => screen[2] === top[2]);
		expect(term.screen()).toEqual(top);

		term.press("escape");
		await term.waitFor(() => term.engine.isMainScreen);
	});

	it("scrolls the open /context entry without leaving it", async () => {
		const { mode, session, term } = h;
		session.agent.setSystemPrompt([Array.from({ length: 60 }, (_, i) => `Context source line ${i}`).join("\n")]);
		await mode.handleContextCommand();
		await term.waitFor(screen => screen.some(row => row.includes("Context ·")));
		term.press("enter");
		await term.waitFor(screen => screen.some(row => row.includes("Context source line 0")));
		const top = term.screen();

		term.mouse({ x: 5, y: 5, button: "wheel-down" });
		await term.waitFor(screen => screen[1]?.includes("Context source line 0"));
		expect(term.screen()[2]).toContain("Context source line 1");
		term.mouse({ x: 5, y: 5, button: "wheel-up" });
		await term.waitFor(screen => screen[1] === top[1]);
		expect(term.screen()).toEqual(top);
	});

	it("natively opens reports as focused sheets like /usage whose long bodies scroll; Esc closes them", async () => {
		const { mode, term } = h;
		goNative();
		const sheet = () => mode.shell.overlays.top();
		const tree = () => {
			const node = sheet()?.node;
			return node ? (describeTree(node, staticEnvironment(currentTheme())) as Described) : undefined;
		};

		mode.handleToolsCommand();
		expect(tree()).toMatchObject({ k: "overlay", p: { size: "lg", modal: true } });
		expect(within(sheet()!.node, mode.shell.focused())).toBe(true);
		expect(mode.shell.transcript.blocks()).toHaveLength(0);
		expect(report().occupied()).toBe(false);

		// A second report replaces the first sheet instead of stacking.
		const first = sheet();
		await mode.handleChangelogCommand("full");
		expect(first?.closed).toBe(true);
		expect(mode.shell.overlays.nodes()).toHaveLength(1);
		// The sheet body is the terminal's scroller; Page Down reaches it as a scroll request.
		const bodyScroll = () => {
			const root = tree();
			return root && nodes(root).find(node => node.scroll !== undefined)?.scroll;
		};
		expect(bodyScroll()).toBeUndefined();
		for (const n of [1, 2]) {
			term.press("pagedown");
			await term.settle();
			expect(bodyScroll()).toEqual({ by: "page-down", n });
		}

		term.press("escape");
		await term.waitFor(() => !mode.shell.overlays.open());
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("closes an open native report sheet when the transcript is reset for another session", async () => {
		goNative();
		await h.mode.handleContextCommand();
		expect(h.mode.shell.overlays.open()).toBe(true);

		h.mode.resetTranscript();

		expect(h.mode.shell.overlays.open()).toBe(false);
		expect(h.mode.shell.focused()).toBe(h.mode.composer.field);
	});

	it.each(["history", "transcript reset"])(
		"opens a context report after font resolution only if no reset intervened: %s",
		async change => {
			goNative();
			const { mode, session } = h;
			cfgSnapcompactSystemPrompt.override(session.settings, "all");
			const entered = Promise.withResolvers<void>();
			const frames = Promise.withResolvers<number>();
			vi.spyOn(snapcompact, "frames").mockImplementation(() => {
				entered.resolve();
				return frames.promise;
			});

			const pending = mode.handleContextCommand();
			try {
				await withTimeout(entered.promise, 2000, "context report did not begin resolving a font");
				if (change === "history") session.agent.appendMessage({ role: "user", content: "New turn", timestamp: 0 });
				else mode.resetTranscript();
			} finally {
				frames.resolve(1);
				await pending;
			}

			expect(mode.shell.overlays.open()).toBe(change === "history");
		},
	);
});
