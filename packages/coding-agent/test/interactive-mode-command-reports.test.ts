import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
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

	it("does not open a context report whose transcript was reset while its estimate was pending", async () => {
		goNative();
		const pending = h.mode.handleContextCommand();
		h.mode.resetTranscript();
		await pending;

		expect(h.mode.shell.overlays.open()).toBe(false);
	});
});
