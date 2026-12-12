/**
 * The working row's session accent follows the session mid-run, as the old loader re-read it per
 * frame: a rename recolors the running row, and turning `statusLine.sessionAccent` off drops it.
 */
import { describe, expect, it } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStatusLineSessionAccent } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { useModeHarness } from "./helpers/tcodingagen19";

function find(node: UiNode, role: string): UiNode | undefined {
	if (node.props().role === role) return node;
	for (const child of node.children()) {
		const found = find(child, role);
		if (found) return found;
	}
	return undefined;
}

describe("working row session accent", () => {
	const h = useModeHarness();

	/** The running row's terminal accent (its main hex), or undefined without one. */
	const accent = (): string | undefined => {
		const row = h.mode.shell.surface
			.dock()
			.map(node => find(node, "omp.working"))
			.find(node => node !== undefined);
		if (!row) throw new Error("expected the working row");
		return (row.props() as { term?: { accent?: { main: string } } }).term?.accent?.main;
	};

	it("recolors the running row when the session is renamed, and drops the accent when it is turned off", async () => {
		const { mode, session } = h;
		await mode.init({ suppressWelcomeIntro: true });
		await session.sessionManager.setSessionName("Audit the parser", "user");
		mode.ensureWorkingRow();
		const first = accent();
		expect(first).toMatch(/^#/);

		await session.sessionManager.setSessionName("Ship the renderer", "user");
		const renamed = accent();
		expect(renamed).toMatch(/^#/);
		expect(renamed).not.toBe(first);

		cfgStatusLineSessionAccent.set(settings, false);
		mode.statusLine.reloadSettings();
		expect(accent()).toBeUndefined();
		mode.clearWorking();
	});
});
