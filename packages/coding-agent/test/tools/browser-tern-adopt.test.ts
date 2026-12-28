import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { acquireBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import {
	acquireTab,
	getTabsMapForTest,
	releaseTab,
	runInTab,
} from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { pickTernBlock, type TernBlockEntry } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/blocks";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { isolateEnv } from "../helpers/Ucodingagen6";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "./tern-fake-daemon";

const PANE = 3;

/** The window's browser blocks as the `blocks` op lists them. */
const BLOCKS = [
	{ block: 5, url: "https://docs.example/a", title: "Docs A", owner: null, shown: false, driven: false },
	{ block: 6, url: "https://docs.example/b", title: "Docs B", owner: PANE, shown: true, driven: true },
	{ block: 7, url: "https://docs.example/c", title: "Docs C", owner: null, shown: true, driven: false },
];

interface WindowOptions {
	shown: boolean;
	release?: FakeAnswer;
	closed?: Set<number>;
	/** Whether a `goto` commits its page; none ever finishes loading. */
	arrives?: boolean;
}

let daemon: FakeDaemon | undefined;
const opened: string[] = [];

afterEach(async () => {
	for (const name of opened.splice(0)) await releaseTab(name, { kill: false }).catch(() => undefined);
	await daemon?.close();
	daemon = undefined;
});

/**
 * A Tern window with {@link BLOCKS}; a PiP `open` makes block 9 (listed while
 * open). `state` reports `shown`; `release` answers `release` (an older Tern:
 * `invalid`). Once `closed` holds a block, every op on it answers `not_found`.
 */
async function startWindow(opts: WindowOptions): Promise<FakeDaemon> {
	let seq = 0;
	let pip = false;
	let going: string | undefined;
	daemon = await startFakeDaemon((op): FakeAnswer => {
		if (typeof op.block === "number" && opts.closed?.has(op.block)) {
			return { error: { kind: "not_found", message: `no browser block ${op.block} in this window` } };
		}
		switch (op.op) {
			case "blocks": {
				const own = { block: 9, url: "about:blank", title: "", owner: PANE, shown: true, driven: true };
				const blocks = pip ? [...BLOCKS, own] : BLOCKS;
				return { ok: { blocks: blocks.filter(entry => !opts.closed?.has(entry.block)) } };
			}
			case "open":
				pip = true;
				return { ok: { block: 9, url: "about:blank" } };
			case "goto":
				going = String(op.url);
				return { ok: {} };
			case "events": {
				if (going !== undefined) {
					const committed = opts.arrives ? [{ seq: ++seq + 40, type: "committed", url: going }] : [];
					opts.arrives = false;
					return { ok: { events: committed, next: seq + 40, dropped: 0 } };
				}
				// A PiP's initial about:blank load; an adopted block's old events are skipped by `next`.
				const events = op.after === 0 && op.block === 9 ? [{ seq: ++seq, type: "loaded", url: "about:blank" }] : [];
				return { ok: { events, next: seq + (op.block === 9 ? 0 : 40), dropped: 0 } };
			}
			case "state": {
				const { url = "about:blank", title = "" } = BLOCKS.find(entry => entry.block === op.block) ?? {};
				const loading = going !== undefined;
				return { ok: { url: going ?? url, title, loading, shown: opts.shown, width: 800, height: 600 } };
			}
			case "eval":
				// The kit's `frames`: no child frames.
				return { ok: { value: { value: [] } } };
			case "release":
				return opts.release ?? { ok: {} };
			default:
				return { ok: {} };
		}
	});
	return daemon;
}

/** Starts {@link startWindow} and acquires a Tern browser on it. */
async function ternBrowser(opts: WindowOptions) {
	const fake = await startWindow(opts);
	const browser = await acquireBrowser({ kind: "tern", socketPath: fake.socketPath, pane: PANE }, { cwd: "/tmp" });
	return { fake, browser };
}

function opsFor(fake: FakeDaemon, block: number): string[] {
	return fake.requests.filter(request => request.op.block === block).map(request => String(request.op.op));
}

function ternSession(settings = Settings.isolated()): ToolSession {
	return { cwd: "/tmp", hasUI: false, getSessionFile: () => null, getSessionSpawns: () => null, settings };
}

function entry(block: number, fields: Partial<TernBlockEntry>): TernBlockEntry {
	return { block, url: "https://x.example/", title: "", owner: null, shown: undefined, driven: undefined, ...fields };
}

describe("pickTernBlock", () => {
	it("matches an id exactly, else a URL/title substring in any case", () => {
		const blocks = [entry(12, { url: "https://a.example/12" }), entry(4, { title: "GitHub Issues" })];
		expect(pickTernBlock(blocks, "4")?.block).toBe(4);
		expect(pickTernBlock(blocks, "github")?.block).toBe(4);
		expect(pickTernBlock(blocks, "A.EXAMPLE")?.block).toBe(12);
		expect(pickTernBlock(blocks, "missing")).toBeUndefined();
	});

	it("prefers a block on screen, then the user's own, then the first", () => {
		const hidden = entry(1, { shown: false, driven: false });
		const shownDriven = entry(2, { shown: true, driven: true });
		const shownOwn = entry(3, { shown: true, driven: false });
		expect(pickTernBlock([hidden, shownDriven, shownOwn], "x.example")?.block).toBe(3);
		expect(pickTernBlock([hidden, shownDriven], "x.example")?.block).toBe(2);
		// An older Tern says neither: the first match.
		expect(pickTernBlock([entry(8, {}), entry(9, {})], "x.example")?.block).toBe(8);
	});

	it("never matches a block another omp tab drives", () => {
		const blocks = [entry(1, { shown: true }), entry(2, { shown: false })];
		expect(pickTernBlock(blocks, "x.example", new Map([[1, "docs"]]))?.block).toBe(2);
		expect(pickTernBlock(blocks, "1", new Map([[1, "docs"]]))).toBeUndefined();
	});
});

describe("Tern block adoption", () => {
	it("drives the matching block without opening one, and releases it on close without closing it", async () => {
		const { fake, browser } = await ternBrowser({ shown: true });
		opened.push("adopt-release");
		const { tab } = await acquireTab("adopt-release", browser, { target: "docs", timeoutMs: 5_000 });
		expect(tab.targetId).toBe("7");
		expect(tab.info.url).toBe("https://docs.example/c");
		await releaseTab("adopt-release", { kill: false });
		const ops = fake.requests.map(request => String(request.op.op));
		expect(ops).not.toContain("open");
		expect(ops).not.toContain("close");
		// Only the options the caller gave: no dialog policy, no viewport.
		const blockOps = opsFor(fake, 7);
		expect(blockOps).not.toContain("dialogs");
		expect(blockOps).not.toContain("viewport");
		expect(blockOps).toContain("scripts");
		expect(blockOps.at(-1)).toBe("release");
	});

	it("clears its scripts instead on a Tern without release", async () => {
		const release = { error: { kind: "invalid", message: 'unknown web call "release"' } } as const;
		const { fake, browser } = await ternBrowser({ shown: true, release });
		opened.push("adopt-old");
		await acquireTab("adopt-old", browser, { target: "6", timeoutMs: 5_000 });
		await releaseTab("adopt-old", { kill: false });
		const last = fake.requests.filter(request => request.op.block === 6).at(-1)?.op;
		expect(last).toEqual({ op: "scripts", block: 6, scripts: [] });
		expect(opsFor(fake, 6)).not.toContain("close");
	});

	it("closes a tab whose block the window no longer has and says how to reopen it", async () => {
		const closed = new Set<number>();
		const { browser } = await ternBrowser({ shown: true, closed });
		opened.push("pip-gone");
		await acquireTab("pip-gone", browser, { timeoutMs: 5_000 });
		closed.add(9);
		const session = ternSession();
		const failure = await runInTab("pip-gone", {
			code: "return await tab.title();",
			timeoutMs: 5_000,
			session,
		}).catch((error: unknown) => error);
		expect(String(failure)).toContain(
			'Tab "pip-gone" is gone: its Tern browser block 9 is no longer in this Tern window',
		);
		expect(String(failure)).toContain('browser.targets({ app: "tern" })');
		expect(getTabsMapForTest().has("pip-gone")).toBe(false);
		await expect(runInTab("pip-gone", { code: "return 1;", timeoutMs: 5_000, session })).rejects.toThrow(
			/Tab "pip-gone" was killed: its Tern browser block 9 is no longer in this Tern window/,
		);
	});

	it("fails a target no block matches, listing the window's blocks, and touches none", async () => {
		const { fake, browser } = await ternBrowser({ shown: true });
		const failure = await acquireTab("adopt-none", browser, { target: "nowhere", timeoutMs: 5_000 }).catch(
			(error: unknown) => error,
		);
		expect(String(failure)).toContain('5 "Docs A" https://docs.example/a (docked, not on screen)');
		expect(String(failure)).toContain(
			'6 "Docs B" https://docs.example/b (picture-in-picture over block 3, on screen',
		);
		expect(fake.requests.map(request => String(request.op.op))).toEqual(["blocks"]);
	});
});

describe("Tern open of a page that never finishes loading", () => {
	const url = "https://slow.example/page?sig=marker";

	it.each([
		["a new PiP", undefined, "close"],
		["an adopted block", "docs", "release"],
	])("keeps the tab of %s once the page arrived, and only then", async (_case, target, undo) => {
		for (const arrives of [true, false]) {
			const { fake, browser } = await ternBrowser({ shown: true, arrives });
			opened.push("slow");
			const failure = await acquireTab("slow", browser, { url, target, timeoutMs: 1_000 }).catch(String);
			expect(getTabsMapForTest().has("slow")).toBe(arrives);
			expect(fake.requests.some(request => request.op.op === undo)).toBe(!arrives);
			if (arrives) {
				expect(failure).toContain('https://slow.example/page arrived, but the wait for "load" did not finish');
				expect(failure).toContain('reach it with browser.tab("slow")');
				expect(failure).not.toContain("marker");
			}
			await releaseTab("slow", { kill: false });
			await fake.close();
		}
	});

	it("opens a PiP at about:blank without a goto, which a Tern web view would never load", async () => {
		const { fake, browser } = await ternBrowser({ shown: true });
		opened.push("blank");
		await acquireTab("blank", browser, { url: "about:blank", timeoutMs: 1_000 });
		expect(fake.requests.map(request => request.op.op)).not.toContain("goto");
	});
});

describe("Tern open result", () => {
	// PI_TERMINAL_OWNER_PID: a test run from an interactive omp's bash tool inherits that omp's claim on the pane.
	isolateEnv(["TERN_PANE_SOCKET", "TERN_PANE", "PI_BROWSER_TERN", "PI_TERMINAL_OWNER_PID"]);

	async function open(fake: FakeDaemon, name: string, target?: string): Promise<string> {
		process.env.TERN_PANE_SOCKET = fake.socketPath;
		process.env.TERN_PANE = String(PANE);
		const session = ternSession(
			Settings.isolated({ "browser.enabled": true, "browser.relay": false, "tools.maxTimeout": 0 }),
		);
		opened.push(name);
		const result = await createBrowserPrelude(session).invoke(
			{ action: "open", name, timeout: 5, ...(target ? { target } : {}) },
			{ session, toolCallId: "tern-open-result" },
		);
		return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
	}

	it("tells the agent a PiP is not on screen and where it shows", async () => {
		const text = await open(await startWindow({ shown: false }), "hidden-pip");
		expect(text).toStartWith('Opened tab "hidden-pip" on Tern browser picture-in-picture (pane 3)');
		expect(text).toContain("Not on screen");
		expect(text).toContain("this omp pane (block 3)");
	});

	it("names the user's adopted block and that closing releases it", async () => {
		const text = await open(await startWindow({ shown: true }), "adopted", "Docs C");
		expect(text).toStartWith('Opened tab "adopted" on the user\'s Tern browser block 7 (docked)');
		expect(text).toContain("user's own Tern browser block 7");
		expect(text).toContain("releases it");
		expect(text).not.toContain("Not on screen");
	});
});
