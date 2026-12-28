/**
 * `changes.open` on the composer (the terminal's own button for the session's changes): the view opens
 * over the session, whatever it is doing, and the unsent draft is there afterwards.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { CollabGuestLink } from "../../src/collab/guest";
import { HistoryStorage } from "../../src/session/history-storage";
import * as sessionChanges from "../../src/session/session-changes/types";
import { useModeHarness } from "../helpers/tcodingagen19";
import { type NativeNode, nativeShell } from "../helpers/native-shell";

const h = useModeHarness();
afterEach(() => HistoryStorage.close());

const turn = async (): Promise<void> => {
	for (let i = 0; i < 12; i++) await setImmediate();
};

/** What {@link container} reads of a native shell. */
interface NativeTree {
	node(kind: string, key?: string): NativeNode;
	children(parent: NativeNode): NativeNode[];
}

/** The composer's container: the dock's slot of the same key holds it. */
function container(ui: NativeTree): NativeNode {
	const found = ui.children(ui.node("col", "composer")).find(node => node.p.role === "omp.editor");
	if (!found) throw new Error("No composer in the native document");
	return found;
}

it("opens one view over a draft during a turn and gives the draft back", async () => {
	await using ui = await nativeShell(h.mode.shell);
	const open = vi.spyOn(sessionChanges, "openSessionChanges").mockImplementation(() => ({
		unread: 0,
		async *groups() {},
		openRemote: vi.fn(),
		files: vi.fn(),
		diff: vi.fn(),
		commits: vi.fn(),
	}));
	const prompt = vi.spyOn(h.session, "prompt");
	Object.defineProperty(h.session, "isStreaming", { configurable: true, get: () => true });
	const composer = h.mode.composer;
	composer.setText("half a thought");
	composer.pendingImages.push({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" });
	const draft = () => structuredClone({ text: composer.text(), images: composer.pendingImages });
	const before = draft();

	const field = container(ui);
	expect(field.p.changes).toBe(true);
	const press = (): void => ui.send({ ev: "action", sf: ui.sf, id: field.id, act: "changes.open" });
	press();
	await turn();
	press();
	await turn();
	expect(open).toHaveBeenCalledTimes(1);
	expect(ui.node("button", "workers")).toBeDefined();
	ui.type("q");
	await turn();

	expect(h.mode.shell.overlays.open()).toBe(false);
	expect(draft()).toEqual(before);
	expect(prompt).not.toHaveBeenCalled();
	press();
	await turn();
	expect(open).toHaveBeenCalledTimes(2);
});

it("does not offer the view to a collab guest, whose machine has no records", async () => {
	await using ui = await nativeShell(h.mode.shell);
	expect(container(ui).p.changes).toBe(true);
	h.mode.setCollabGuest({} as CollabGuestLink);
	h.mode.statusLine.setCollabStatus({ role: "guest", participantCount: 2 });
	await turn();
	expect(container(ui).p.changes).toBeUndefined();
});
