/** @jsxImportSource @oh-my-pi/pi-tui */
/** The keys of a shown `/btw` answer beside the keys the terminal and the transcript already use. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createRoot, type UiNode } from "@oh-my-pi/pi-tui";
import { decodeKey } from "@oh-my-pi/pi-tui/driver/input/keys";
import { getKeybindings, KeybindingsManager, setKeybindings } from "../../src/config/keybindings/keybindings";
import { InputController } from "../../src/modes/controllers/input-controller";
import { BtwPanel, BtwPanelState } from "../../src/ui/overlays/panels/btw-panel";
import * as clipboard from "../../src/utils/clipboard";
import { nodeText } from "../helpers/btw-ui";
import { createModeTerminal } from "../helpers/mode-terminal";
import { createInputContext } from "../helpers/tcodingagen16";
import { keyEvent } from "../helpers/input-harness";
import { key, sendKey } from "../ui/composer/harness";

afterEach(() => vi.restoreAllMocks());

describe("/btw answer panel keys", () => {
	it.each([false, true])("act on their chords, not on Option+arrows or bare letters (kitty %p)", kitty => {
		const ran: string[] = [];
		const state = new BtwPanelState();
		state.setAnswer("The answer.");
		state.markComplete();
		const panel = createRoot(() => (
			<BtwPanel
				question="Why?"
				state={state}
				canFollowUp={() => true}
				onBranch={() => ran.push("branch")}
				onFollowUp={() => ran.push("follow-up")}
				onCopy={() => ran.push("copy")}
			/>
		)) as UiNode;
		const send = (...raws: string[]) => {
			for (const raw of raws) panel.handlers.onKey?.(decodeKey(raw, { kitty, backspaceIsCtrl: false })!);
		};
		send("\x1bb", "\x1bf", "\x1bB", "\x1bF", "\x1b[1;3D", "\x1b[1;3C", "b", "c", "f");
		expect(ran).toEqual([]);
		send("\x1bj", "\x1bq", "\x1bc");
		expect(ran).toEqual(["branch", "follow-up", "copy"]);
	});

	it("follow the keymap: a remapped key acts and is hinted, an unbound action does neither", () => {
		const loaded = getKeybindings();
		setKeybindings(
			KeybindingsManager.inMemory({ "app.btw.branch": "f7", "app.btw.copy": [], "app.btw.inject": "f8" }),
		);
		try {
			const ran: string[] = [];
			const state = new BtwPanelState();
			state.setAnswer("The answer.");
			state.markComplete();
			const panel = createRoot(() => (
				<BtwPanel
					question="Why?"
					state={state}
					canFollowUp={() => true}
					canInject={() => true}
					onBranch={() => ran.push("branch")}
					onFollowUp={() => ran.push("follow-up")}
					onCopy={() => ran.push("copy")}
					onInject={() => ran.push("inject")}
				/>
			)) as UiNode;
			const text = nodeText(panel);
			expect(text).toMatch(/F7\s+to branch/);
			expect(text).toMatch(/F8\s+to steer/);
			expect(text).toMatch(/Q\s+to follow up/);
			expect(text).not.toContain("to copy");
			for (const id of ["alt+j", "alt+c", "alt+i", "f7", "alt+q", "f8"]) panel.handlers.onKey?.(keyEvent(id));
			expect(ran).toEqual(["branch", "follow-up", "inject"]);
		} finally {
			setKeybindings(loaded);
		}
	});
});

describe("Alt+C with a /btw answer shown", () => {
	it("copies the transcript selection when there is one, else the answer", async () => {
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const term = createModeTerminal({ columns: 60, rows: 16 });
		const { frame } = term;
		frame.screen.set("fullscreen");
		frame.copyOnSelect.set(false);
		await term.start();
		try {
			const t = createInputContext({ ctx: { composer: frame.composer } });
			t.fn.canCopyBtw.mockReturnValue(true);
			new InputController(t.ctx).setupKeyHandlers();
			frame.shell.transcript.append(() => <text text="selected words" />);
			await term.waitFor(screen => screen.some(row => row.includes("selected words")));

			sendKey(frame.composer.node, frame.composer.field, key("\x1bc"));
			expect(t.fn.handleBtwCopyKey).toHaveBeenCalledTimes(1);
			expect(copy).not.toHaveBeenCalled();

			const row = term.screen().findIndex(line => line.includes("selected words")) + 1;
			const col = term.screen()[row - 1]!.indexOf("selected") + 1;
			term.feed(`\x1b[<0;${col};${row}M\x1b[<32;${col + 7};${row}M\x1b[<0;${col + 7};${row}m`);
			await term.settle();
			sendKey(frame.composer.node, frame.composer.field, key("\x1bc"));
			expect(copy.mock.calls.map(([text]) => text)).toEqual(["selected"]);
			expect(t.fn.handleBtwCopyKey).toHaveBeenCalledTimes(1);
		} finally {
			await frame.shell.stop();
			term.dispose();
		}
	});
});
