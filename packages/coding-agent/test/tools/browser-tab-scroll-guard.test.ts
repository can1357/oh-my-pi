import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { RunOutput } from "@oh-my-pi/pi-coding-agent/tools/browser/run-output";
import { TernTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/tern-tab";
import { TernSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/wire";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { type FakeDaemon, startFakeDaemon } from "./tern-fake-daemon";

let daemon: FakeDaemon | undefined;
let client: TernSocketClient | undefined;

afterEach(async () => {
	client?.close();
	await daemon?.close();
});

/** A tab on a fake Tern daemon that answers every op, so only argument handling can fail a call; returns its wheel steps. */
async function openTab(): Promise<{ tab: TernTab; wheels: () => Array<Record<string, unknown>> }> {
	const fake = await startFakeDaemon(op => {
		// The viewport centre a page scroll wheels over comes from the kit's `geometry` read.
		if (op.op === "eval" && Array.isArray(op.args) && op.args[0] === "geometry") {
			return { ok: { value: { value: { innerWidth: 800, innerHeight: 600 } } } };
		}
		return { ok: {} };
	});
	daemon = fake;
	client = new TernSocketClient({ socketPath: fake.socketPath });
	const tab = new TernTab({
		client,
		block: 7,
		name: "main",
		viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
	});
	tab.setRunContext({
		timeoutMs: 5_000,
		deadline: Date.now() + 5_000,
		signal: new AbortController().signal,
		session: { cwd: os.tmpdir() },
		output: new RunOutput(),
		screenshots: [],
	});
	const wheels = () =>
		fake.requests.flatMap(({ op }) =>
			Array.isArray(op.events)
				? op.events.filter((event): event is Record<string, unknown> => isRecord(event) && event.type === "wheel")
				: [],
		);
	return { tab, wheels };
}

describe("tab.scroll() argument guard", () => {
	// Issue #19161: `{direction, amount}` carries no delta key, so it read as (0, 0) and silently scrolled nothing.
	it.each([
		["down", "tab.scroll(0, 600)"],
		["up", "tab.scroll(0, -600)"],
		["left", "tab.scroll(-600, 0)"],
		["right", "tab.scroll(600, 0)"],
	])("rejects {direction: %p, amount} and names %p", async (direction, suggestion) => {
		const { tab, wheels } = await openTab();
		const failure = String(await tab.scroll({ direction, amount: 600 }).catch((error: unknown) => error));
		expect(failure).toContain("tab.scroll() takes pixel deltas as numbers: (dx, dy) or ({x, y})");
		expect(failure).toContain(suggestion);
		expect(wheels()).toEqual([]);
	});

	it("keeps scrolling for the documented delta shapes", async () => {
		const { tab, wheels } = await openTab();
		await tab.scroll(0, 600);
		await tab.scroll({ y: 300 });
		expect(wheels().map(wheel => [wheel.dx, wheel.dy])).toEqual([
			[0, 600],
			[0, 300],
		]);
	});
});
