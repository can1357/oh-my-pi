/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A dialog in the composer's place that hands its keys to a node inside it (a list, a field) and then rebuilds
 * that node keeps taking keys: focus follows the dialog's focus selector instead of staying on the dropped node,
 * where no key reaches any handler of the dialog.
 */
import { afterEach, expect, it, vi } from "bun:test";
import { type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { findNode } from "../src/ui/node-tree";
import { useModeHarness } from "./helpers/tcodingagen19";

const h = useModeHarness({ terminal: { columns: 120, rows: 24 }, settingsOverrides: { "git.enabled": false } });
afterEach(() => vi.restoreAllMocks());

async function start(): Promise<void> {
	// init() defers startup work behind a quiet timer that ends with the model-connection prewarm: let it land first.
	const startupRan = Promise.withResolvers<void>();
	vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
	await h.mode.init({ suppressWelcomeIntro: true });
	void h.mode.getUserInput();
	await startupRan.promise;
	await h.term.settle();
}

it("keeps a dialog's keys after each key rebuilds the node its focus selector picked", async () => {
	await start();
	const step = signal(0);
	const keys: string[] = [];
	const dialog = h.mode.showEditorAreaDialog(
		() => (
			<col
				onKey={(key: KeyEvent) => {
					keys.push(key.id);
					step.set(step.peek() + 1);
					return true;
				}}
			>
				{() => <input key={`step-${step()}`} placeholder={`step ${step()}`} />}
			</col>
		),
		{ focus: root => findNode(root, node => node.kind === "input") ?? root },
	);

	for (const key of ["a", "b", "c"]) {
		h.term.press(key);
		await h.term.settle();
	}
	expect(keys).toEqual(["a", "b", "c"]);
	expect(h.mode.composer.text()).toBe("");
	dialog.close();
});
