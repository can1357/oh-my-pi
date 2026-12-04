import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import {
	ClickRefusedError,
	clickElement,
	clickQueryHandlerText,
	ElementDetachedError,
	fillViaHandle,
	isClickActionable,
	resolveActionableQueryHandlerClickTarget,
	setElementChecked,
	TypingInterruptedError,
	withLiveElement,
} from "@oh-my-pi/pi-coding-agent/tools/browser/interactions";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { normalizeSelectOptions } from "@oh-my-pi/pi-coding-agent/tools/browser/select-options";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { TERN_KIT_SOURCE } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/page-kit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { rejectionOf } from "../helpers/rejection";
import { chromiumAvailable } from "./chromium-probe";
import type { ElementHandle, Page } from "puppeteer-core";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
// The platform's editing modifier; on macOS its shortcuts only edit when the key-down names the command.
const SHORTCUT = process.platform === "darwin" ? "Meta" : "Control";
const comboHtml = `<!doctype html><textarea id="area">hello world</textarea><input id="field"><input id="paste">
<iframe id="inner" srcdoc='<!doctype html><textarea id="deep">nested text</textarea>'></iframe>`;
// Page code that installs the Tern page kit, which is plain page script, so its aim points are checked on the page.
const INSTALL_TERN_KIT = `await tab.evaluate(${JSON.stringify(`(function () {\n${TERN_KIT_SOURCE}\n})()`)});`;
let tempDir = "";
let uploadPath = "";

function valueFrom<T>(result: { details?: unknown }): T {
	const details = result.details;
	if (!details || typeof details !== "object") throw new Error("Browser result did not include details");
	return ("value" in details ? details.value : undefined) as T;
}

function makeSession(): ToolSession {
	return {
		cwd: tempDir,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			// Managed Chromium, whether or not omp's WebKit engine is installed on this machine.
			"browser.webkit": false,
			"browser.enabled": true,
			"browser.headless": true,
			"browser.cmux": false,
			"browser.tern": false,
			"tools.maxTimeout": 0,
		}),
	};
}

interface OpenTab {
	/** Runs page code in the tab and returns its value. */
	run<T = unknown>(code: string, timeout?: number): Promise<T>;
	/** Invokes the browser prelude on this tab. */
	invoke(parameters: Record<string, unknown>): Promise<{ details?: unknown }>;
}

/** Opens `page` (HTML, or `{ url }`) in a fresh managed tab for `body`, closing the tab after. */
async function withTab<T>(page: string | { url: string }, body: (tab: OpenTab) => Promise<T>): Promise<T> {
	const session = makeSession();
	const prelude = createBrowserPrelude(session);
	const context = { session, toolCallId: `browser-${crypto.randomUUID()}` };
	const name = `tab-${crypto.randomUUID()}`;
	const invoke = (parameters: Record<string, unknown>) => prelude.invoke({ name, ...parameters }, context);
	const url = typeof page === "string" ? `data:text/html,${encodeURIComponent(page)}` : page.url;
	await invoke({ action: "open", url });
	try {
		return await body({
			invoke,
			run: async (code, timeout = 20) => valueFrom(await invoke({ action: "run", code, timeout })),
		});
	} finally {
		await invoke({ action: "close", kill: true }).catch(() => undefined);
	}
}

const runInTab = <T = unknown>(page: string | { url: string }, code: string, timeout?: number) =>
	withTab(page, tab => tab.run<T>(code, timeout));

/** Runs `body` against a raw Puppeteer page of a dedicated headless browser. */
async function withPage(body: (page: Page) => Promise<void>): Promise<void> {
	const browserHandle = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in browserHandle)) throw new Error("Expected a Puppeteer browser");
	const page = await browserHandle.browser.newPage();
	try {
		await body(page);
	} finally {
		await page.close().catch(() => undefined);
		if (browserHandle.browser.connected) await releaseBrowser(browserHandle, { kill: true });
	}
}

/** The id of the element the text-click resolver picks among `selector`'s matches. */
async function resolvedWinner(page: Page, selector: string): Promise<string | undefined> {
	const handles = await page.$$(selector);
	const winner = await resolveActionableQueryHandlerClickTarget(handles);
	// Puppeteer's page callback type cannot name DOM globals in this test environment.
	const id = await winner?.evaluate(el => (el as unknown as { id: string }).id);
	await Promise.all([winner, ...handles].map(handle => handle?.dispose()));
	return id;
}

beforeAll(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-interactions-"));
	uploadPath = path.join(tempDir, "drop-fixture.txt");
	await Bun.write(uploadPath, "drop contents");
});

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser aborts", () => {
	test("rejects promptly when a text-click candidate evaluation is aborted", async () => {
		await withPage(async page => {
			await page.setContent('<button id="abort-candidate">Abort candidate</button>');
			const [candidate] = await page.$$("text/Abort candidate");
			if (!candidate) throw new Error("Expected a text-query candidate");
			await candidate.evaluate(element => {
				Object.defineProperty(element, "closest", {
					configurable: true,
					value: () => {
						(element as unknown as { dataset: { closestEntered?: string } }).dataset.closestEntered = "1";
						return Promise.withResolvers<never>().promise;
					},
				});
			});

			const controller = new AbortController();
			const reason = new Error("candidate lookup aborted");
			const settled = rejectionOf(
				clickQueryHandlerText(
					page,
					"text/Abort candidate",
					'tab.click("text/Abort candidate")',
					5_000,
					controller.signal,
				),
			);
			await page.waitForSelector("#abort-candidate[data-closest-entered='1']", { timeout: 1_000 });

			controller.abort(reason);
			// The abort, not the lookup's 5 s deadline, ends it: only the abort carries `reason` as its cause.
			const error = await settled;
			expect(error).toBeInstanceOf(Error);
			expect(error).toMatchObject({ name: "AbortError", cause: reason });
		});
	}, 30_000);

	test("reports a rich-text replacement that was already sent when the fill is aborted", async () => {
		await withPage(async page => {
			await page.setContent('<div id="editor" contenteditable>old text</div>');
			const editor = await page.$("#editor");
			if (!editor) throw new Error("Expected the editor");
			const controller = new AbortController();
			const reason = new Error("per-op deadline");
			const send = page.keyboard.sendCharacter.bind(page.keyboard);
			// The insertion reaches the page, then the deadline fires while its reply is still outstanding.
			page.keyboard.sendCharacter = async text => {
				await send(text);
				controller.abort(reason);
				return Promise.withResolvers<void>().promise;
			};

			const error = await rejectionOf(fillViaHandle(editor, "new text", "handle.fill()", controller.signal));
			if (!(error instanceof TypingInterruptedError))
				throw new Error(`Expected TypingInterruptedError, got ${error}`);
			expect(error.progress).toContain("replacement text was already sent");
			expect(error.cause).toBe(reason);
			expect(await editor.evaluate(el => el.textContent)).toBe("new text");
		});
	}, 30_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser input cut off mid-gesture", () => {
	// `blockNow(ms)` blocks the page's main thread in its own script right after the current call answers; with
	// `blockMs` set, the next mousedown or keydown handler blocks instead. Either way omp's input waits on the page
	// for BLOCK_MS, past the 1 s per-op ceiling of a BLOCKED_CELL_S cell (`resolveOpTimeouts`: the budget less 1 s),
	// and the cell's cleanup returns once the page answers, inside that budget.
	const BLOCKED_CELL_S = 2;
	const BLOCK_MS = 1_500;
	const gestureHtml = `<!doctype html>
<button id="target" style="position:absolute;left:20px;top:20px;width:120px;height:40px">Target</button>
<div id="from" style="position:absolute;left:20px;top:100px;width:60px;height:60px"></div>
<div id="to" style="position:absolute;left:200px;top:100px;width:60px;height:60px"></div>
<script>
window.log = [];
window.blockMs = 0;
const block = () => { const until = Date.now() + blockMs; blockMs = 0; while (Date.now() < until) {} };
window.blockNow = ms => { const channel = new MessageChannel(); channel.port1.onmessage = () => { blockMs = ms; block(); }; channel.port2.postMessage(0); };
addEventListener("mousedown", () => { log.push("down"); block(); }, true);
addEventListener("mouseup", () => { log.push("up"); if (window.blockUpMs) { blockMs = window.blockUpMs; window.blockUpMs = 0; block(); } }, true);
addEventListener("click", event => log.push(event.target === document.querySelector("#target") ? "click" : "click:" + event.target.nodeName), true);
addEventListener("keydown", event => { log.push("keydown:" + event.key); block(); }, true);
addEventListener("keyup", event => log.push("keyup:" + event.key), true);
</script>`;
	// Input a cut-off call would still have sent arrives within a few round trips of the page answering; the
	// page's log is read after that, as the user's next look at the page would be.
	const readLog = "await wait(500); return await tab.evaluate(() => window.log);";
	const blockNextInput = `await tab.evaluate(() => { window.blockMs = ${BLOCK_MS}; });`;
	const attempt = (call: string) =>
		`try { await ${call}; return "done"; } catch (error) { return error instanceof Error ? error.message : String(error); }`;
	const withGestureTab = (body: (run: OpenTab["run"]) => Promise<void>) => withTab(gestureHtml, tab => body(tab.run));

	// A tab held open for the whole describe keeps its browser alive, so closing each test's tab does not shut
	// Chromium down for the next test to relaunch.
	const keeper = Promise.withResolvers<void>();
	let keeperClosed: Promise<unknown> = Promise.resolve();
	beforeAll(async () => {
		const opened = Promise.withResolvers<void>();
		keeperClosed = withTab("", async () => {
			opened.resolve();
			await keeper.promise;
		}).catch(() => undefined);
		await opened.promise;
	});
	afterAll(async () => {
		keeper.resolve();
		await keeperClosed;
	});

	test("a click that timed out on a page busy in its own script does not click its target once the page answers", async () => {
		await withGestureTab(async run => {
			expect(
				await run(
					`await tab.evaluate(() => blockNow(${BLOCK_MS})); ${attempt("tab.clickAt(80, 40)")}`,
					BLOCKED_CELL_S,
				),
			).toMatch(/^tab\.clickAt\(\) timed out after \d+ms/);
			// The press was already on its way; it is released off the target, so the button never sees a click.
			expect(await run(readLog)).toEqual(["down", "up"]);
		});
	}, 40_000);

	test("an already-dispatched release can click after timeout, but no later click in the sequence is sent", async () => {
		await withGestureTab(async run => {
			await run(`await tab.evaluate(() => { window.blockUpMs = ${BLOCK_MS}; });`);
			expect(await run(attempt("tab.clickAt(80, 40, { count: 2 })"), BLOCKED_CELL_S)).toMatch(
				/^tab\.clickAt\(\) timed out after \d+ms/,
			);
			// Chrome already owns the first release; cancellation cannot recall it, but prevents the second press.
			expect(await run(readLog)).toEqual(["down", "up", "click"]);
			expect(await run(attempt("tab.clickAt(80, 40)"))).toBe("done");
		});
	}, 40_000);

	test.each([
		[
			"a drag cut off with the button down",
			attempt(`tab.drag("#from", "#to")`),
			/^tab\.drag\(\) timed out after \d+ms/,
			`tab.click("#target")`,
		],
		[
			"a tab.mouseDown whose own deadline passed, caught by the code,",
			`await tab.mouseMove(80, 40); ${attempt("tab.mouseDown()")}`,
			/^tab\.mouseDown\(\) timed out after \d+ms/,
			"tab.mouseDown()",
		],
	])(
		"%s releases the button, so the next press works",
		async (_label, code, timedOut, next) => {
			await withGestureTab(async run => {
				await run(blockNextInput);
				expect(await run(code, BLOCKED_CELL_S)).toMatch(timedOut);
				expect(await run(readLog)).toEqual(["down", "up"]);
				expect(await run(attempt(next))).toBe("done");
			});
		},
		40_000,
	);

	test.each([
		["tab.press", `tab.press("Shift+a")`, "Shift"],
		["an element handle's press", `(await tab.waitFor("#target")).press("Shift+a")`, "Shift"],
		["tab.clipboardCopy", "tab.clipboardCopy()", SHORTCUT],
	])(
		"a key combo through %s cut off with its modifier down sends no further key and releases the modifier",
		async (_label, call, modifier) => {
			await withGestureTab(async run => {
				await run(blockNextInput);
				expect(await run(attempt(call), BLOCKED_CELL_S)).toMatch(/ timed out after \d+ms/);
				expect(await run(readLog)).toEqual([`keydown:${modifier}`, `keyup:${modifier}`]);
			});
		},
		40_000,
	);

	test("refuses a drag while the button is held (leaving the hold alone) and a click count below one", async () => {
		await withGestureTab(async run => {
			expect(await run(attempt("tab.clickAt(80, 40, { count: 0 })"))).toContain("positive number of times");
			expect(await run(readLog)).toEqual([]);
			await run("await tab.mouseMove(80, 40); await tab.mouseDown();");
			expect(await run(attempt(`tab.drag("#from", "#to")`))).toContain("'left' is already pressed");
			expect(await run(readLog)).toEqual(["down"]);
			expect(await run(attempt("tab.mouseUp()"))).toBe("done");
		});
	}, 40_000);

	test("a run that times out holding tab.mouseDown releases the button off its target", async () => {
		await withGestureTab(async run => {
			const timedOut = await run(
				"await tab.mouseMove(80, 40); await tab.mouseDown(); await new Promise(() => {});",
				2,
			).then(
				() => "finished",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			expect(timedOut).toContain("Browser code execution timed out");
			expect(await run(readLog)).toEqual(["down", "up"]);
		});
	}, 40_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser interaction parity", () => {
	test("clicks and drags a wrapped link on its visible fragment, not its paragraph, on puppeteer and Tern", async () => {
		const wrappedHtml = `<!doctype html><p id="para" style="width:33ch;font:16px/20px monospace;margin:0">aaaaaaaaaaaaaaaaaaaaaaa <a id="link" href="#">wrapped link</a> bbbbbbbbbbbbbbbbbbbbbbbbbbbb</p>
<script>window.clicked = []; document.addEventListener("click", event => { clicked.push(event.target.id); event.preventDefault(); });</script>`;
		const code = `const fragments = await tab.evaluate(() => document.querySelector("#link").getClientRects().length);
await tab.click("#link");
${INSTALL_TERN_KIT}
const ternHit = await tab.evaluate(async () => {
	const target = await globalThis.__ompTernKit.target({ engine: "css", query: "#link" }, "click");
	return target.ok ? document.elementFromPoint(target.x, target.y)?.id : target.reason;
});
const clicked = await tab.evaluate(() => window.clicked);
await tab.evaluate(() => {
	window.dragStarts = [];
	document.addEventListener("mousedown", event => window.dragStarts.push(event.target.id), true);
});
await tab.drag("#link", { x: 200, y: 100, css: true });
return { fragments, clicked, ternHit, dragStarts: await tab.evaluate(() => window.dragStarts) };`;
		expect(await runInTab(wrappedHtml, code)).toEqual({
			fragments: 2,
			clicked: ["link"],
			ternHit: "link",
			dragStarts: ["link"],
		});
	}, 30_000);

	test("clicks a shadow button through its own slotted content, still refusing a real overlay, on puppeteer and Tern", async () => {
		// The slotted icon fills the button's centre, so the hit test lands on light-DOM content the button renders.
		const slottedHtml = `<!doctype html><slot-button id="open"><span style="display:inline-flex;width:40px;height:40px">x</span></slot-button>
<slot-button id="covered"><span style="display:inline-flex;width:40px;height:40px">x</span></slot-button>
<div id="overlay" style="position:absolute;left:0;top:70px;width:300px;height:100px"></div>
<script>
customElements.define("slot-button", class extends HTMLElement {
	constructor() {
		super();
		this.attachShadow({ mode: "open" }).innerHTML = '<style>:host{display:block;height:70px}button{width:120px;height:64px}</style><button id="' + this.id + '-inner"><slot></slot></button>';
	}
});
window.clicked = [];
document.addEventListener("click", event => clicked.push(event.composedPath().find(node => node.localName === "button")?.id));
</script>`;
		const code = `const open = await tab.click("pierce/#open-inner").then(() => "clicked", error => error.message);
const covered = await tab.click("pierce/#covered-inner").then(() => "clicked", error => error.message);
${INSTALL_TERN_KIT}
const tern = await tab.evaluate(async () => {
	const aim = async query => {
		const target = await globalThis.__ompTernKit.target({ engine: "pierce", query }, "click");
		return target.ok ? "ok" : target.detail;
	};
	return { open: await aim("#open-inner"), covered: await aim("#covered-inner") };
});
return { open, covered, clicked: await tab.evaluate(() => window.clicked), tern };`;
		expect(await runInTab(slottedHtml, code)).toEqual({
			open: "clicked",
			covered:
				'tab.click("pierce/#covered-inner") blocked: covered by <div#overlay>; pass { waitUnobscured: ms } to wait for it to clear',
			clicked: ["open-inner"],
			tern: { open: "ok", covered: "<div#overlay>" },
		});
	}, 30_000);

	test("refuses to fill or type into a disabled or read-only field", async () => {
		const lockedHtml = `<!doctype html><input id="locked" disabled value="kept"><input id="fixed" readonly value="kept">
<input id="locksOnFocus" value="kept" onfocus="this.readOnly = true"><input id="disablesOnFocus" onfocus="this.disabled = true">
<input id="other">`;
		const code = `const attempt = action => action().then(() => "ok", error => error.message);
await tab.focus("#other");
return {
	fillDisabled: await attempt(() => tab.fill("#locked", "typed")),
	fillReadOnly: await attempt(() => tab.fill("#fixed", "typed")),
	typeDisabled: await attempt(() => tab.type("#locked", "typed")),
	fillLockedOnFocus: await attempt(() => tab.fill("#locksOnFocus", "typed")),
	typeDisabledOnFocus: await attempt(() => tab.type("#disablesOnFocus", "typed")),
	locked: await tab.value("#locked"),
	fixed: await tab.value("#fixed"),
	lockedOnFocus: await tab.value("#locksOnFocus"),
	other: await tab.value("#other"),
};`;
		expect(await runInTab(lockedHtml, code, 25)).toEqual({
			fillDisabled: "Cannot fill a disabled element",
			fillReadOnly: "Cannot fill a read-only element",
			typeDisabled: "Cannot type into a disabled element",
			fillLockedOnFocus: "Cannot fill a read-only element",
			typeDisabledOnFocus: "Cannot type into a disabled element",
			locked: "kept",
			fixed: "kept",
			lockedOnFocus: "kept",
			other: "",
		});
	}, 40_000);

	test("refuses typing into an inert field while another field already holds focus", async () => {
		// Focus another field held before the target was focused is no picker handoff: the target never took it.
		const html = `<!doctype html><input id="other"><div inert><input id="name"></div>
<script>document.querySelector("#other").focus();</script>`;
		const code = `const refused = await tab.type("#name", "abc").then(() => "", error => error.message);
return { refused, name: await tab.value("#name"), other: await tab.value("#other") };`;
		expect(await runInTab(html, code, 25)).toEqual({
			refused: expect.stringContaining("did not take focus"),
			name: "",
			other: "",
		});
	}, 40_000);

	test("refuses typing when a field's focus handler opens a modal dialog in its shadow root", async () => {
		// The page-level modal check cannot see into a shadow root; a modal's field is still no picker handoff.
		const html = `<!doctype html><div id="host"></div>
<script>
const root = document.querySelector("#host").attachShadow({ mode: "open" });
root.innerHTML = '<input id="name"><dialog id="modal"><input id="code"></dialog>';
root.querySelector("#name").addEventListener("focus", () => { root.querySelector("#modal").showModal(); root.querySelector("#code").focus(); });
</script>`;
		const code = `const refused = await tab.type("#host >>> #name", "abc").then(() => "", error => error.message);
return { refused, code: await tab.evaluate(() => document.querySelector("#host").shadowRoot.querySelector("#code").value) };`;
		expect(await runInTab(html, code, 25)).toEqual({
			refused: expect.stringContaining("did not take focus"),
			code: "",
		});
	}, 40_000);

	test("refuses typing into a field behind a modal dialog whose own field holds focus", async () => {
		// Focus leaving for another text field is a picker handing it on only when no modal dialog covers the target.
		const html = `<!doctype html><input id="name"><dialog id="modal"><input id="code"></dialog>
<script>document.querySelector("#modal").showModal(); document.querySelector("#code").focus();</script>`;
		const code = `const refused = await tab.type("#name", "abc").then(() => "", error => error.message);
return { refused, name: await tab.value("#name"), code: await tab.value("#code") };`;
		expect(await runInTab(html, code, 25)).toEqual({
			refused: expect.stringContaining("covered by <dialog#modal>"),
			name: "",
			code: "",
		});
	}, 40_000);

	test("refuses keys and drags aimed at a control a modal dialog covers, on puppeteer and Tern", async () => {
		// The dialog's button takes focus when it opens; a key meant for the field behind it activated that button.
		// Without a modal dialog keys keep going where focus goes: a field under a banner, a board under a HUD, a
		// field whose focus handler opens a picker over it. A drag to an element off screen does not scroll its start away.
		const modalHtml = `<!doctype html><label>Name <input id="name"></label> <button id="go">Go</button> <input id="off" disabled>
<div id="src" draggable="true" style="width:80px;height:30px">Drag</div><div id="dst" style="width:80px;height:30px">Drop</div>
<p style="position:relative"><input id="under"><span style="position:absolute;inset:0;background:#fec">Banner</span></p>
<div style="position:relative"><div id="board" style="width:120px;height:30px">Board</div><div id="hud" style="position:absolute;inset:0"></div></div>
<div style="position:relative"><input id="date"><div id="pop" hidden style="position:absolute;inset:0"><input id="popin"></div></div>
<iframe id="inner" srcdoc="<input id=deep><dialog id=framed><button>OK</button></dialog><script>document.querySelector('dialog').showModal()</script>"></iframe>
<div style="height:3000px"></div><div id="far">Far</div>
<dialog id="modal"><button id="stay">Stay signed in</button></dialog>
<script>
window.received = [];
for (const type of ["keydown", "click", "input", "mousedown", "dragstart"]) document.addEventListener(type, event => received.push(type + ":" + event.target.id), true);
document.querySelector("#date").addEventListener("focus", () => { document.querySelector("#pop").hidden = false; document.querySelector("#popin").focus(); });
</script>`;
		const code = `const attempt = action => action().then(() => "sent", error => error.message);
${INSTALL_TERN_KIT}
const aim = (query, actions) => tab.evaluate(async (query, actions) => {
	const aims = {};
	for (const action of actions) {
		const target = await globalThis.__ompTernKit.target({ engine: "css", query }, action);
		aims[action] = target.ok ? "ok" : target.detail;
	}
	return aims;
}, query, actions);
await tab.evaluate(() => document.querySelector("#go").focus());
const disabledPress = await attempt(() => tab.press("Enter", { selector: "#off" }));
const banner = {
	fill: await attempt(() => tab.fill("#under", "kept")),
	press: await attempt(() => tab.press("End", { selector: "#under" })),
	value: await tab.value("#under"),
	board: await attempt(() => tab.press("ArrowLeft", { selector: "#board" })),
	picker: await attempt(() => tab.type("#date", "abc")),
	picked: await tab.value("#popin"),
	tern: { under: await aim("#under", ["fill", "press"]), board: await aim("#board", ["press"]), date: await aim("#date", ["type"]) },
};
await tab.evaluate(() => document.activeElement.blur());
const beforePress = await tab.evaluate(() => scrollY);
await tab.press("ArrowLeft", { selector: "#far" });
const offscreenPressScrolled = await tab.evaluate(() => scrollY) !== beforePress;
await tab.evaluate(() => { window.received = []; });
const farDrag = await attempt(() => tab.drag("#src", "#far"));
const farDragMisses = await tab.evaluate(() => window.received.filter(entry => !entry.endsWith(":src")));
const observed = await tab.observe();
const field = await tab.id(observed.elements.find(element => element.role === "textbox" && element.name.includes("Name")).id);
await tab.evaluate(() => { document.querySelector("#modal").showModal(); window.received = []; });
const frame = await tab.frame("#inner");
const refused = {
	disabledPress,
	banner,
	offscreenPressScrolled,
	farDrag,
	farDragMisses,
	fill: await attempt(() => tab.fill("#name", "Ada Lovelace")),
	type: await attempt(() => tab.type("#name", "Ada Lovelace")),
	press: await attempt(() => tab.press("Enter", { selector: "#name" })),
	handleFill: await attempt(() => field.fill("Ada Lovelace")),
	handleType: await attempt(() => field.type("Ada Lovelace")),
	handlePress: await attempt(() => field.press("Enter")),
	frameFill: await attempt(() => frame.fill("#deep", "Ada Lovelace")),
	framePress: await attempt(() => frame.press("Enter", { selector: "#deep" })),
	drag: await attempt(() => tab.drag("#src", "#dst")),
};
const tern = await aim("#name", ["fill", "type", "press"]);
return { ...refused, received: await tab.evaluate(() => window.received), name: await tab.value("#name"), tern };`;
		expect(await runInTab(modalHtml, code, 30)).toEqual({
			disabledPress: 'tab.press("Enter", { selector: "#off" }) blocked: the element is disabled',
			banner: {
				fill: "sent",
				press: "sent",
				value: "kept",
				board: "sent",
				picker: "sent",
				picked: "abc",
				tern: { under: { fill: "ok", press: "ok" }, board: { press: "ok" }, date: { type: "ok" } },
			},
			offscreenPressScrolled: false,
			farDrag: "sent",
			farDragMisses: [],
			fill: 'tab.fill("#name") blocked: covered by <dialog#modal> saying "Stay signed in"',
			type: 'tab.type("#name") blocked: covered by <dialog#modal> saying "Stay signed in"',
			press: 'tab.press("Enter", { selector: "#name" }) blocked: covered by <dialog#modal> saying "Stay signed in"',
			handleFill: 'handle.fill() blocked: covered by <dialog#modal> saying "Stay signed in"',
			handleType: 'handle.type() blocked: covered by <dialog#modal> saying "Stay signed in"',
			handlePress: 'handle.press() blocked: covered by <dialog#modal> saying "Stay signed in"',
			frameFill: 'frame.fill("#deep") blocked: covered by <dialog#framed> saying "OK"',
			framePress: 'frame.press("Enter", { selector: "#deep" }) blocked: covered by <dialog#framed> saying "OK"',
			drag: 'tab.drag() from "#src" blocked: covered by <dialog#modal> saying "Stay signed in"',
			received: [],
			name: "",
			tern: { fill: "<dialog#modal>", type: "<dialog#modal>", press: "<dialog#modal>" },
		});
	});

	test("a click under a backdrop names its hidden dialog's text, and waitUnobscured clicks once the backdrop goes", async () => {
		const html = `<!doctype html><meta charset="utf-8">
<div class="modal fade" role="dialog" style="display:none"><p>Uzun süredir işlem yapmadınız.</p><button>Devam</button></div>
<button id="target" style="position:absolute;left:20px;top:20px;width:120px;height:40px">Target</button>
<div class="modal-backdrop fade" style="position:fixed;inset:0;z-index:10"></div>
<script>window.clicks = 0; document.querySelector("#target").addEventListener("click", () => clicks++);</script>`;
		await withTab(html, async ({ run }) => {
			const blocked = await run<string>(
				`return await tab.click("#target").then(() => "clicked", error => error.message);`,
			);
			expect(blocked).toStartWith(
				'tab.click("#target") blocked: covered by <div.modal-backdrop.fade>; nearby dialog (hidden) says "Uzun süredir işlem yapmadınız.',
			);
			expect(blocked).toContain("waitUnobscured");
			// The page's own timer takes the backdrop away while the click waits: the wait itself is what is tested.
			expect(
				await run(`await tab.evaluate(() => setTimeout(() => document.querySelector(".modal-backdrop").remove(), 800));
await tab.click("#target", { waitUnobscured: 10_000 });
return await tab.evaluate(() => window.clicks);`),
			).toBe(1);
		});
	}, 30_000);

	test("reports an in-page dialog the page shows mid-run while the run goes on, and lists it", async () => {
		const session = makeSession();
		const prelude = createBrowserPrelude(session);
		const notices: { text: string; at: number }[] = [];
		const context = {
			session,
			toolCallId: `browser-${crypto.randomUUID()}`,
			print: (text: string) => notices.push({ text, at: Date.now() }),
		};
		const name = `tab-${crypto.randomUUID()}`;
		const invoke = (parameters: Record<string, unknown>) => prelude.invoke({ name, ...parameters }, context);
		await invoke({ action: "open", url: `data:text/html,${encodeURIComponent("<!doctype html><p>Page</p>")}` });
		try {
			// The run holds on for a second after its listener saw the dialog, so a notice printed during the run
			// arrives well before the result.
			const code = `const seen = [];
tab.onDialog(dialog => seen.push(dialog.text));
await tab.evaluate(() => {
	const dialog = document.createElement("div");
	dialog.id = "timeout";
	dialog.setAttribute("role", "alertdialog");
	dialog.innerHTML = "Session expires soon <button>Stay</button>";
	document.body.append(dialog);
});
await wait(() => seen.length > 0);
await wait(1_000);
return { seen, listed: await tab.pageDialogs() };`;
			const result = await invoke({ action: "run", code, timeout: 20 });
			const finishedAt = Date.now();
			expect(valueFrom(result)).toEqual({
				seen: ["Session expires soon Stay"],
				listed: [{ selector: "#timeout", text: "Session expires soon Stay", buttons: ["Stay"] }],
			});
			const notice = notices.find(entry => entry.text.includes("the page opened a dialog"));
			expect(notice?.text).toBe('the page opened a dialog: "Session expires soon Stay" (#timeout; buttons: Stay)\n');
			// It printed while the run still waited, not with its result.
			expect(finishedAt - (notice?.at ?? finishedAt)).toBeGreaterThanOrEqual(900);
			// Still shown on the next call: reported once per appearance, not again.
			await invoke({ action: "run", code: "return 1;", timeout: 20 });
			expect(notices.filter(entry => entry.text.includes("the page opened a dialog"))).toHaveLength(1);
		} finally {
			await invoke({ action: "close", kill: true }).catch(() => undefined);
		}
	}, 30_000);

	test("guards covered clicks and drives keyboard, pointer, drop-zone, checked-state, and highlight interactions", async () => {
		const html = `<!doctype html>
<style>
body { margin: 0; font: 16px sans-serif; }
#covered { position: absolute; left: 20px; top: 20px; width: 140px; height: 48px; }
#overlay { position: fixed; left: 20px; top: 20px; width: 140px; height: 48px; z-index: 10; }
#point { position: absolute; left: 300px; top: 20px; width: 100px; height: 50px; }
#drop, #highlight { margin-top: 100px; width: 180px; height: 50px; border: 1px solid black; }
</style>
<button id="covered">Covered target</button><div id="overlay"></div>
<label><input id="check" type="checkbox"> Toggle</label>
<button id="double">Double</button><input id="keys">
<button id="point">Point</button><div id="drop">Drop zone</div><div id="highlight">Highlight</div>
<script>
window.results = { covered: 0, doubles: 0, keys: [], point: 0, dropped: "" };
document.querySelector("#covered").addEventListener("click", () => results.covered++);
document.querySelector("#double").addEventListener("dblclick", () => results.doubles++);
document.querySelector("#keys").addEventListener("keydown", event => results.keys.push(event.key + ":" + event.shiftKey));
document.querySelector("#point").addEventListener("click", () => results.point++);
document.querySelector("#drop").addEventListener("dragover", event => event.preventDefault());
document.querySelector("#drop").addEventListener("drop", event => {
  event.preventDefault();
  results.dropped = event.dataTransfer.files[0]?.name || "";
});
</script>`;
		await withTab(html, async ({ run, invoke }) => {
			const call = async (method: string, ...args: unknown[]) =>
				valueFrom<unknown>(await invoke({ action: "call", chain: [{ method, args }] }));
			expect(await run(`return await tab.click("#covered").then(() => "clicked", error => error.message);`)).toBe(
				'tab.click("#covered") blocked: covered by <div#overlay>; pass { waitUnobscured: ms } to wait for it to clear',
			);
			await call("evaluate", "document.querySelector('#overlay').remove()");
			await call("click", "#covered");

			await call("check", "#check");
			await call("check", "#check");
			expect(await call("evaluate", "document.querySelector('#check').checked")).toBe(true);
			await call("uncheck", "#check");
			await call("uncheck", "#check");
			expect(await call("evaluate", "document.querySelector('#check').checked")).toBe(false);

			await call("dblclick", "#double");
			await call("focus", "#keys");
			await call("keyDown", "Shift");
			await call("press", "a");
			await call("keyUp", "Shift");
			await call("clickAt", 350, 45);
			await call("uploadFile", "#drop", uploadPath);

			// The overlay is injected asynchronously and removed once the helper's host-side hold elapses, so wait for
			// the node instead of sampling the count.
			const highlight = await run(`const pending = tab.highlight("#highlight", { duration: 1000 });
await tab.waitForSelector("[data-omp-highlight-overlay]", { timeout: 5000 });
const during = await tab.evaluate(() => document.querySelectorAll("[data-omp-highlight-overlay]").length);
await pending;
const after = await tab.evaluate(() => document.querySelectorAll("[data-omp-highlight-overlay]").length);
return { during, after };`);
			expect(highlight).toEqual({ during: 1, after: 0 });
			expect(await call("evaluate", "window.results")).toMatchObject({
				covered: 1,
				doubles: 1,
				keys: ["Shift:true", "a:true"],
				point: 1,
				dropped: "drop-fixture.txt",
			});
		});
	}, 30_000);

	test("selects options by explicit label, value, or index while preserving string matching and failed selections", async () => {
		const selectHtml = `<!doctype html><meta charset="utf-8">
<select id="country"><option value="">Choose…</option><option value="us">United States</option><option value="ca">Canada</option></select>
<select id="size"><option value="m">Large</option><option value="Large">Extra large</option></select>
<select id="extras" multiple><option value="cheese">Cheese</option><option value="ham">Ham</option><option value="olives">Olives</option><option value="priority" label="Priority">  Priority   boarding + $15  </option><option value="2">Two</option><option value="true">Enabled</option></select>
<select id="jump"><option value="">Jump to…</option><option value="docs">Docs</option></select>
<select id="swap"></select>
<script>
window.selectEvents = []; for (const type of ["input", "change"]) window.addEventListener(type, event => selectEvents.push(type + ":" + event.target.id), true);
// A jump menu acts on the choice and resets itself, as "add filter" and "go to" menus do.
document.querySelector("#jump").addEventListener("change", event => { event.target.value = ""; });
// A cascading menu replaces its own options on a change.
window.resetSwap = () => { document.querySelector("#swap").innerHTML = '<option value="a">A</option><option value="b">B</option>'; };
resetSwap();
document.querySelector("#swap").addEventListener("change", event => { event.target.innerHTML = '<option value="z" selected>Z</option>'; });
</script>`;
		const code = `const byLabel = await tab.select("#country", "United States");
const afterLabel = await tab.value("#country");
const byValue = await tab.select("#country", "ca");
const handle = await tab.waitFor("#country");
const handleByLabel = await handle.select("United States");
const afterHandle = await tab.value("#country");
const valueWins = await tab.select("#size", "Large");
const cleared = await tab.select("#size");
const afterCleared = await tab.value("#size");
const firstOnSingle = await tab.select("#country", "Canada", "us");
const handleFirstOnSingle = await handle.select("us", "ca");
const afterFirst = await tab.value("#country");
const noMatch = await tab.select("#country", "Mexico").catch(error => error.message);
const handleNoMatch = await handle.select("ca", "Mexico").catch(error => error.message);
const afterNoMatch = await tab.value("#country");
const multiple = await tab.select("#extras", "Cheese", "olives");
const reset = await tab.select("#jump", "Docs");
const handleReset = await (await tab.waitFor("#jump")).select("docs");
const afterReset = await tab.value("#jump");
await tab.evaluate(() => resetSwap());
const swapped = await tab.select("#swap", { value: "b" });
await tab.evaluate(() => resetSwap());
${INSTALL_TERN_KIT}
const ternSwapped = await tab.evaluate(() => globalThis.__ompTernKit.select({ engine: "css", query: "#swap" }, [{ value: "b" }]));
const explicitLabel = await tab.select("#size", { label: "Large" });
const explicitValue = await tab.select("#size", { value: "Large" });
const firstIndex = await tab.select("#country", { index: 0 });
const laterIndex = await handle.select({ index: 2 });
const mixed = await tab.select("#extras", { label: "Cheese" }, { value: "ham" }, { index: 2 }, "Priority");
const fullLabel = await tab.select("#extras", { label: "Priority boarding + $15" });
const eventsBefore = await tab.evaluate(() => window.selectEvents);
const invalid = [];
for (const option of [{}, { unknown: "us" }, { label: "Canada", value: "ca" }, { label: 2 }, { value: 2 }, { index: -1 }, { index: 0.5 }, { index: "0" }, null]) {
	invalid.push(await tab.select("#country", { value: "us" }, option).then(() => "selected", error => error.message));
}
const valueDoesNotMatchLabel = await tab.select("#size", { value: "Extra large" }).then(() => "selected", error => error.message);
const missingIndex = await handle.select({ index: 99 }).then(() => "selected", error => error.message);
const invalidOnMissing = await tab.select("#missing", { label: 1 }).then(() => "selected", error => error.message);
return {
	byLabel, afterLabel, byValue, handleByLabel, afterHandle, valueWins, cleared, afterCleared, firstOnSingle, handleFirstOnSingle, afterFirst, noMatch, handleNoMatch, afterNoMatch, multiple, reset, handleReset, afterReset, swapped, ternSwapped,
	explicitLabel, explicitValue, firstIndex, laterIndex, mixed, fullLabel, invalid, valueDoesNotMatchLabel, missingIndex, invalidOnMissing,
	afterInvalid: await tab.value("#country"), afterInvalidValue: await tab.value("#size"),
	eventsBefore, eventsAfter: await tab.evaluate(() => window.selectEvents),
};`;
		await withTab(selectHtml, async ({ run, invoke }) => {
			const selection = await run<Record<string, unknown> & { eventsBefore: string[]; eventsAfter: string[] }>(code);
			const us = { value: "us", label: "United States", index: 1 };
			const ca = { value: "ca", label: "Canada", index: 2 };
			const choose = { value: "", label: "Choose…", index: 0 };
			const large = { value: "m", label: "Large", index: 0 };
			const extraLarge = { value: "Large", label: "Extra large", index: 1 };
			const cheese = { value: "cheese", label: "Cheese", index: 0 };
			const ham = { value: "ham", label: "Ham", index: 1 };
			const olives = { value: "olives", label: "Olives", index: 2 };
			const priority = { value: "priority", label: "Priority", index: 3 };
			const jump = { value: "", label: "Jump to…", index: 0 };
			const z = { value: "z", label: "Z", index: 0 };
			expect(selection).toEqual({
				byLabel: us,
				afterLabel: "us",
				byValue: ca,
				handleByLabel: us,
				afterHandle: "us",
				valueWins: extraLarge,
				// A drop-down select with nothing selected selects its first option again.
				cleared: large,
				afterCleared: "m",
				firstOnSingle: ca,
				handleFirstOnSingle: us,
				afterFirst: "us",
				noMatch: expect.stringContaining('No <select> option matches "Mexico"'),
				handleNoMatch: expect.stringContaining('No <select> option matches "Mexico"'),
				afterNoMatch: "us",
				multiple: [cheese, olives],
				reset: jump,
				handleReset: jump,
				afterReset: "",
				swapped: z,
				ternSwapped: z,
				explicitLabel: large,
				explicitValue: extraLarge,
				firstIndex: choose,
				laterIndex: ca,
				mixed: [cheese, ham, olives, priority],
				fullLabel: [priority],
				invalid: Array.from({ length: 9 }, () => expect.stringMatching(/label.*value.*index/i)),
				valueDoesNotMatchLabel: expect.stringContaining("Extra large"),
				missingIndex: expect.stringContaining("99"),
				invalidOnMissing: expect.stringMatching(/label.*value.*index/i),
				afterInvalid: "ca",
				afterInvalidValue: "Large",
				eventsBefore: expect.any(Array),
				eventsAfter: expect.any(Array),
			});
			expect(selection.eventsAfter).toEqual(selection.eventsBefore);
			const changed =
				"country country country size size country country extras jump jump swap swap size size country country extras extras";
			expect(selection.eventsBefore).toEqual(changed.split(" ").flatMap(id => [`input:${id}`, `change:${id}`]));

			// cmux tabs run the same rules in their injected page script; replay it in this page.
			const evaluate = async (script: unknown) =>
				valueFrom<unknown>(await invoke({ action: "call", chain: [{ method: "evaluate", args: [script] }] }));
			const cmux = new CmuxTab({
				client: {
					request: async (method: string, params: { script?: string }) => {
						expect(method).toBe("browser.eval");
						return { value: await evaluate(params.script) };
					},
				} as never,
				surfaceId: "select",
			});
			await evaluate("resetSwap()");
			expect({
				byLabel: await cmux.elementHandle("#size").select({ label: "Large" }),
				stringLabel: await cmux.select("#country", "United States"),
				firstOnSingle: await cmux.select("#country", "Canada", "us"),
				byValue: await cmux.select("#size", { value: "Large" }),
				firstIndex: await cmux.select("#country", { index: 0 }),
				laterIndex: await cmux.select("#country", { index: 2 }),
				multiple: await cmux.select("#extras", "Cheese", { value: "ham" }, { index: 2 }),
				fullLabel: await cmux.select("#extras", { label: "Priority boarding + $15" }),
				swapped: await cmux.select("#swap", { value: "b" }),
				primitives: await Reflect.apply(cmux.select, cmux, ["#extras", 2, true]),
			}).toEqual({
				byLabel: large,
				stringLabel: us,
				firstOnSingle: ca,
				byValue: extraLarge,
				firstIndex: choose,
				laterIndex: ca,
				multiple: [cheese, ham, olives],
				fullLabel: [priority],
				swapped: z,
				primitives: [
					{ value: "2", label: "Two", index: 4 },
					{ value: "true", label: "Enabled", index: 5 },
				],
			});
			const events = () => cmux.evaluate<string, []>("JSON.stringify(window.selectEvents)");
			const beforeRefusal = await events();
			const noMatch = await cmux
				.select("#country", { value: "us" }, { label: "Mexico" })
				.catch((error: Error) => error.message);
			expect(noMatch).toContain('No <select> option matches {"label":"Mexico"}');
			expect(await cmux.value("#country")).toBe("ca");
			expect(await events()).toBe(beforeRefusal);

			const ternSelect = (selector: string, options: unknown[], coercePrimitives = false) =>
				cmux.evaluate<unknown, []>(
					`globalThis.__ompTernKit.select(${JSON.stringify({ engine: "css", query: selector })}, ${JSON.stringify(normalizeSelectOptions(options, { coercePrimitives }))})`,
				);
			await cmux.evaluate(`(function () {\n${TERN_KIT_SOURCE}\n})()`);
			for (const [selector, options, expected] of [
				["#size", [{ label: "Large" }], large],
				["#size", [{ value: "Large" }], extraLarge],
				["#country", [{ index: 0 }], choose],
				["#country", [{ index: 2 }], ca],
				["#extras", ["Cheese", { value: "ham" }, { index: 2 }], [cheese, ham, olives]],
				["#extras", [{ label: "Priority boarding + $15" }], [priority]],
				[
					"#extras",
					[2, true],
					[
						{ value: "2", label: "Two", index: 4 },
						{ value: "true", label: "Enabled", index: 5 },
					],
				],
			] as const) {
				expect(await ternSelect(selector, [...options], true)).toEqual(expected);
			}
			const ternBefore = await events();
			const ternRefusal = await ternSelect("#country", [{ value: "us" }, { value: "Canada" }]).catch(
				(error: Error) => error.message,
			);
			expect(ternRefusal).toContain("Canada");
			expect(await cmux.value("#country")).toBe("ca");
			expect(await events()).toBe(ternBefore);
		});
	}, 30_000);

	test("presses key combos on the tab, an element and a frame", async () => {
		const code = `const selection = async (frame, selector) => frame.evaluate(selector => { const t = document.querySelector(selector); return [t.selectionStart, t.selectionEnd]; }, selector);
await tab.press("${SHORTCUT}+a", { selector: "#area" });
const page = await selection(tab, "#area");
await tab.evaluate(() => document.querySelector("#area").setSelectionRange(0, 0));
await tab.press("${SHORTCUT}Left+KeyA", { selector: "#area" });
const spelled = await selection(tab, "#area");
const field = await tab.waitFor("#field");
await field.type("abc");
await field.press("Shift+ArrowLeft");
const shifted = await selection(tab, "#field");
await field.press("${SHORTCUT}+a");
await field.type("x");
await (await tab.waitFor("#paste")).press("a", { text: "é" });
const inner = await tab.frame("#inner");
await inner.press("${SHORTCUT}+a", { selector: "#deep" });
const frame = await selection(inner, "#deep");
return { page, spelled, shifted, replaced: await tab.value("#field"), frame, optioned: await tab.value("#paste") };`;
		expect(await runInTab(comboHtml, code)).toEqual({
			page: [0, 11],
			spelled: [0, 11],
			shifted: [2, 3],
			replaced: "x",
			frame: [0, 11],
			optioned: "é",
		});
	}, 30_000);

	// CI runs Linux, where Control+C/V already edit; this is the macOS contract.
	test.skipIf(process.platform !== "darwin")(
		"copies and pastes the selection with the clipboard helpers on macOS",
		async () => {
			const code = `await tab.evaluate(() => { const t = document.querySelector("#area"); t.focus(); t.select(); });
await tab.clipboardCopy();
await tab.focus("#paste");
await tab.clipboardPaste();
return await tab.value("#paste");`;
			expect(await runInTab(comboHtml, code)).toBe("hello world");
		},
		30_000,
	);

	test("a multi-line fill of a textarea or contenteditable inserts its line breaks without pressing Enter", async () => {
		// Like a chat composer, Enter sends what the field holds.
		const html = `<!doctype html><textarea id="msg">old</textarea><div id="composer" contenteditable style="white-space: pre-wrap">draft</div>
<script>
window.sent = [];
for (const box of [msg, composer]) box.addEventListener("keydown", event => { if (event.key === "Enter") sent.push(box.value ?? box.innerText); });
</script>`;
		const code = `await tab.fill("#msg", "a\\nb");
await tab.fill("#composer", "line one\\nline two");
return { value: await tab.value("#msg"), text: await tab.text("#composer"), sent: await tab.evaluate(() => window.sent) };`;
		expect(await runInTab(html, code, 25)).toEqual({ value: "a\nb", text: "line one\nline two", sent: [] });
	}, 40_000);

	test("fill ends with key events on the field for pages that search on them, typing nothing twice", async () => {
		// `#q` searches only on `keyup`, as CyberChef's operation search does, and its input spends the page's user
		// activation on a popup; input in `#opens` and a keydown in `#hops` move focus to a button; a keydown in `#flip`
		// makes it a checkbox; `#box` is a MathML element named like a text field.
		const html = `<!doctype html><input id="q" value="old"><p id="results"></p><input id="opens"><input id="hops">
<input id="flip"><button id="ok">OK</button><math><textarea id="box" tabindex="0"></textarea></math>
<script>
window.events = [];
for (const type of ["keydown", "keypress", "beforeinput", "input", "keyup", "click"]) {
  addEventListener(type, event => events.push([type, event.target.id, event.key ?? "", event.target.value].join(":")), true);
}
q.addEventListener("input", () => window.open()?.close());
q.addEventListener("keyup", () => { results.textContent = q.value + " active:" + navigator.userActivation.isActive; });
opens.addEventListener("input", () => ok.focus());
hops.addEventListener("keydown", () => ok.focus());
flip.addEventListener("keydown", () => { flip.type = "checkbox"; });
</script>`;
		const code = `await tab.fill("#box", "x");
const boxKeys = await tab.evaluate(() => window.events.splice(0).filter(event => event.startsWith("key")));
await tab.fill("#q", "to base64");
const results = await tab.text("#results");
await tab.fill("#opens", " ");
await tab.fill("#hops", "x");
const flip = await tab.fill("#flip", "x").then(() => "", error => error.message);
return { boxKeys, results, flip, events: await tab.evaluate(() => window.events) };`;
		expect(await runInTab(html, code, 25)).toEqual({
			results: "to base64 active:false",
			flip: expect.stringContaining("could not verify the value"),
			events: [
				"beforeinput:q::",
				"input:q::to base64",
				"keydown:q:4:to base64",
				"keyup:q:4:to base64",
				"beforeinput:opens::",
				"input:opens:: ",
				"beforeinput:hops::",
				"input:hops::x",
				"keydown:hops:x:x",
				"beforeinput:flip::",
				"input:flip::x",
				"keydown:flip:x:x",
			],
			boxKeys: [],
		});
	}, 40_000);

	test("clearing a field with an empty fill reports the change to the page", async () => {
		// The input listener mirrors a framework value tracker (React's): it records
		// programmatic assignments and reports only input whose value differs from them.
		const clearedHtml = `<!doctype html><input id="q" value="stale">
<script>
window.reported = [];
const field = document.querySelector("#q");
const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
let tracked = field.value;
Object.defineProperty(field, "value", {
  configurable: true,
  get() { return native.get.call(this); },
  set(next) { tracked = String(next); native.set.call(this, next); },
});
field.addEventListener("input", () => {
  if (field.value === tracked) return;
  tracked = field.value;
  reported.push("input:" + field.value);
});
field.addEventListener("change", () => reported.push("change:" + field.value));
</script>`;
		const code = `await tab.fill("#q", "");
// A field that is already empty has nothing to report.
await tab.fill("#q", "");
return { value: await tab.value("#q"), reported: await tab.evaluate(() => window.reported) };`;
		expect(await runInTab(clearedHtml, code, 25)).toEqual({ value: "", reported: ["input:", "change:"] });
	}, 40_000);

	test("reports when Chromium text input is blocked, redirected, or only partly typed", async () => {
		const html = `<!doctype html>
<input id="blocked" onbeforeinput="event.preventDefault()">
<input id="partial" value="99" onfocus="this.setSelectionRange(1, 1)" onbeforeinput="if (event.data === 'b') event.preventDefault()">
<div id="editor" contenteditable><input id="redirect" value="keep me" onfocus="this.parentElement.focus()">Keep the editor</div>
<iframe id="inner" srcdoc="<textarea id='field' onbeforeinput='event.preventDefault()'></textarea>"></iframe>`;
		const code = `const refusal = op => op().then(() => "", error => error.message);
const handle = await tab.waitFor("#partial");
const frame = await tab.frame("#inner");
return {
  blockedFill: await refusal(() => tab.fill("#blocked", "hello")),
  partialType: await refusal(() => handle.type("abc")),
  frameType: await refusal(() => frame.type("#field", "hello")),
  redirectFill: await refusal(() => tab.fill("#redirect", "hello")),
  redirectType: await refusal(() => tab.type("#redirect", "hello")),
  partial: await tab.value("#partial"),
  redirected: await tab.value("#redirect"),
  editor: await tab.text("#editor"),
};`;
		const mismatch = expect.stringContaining("did not retain the requested value");
		const unfocused = expect.stringContaining("did not take focus");
		expect(await runInTab(html, code)).toEqual({
			blockedFill: mismatch,
			partialType: mismatch,
			frameType: mismatch,
			redirectFill: unfocused,
			redirectType: unfocused,
			partial: "9ac9",
			redirected: "keep me",
			editor: "Keep the editor",
		});
	}, 30_000);

	test("checks React-controlled inputs after their handlers, without faking a declined update", async () => {
		const fixtures = path.join(import.meta.dir, "../fixtures");
		const [react, reactDom] = await Promise.all([
			Bun.file(path.join(fixtures, "react-18.3.1.production.min.js")).text(),
			Bun.file(path.join(fixtures, "react-dom-18.3.1.production.min.js")).text(),
		]);
		const html = `<!doctype html><div id="root"></div>
<script>${react}</script><script>${reactDom}</script>
<script>
window.events = [];
const h = React.createElement;
function Form() {
	const [text, setText] = React.useState("60");
	const [checked, setChecked] = React.useState(false);
	const update = (label, setter, key) => e => {
		events.push([label, e.target[key], e.nativeEvent.isTrusted]);
		setter(e.target[key]);
	};
	return h("div", null,
		h("input", { id: "text", value: text, onChange: update("text", setText, "value") }),
		h("input", { id: "fixed", value: "kept", onChange: () => {} }),
		h("input", { id: "check", type: "checkbox", checked, onChange: update("check", setChecked, "checked") }),
		h("input", { id: "fixed-check", type: "checkbox", checked: true, onChange: () => {} }),
		h("output", { id: "model" }, JSON.stringify({ text, checked }))
	);
}
ReactDOM.createRoot(document.querySelector("#root")).render(h(Form));
</script>`;
		const code = `const refusal = op => op().then(() => "", error => error.message);
const field = await tab.waitFor("#text");
await field.fill("96");
await field.fill("");
await tab.type("#text", "7");
await tab.check("#check");
await tab.check("#check");
const fixed = await refusal(() => tab.fill("#fixed", "ignored"));
const clear = await refusal(() => tab.fill("#fixed", ""));
const fixedCheck = await refusal(async () => (await tab.waitFor("#fixed-check")).uncheck());
return {
  fixed, clear, fixedCheck,
  model: JSON.parse(await tab.text("#model")),
  text: await tab.value("#fixed"),
  checked: await tab.evaluate(() => document.querySelector("#fixed-check").checked),
  events: await tab.evaluate(() => window.events),
};`;
		expect(await runInTab(html, code)).toEqual({
			fixed: expect.stringContaining("did not retain the requested value"),
			clear: expect.stringContaining("did not retain the requested value"),
			fixedCheck: expect.stringContaining("did not become unchecked"),
			model: { text: "7", checked: true },
			text: "kept",
			checked: true,
			events: [
				["text", "96", true],
				["text", "", false], // Empty fill uses the native setter and bubbles input to React.
				["text", "7", true],
				["check", true, true],
			],
		});
	}, 30_000);

	test("verifies Chromium fills against native normalization but not a page resetting a picker", async () => {
		const html = `<!doctype html>
<input id="number" type="number"><input id="text"><input id="email" type="email" multiple>
<input id="date" type="date" value="2026-01-01" oninput="queueMicrotask(() => this.value = '2026-01-01')">`;
		const code = `await tab.fill("#number", " +.5 ");
await tab.fill("#text", "one\\r\\ntwo\\n");
await tab.fill("#email", " a@b , c@d ");
const reset = await tab.fill("#date", "2026-10-12").then(() => "", error => error.message);
return [await tab.value("#number"), await tab.value("#text"), await tab.value("#email"), await tab.value("#date"), reset];`;
		expect(await runInTab(html, code)).toEqual([
			".5",
			"one two",
			"a@b,c@d",
			"2026-01-01",
			expect.stringContaining("did not retain the requested value"),
		]);
	}, 30_000);

	test("fills and clears a rich-text editor that keeps its own model", async () => {
		// Like Slate and Lexical, the editor applies input to its own model through beforeinput, renders
		// from that model, and undoes any DOM write it did not make itself.
		const editorHtml = `<!doctype html><div id="editor" contenteditable></div>
<script>
const editor = document.querySelector("#editor");
window.model = "old query";
const observer = new MutationObserver(() => render());
function render(caret) {
  observer.disconnect();
  editor.textContent = model;
  if (caret !== undefined && editor.firstChild) getSelection().collapse(editor.firstChild, caret);
  observer.observe(editor, { childList: true, characterData: true, subtree: true });
}
const offset = (node, at) => (node === editor ? (at === 0 ? 0 : model.length) : at);
editor.addEventListener("beforeinput", event => {
  event.preventDefault();
  const [range] = event.getTargetRanges();
  const start = offset(range.startContainer, range.startOffset);
  const end = offset(range.endContainer, range.endOffset);
  const inserted = event.inputType === "insertText" ? event.data : "";
  model = model.slice(0, start) + inserted + model.slice(end);
  render(start + inserted.length);
});
render();
</script>`;
		const code = `await tab.fill("#editor", "new query");
const filled = await tab.evaluate(() => window.model);
await tab.fill("#editor", "");
return { filled, cleared: await tab.evaluate(() => window.model) };`;
		expect(await runInTab(editorHtml, code, 25)).toEqual({ filled: "new query", cleared: "" });
	}, 40_000);

	test("fills an editor that applies input at the selection it read once after focus", async () => {
		// Like Slate while its render lags behind, the editor reads the page's selection once after focus and
		// applies the next input there, whatever the page's selection has become since.
		const syncedHtml = `<!doctype html><div id="editor" contenteditable>old query</div>
<script>
const editor = document.querySelector("#editor");
window.model = "old query";
let synced = [0, 0];
let reading = false;
editor.addEventListener("focus", () => { reading = true; });
const offset = (node, at) => (node === editor ? (at === 0 ? 0 : model.length) : at);
document.addEventListener("selectionchange", () => {
  if (!reading) return;
  reading = false;
  const range = getSelection().getRangeAt(0);
  synced = [offset(range.startContainer, range.startOffset), offset(range.endContainer, range.endOffset)];
});
editor.addEventListener("beforeinput", event => {
  event.preventDefault();
  const inserted = event.inputType === "insertText" ? event.data : "";
  model = model.slice(0, synced[0]) + inserted + model.slice(synced[1]);
  editor.textContent = model;
});
</script>`;
		const code = `await tab.fill("#editor", "new query");
return await tab.evaluate(() => window.model);`;
		expect(await runInTab(syncedHtml, code, 25)).toBe("new query");
	}, 40_000);

	test("an empty fill deletes every content of an editing host and nothing outside an element inside one", async () => {
		// The blank span holds only an empty text node: its selected contents show nothing, so a Backspace there
		// would delete the "p" before it.
		const clearHtml = `<!doctype html><div id="pictured" contenteditable><img alt="pic" width="20" height="20"
src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div><div id="hidden" contenteditable><span style="display:none">old</span></div>
<div id="host" contenteditable>keep<span id="blank"></span>this</div>
<script>document.querySelector("#blank").append("");</script>`;
		const code = `await tab.fill("#pictured", "");
await tab.fill("#hidden", "");
await tab.fill("#blank", "");
return {
	images: await tab.count("#pictured img"),
	hidden: await tab.evaluate(() => document.querySelector("#hidden").textContent),
	host: await tab.text("#host"),
};`;
		expect(await runInTab(clearHtml, code, 25)).toEqual({ images: 0, hidden: "", host: "keepthis" });
	}, 40_000);

	test("refuses to fill a contenteditable whose focus handler moves focus off it, but follows a host handing focus inside", async () => {
		// One editor sends focus to another control, one to a focusable wrapper around it; a host hands focus to its child.
		const focusHtml = `<!doctype html><input id="other" value="keep"><div id="editor" contenteditable>old</div>
<div id="wrapper" tabindex="-1"><div id="wrapped" contenteditable>old</div></div>
<div id="host" contenteditable>keep<span id="target" tabindex="0">old</span>end</div>
<script>
document.querySelector("#editor").addEventListener("focus", () => document.querySelector("#other").focus());
document.querySelector("#wrapped").addEventListener("focus", () => document.querySelector("#wrapper").focus());
document.querySelector("#host").addEventListener("focus", () => document.querySelector("#target").focus());
</script>`;
		const code = `const refusal = selector => tab.fill(selector, "new").then(() => "", error => error.message);
const refused = [await refusal("#editor"), await refusal("#wrapped")];
await tab.fill("#target", "new");
return {
	refused,
	other: await tab.value("#other"),
	editor: await tab.text("#editor"),
	wrapped: await tab.text("#wrapped"),
	host: await tab.text("#host"),
};`;
		const outcome = await runInTab<{ refused: string[] }>(focusHtml, code, 25);
		for (const refused of outcome.refused) expect(refused).toContain("does not keep focus");
		expect(outcome).toMatchObject({ other: "keep", editor: "old", wrapped: "old", host: "keepnewend" });
	}, 40_000);

	test("fills and clears a contenteditable inside a closed shadow root through its observed handle", async () => {
		const closedHtml = `<!doctype html><div id="host"></div>
<script>
const root = document.querySelector("#host").attachShadow({ mode: "closed" });
root.innerHTML = '<div contenteditable role="textbox" aria-label="Closed editor">old</div>';
window.closedEditor = root.firstChild;
</script>`;
		const code = `const { elements } = await tab.observe();
const editor = await tab.id(elements.find(element => element.name === "Closed editor").id);
await editor.fill("new");
const filled = await tab.evaluate(() => window.closedEditor.textContent);
await editor.fill("");
return { filled, cleared: await tab.evaluate(() => window.closedEditor.textContent) };`;
		expect(await runInTab(closedHtml, code, 25)).toEqual({ filled: "new", cleared: "" });
	}, 40_000);

	test("fills colour, date, time and range inputs with their value instead of typing into them", async () => {
		const pickersHtml = `<!doctype html><input id="color" type="color"><input id="date" type="date">
<input id="time" type="time"><input id="datetime-local" type="datetime-local"><input id="month" type="month">
<input id="week" type="week"><input id="range" type="range" min="0" max="10"><div id="host"></div>
<script>
window.reported = [];
for (const field of document.querySelectorAll("input")) {
  field.addEventListener("input", () => reported.push("input:" + field.id + "=" + field.value));
  field.addEventListener("change", () => reported.push("change:" + field.id + "=" + field.value));
}
document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<input id="shadow-date" type="date">';
// What crosses the shadow boundary to a listener on the document.
for (const type of ["input", "change"]) {
  document.addEventListener(type, event => {
    if (event.target.id === "host") reported.push(type + ":host=" + event.composedPath()[0].value);
  });
}
</script>`;
		// Typing left the colour at #000000, turned the date into 61012-02-02, the range at 5, and a
		// second time fill emptied the field.
		const code = `const filled = {
  color: "#FF8800",
  date: "2026-10-12",
  time: "14:30",
  "datetime-local": "2026-10-12T14:30",
  month: "2026-10",
  week: "2026-W41",
  range: "7",
};
for (const [id, value] of Object.entries(filled)) await tab.fill("#" + id, value);
await tab.fill("#time", "16:45");
await tab.fill("#month", "");
// Filling the value a field already holds changes nothing, so it reports nothing.
await tab.fill("#week", "2026-W41");
await tab.fill("pierce/#shadow-date", "2026-10-12");
const read = async () => {
  const values = {};
  for (const id of Object.keys(filled)) values[id] = await tab.value("#" + id);
  return values;
};
const values = await read();
const refused = [];
for (const [id, value] of [["date", "12/10/2026"], ["color", "nonsense"], ["color", ""], ["range", "11"], ["range", ""], ["range", "0x5"]]) {
  try { await tab.fill("#" + id, value); } catch (error) { refused.push(error.message); }
}
// An exponent spelling of the current value is accepted and changes nothing.
await tab.fill("#range", "7e0");
return { values, reported: await tab.evaluate(() => window.reported), refused, after: await read() };`;
		const value = await runInTab<{
			values: Record<string, string>;
			reported: string[];
			refused: string[];
			after: Record<string, string>;
		}>(pickersHtml, code, 25);
		expect(value.values).toEqual({
			color: "#ff8800",
			date: "2026-10-12",
			time: "16:45",
			"datetime-local": "2026-10-12T14:30",
			month: "",
			week: "2026-W41",
			range: "7",
		});
		// Each fill reports its value once, the way a pick in the native picker does; a refused one reports nothing.
		expect(value.reported).toEqual([
			...[
				["color", "#ff8800"],
				["date", "2026-10-12"],
				["time", "14:30"],
				["datetime-local", "2026-10-12T14:30"],
				["month", "2026-10"],
				["week", "2026-W41"],
				["range", "7"],
				["time", "16:45"],
				["month", ""],
			].flatMap(([id, filled]) => [`input:${id}=${filled}`, `change:${id}=${filled}`]),
			// Like Chrome's own events, input leaves a shadow root and change stays inside it.
			"input:host=2026-10-12",
		]);
		expect(value.refused).toEqual(
			[
				["date", "12/10/2026"],
				["color", "nonsense"],
				["color", ""],
				["range", "11"],
				["range", ""],
				["range", "0x5"],
			].map(([type, refused]) => expect.stringContaining(`<input type=${type}> does not accept "${refused}"`)),
		);
		// A refused fill leaves the value it found.
		expect(value.after).toEqual(value.values);
	}, 40_000);

	test("fills a colour by any CSS name and leaves a refused picker following its value attribute", async () => {
		const html = `<!doctype html><input id="color" type="color" value="#123456"><input id="date" type="date" value="2026-10-12">`;
		const code = `const colors = [];
// A colour the input stores as #000000 is taken only if it draws black, so the last three leave red in place.
for (const value of ["red", "oklab(0.5 0.1 0.1)", "rgb(0 0 0)", "oklab(0 0 0)", "color(srgb 0 0 0)", "currentcolor", "red", "var(--missing)", "light-dark(red, blue)", "rgb(from red r g b)"]) {
  colors.push(await tab.fill("#color", value).then(() => tab.value("#color"), error => error.message));
}
const refused = await tab.fill("#date", "12/10/2026").then(() => "", error => error.message);
// An input nothing has written to still takes its value from the attribute.
await tab.evaluate(() => document.querySelector("#date").setAttribute("value", "2020-01-01"));
return { colors, color: await tab.value("#color"), refused, date: await tab.value("#date") };`;
		expect(await runInTab(html, code)).toEqual({
			colors: [
				"#ff0000",
				"#a14203",
				"#000000",
				"#000000",
				"#000000",
				"#000000",
				"#ff0000",
				...["var(--missing)", "light-dark(red, blue)", "rgb(from red r g b)"].map(refused =>
					expect.stringContaining(`<input type=color> does not accept "${refused}"`),
				),
			],
			color: "#ff0000",
			refused: expect.stringContaining('<input type=date> does not accept "12/10/2026"'),
			date: "2020-01-01",
		});
	}, 30_000);

	test.each([
		[
			"fills a picker input on an XHTML page with its value",
			`data:application/xhtml+xml,${encodeURIComponent(`<html xmlns="http://www.w3.org/1999/xhtml"><body><input id="date" type="date"/></body></html>`)}`,
			"2026-10-12",
			{ refused: "", date: "2026-10-12" },
		],
		// An XML document's createElement makes a generic element that keeps any value, not an input.
		[
			"refuses a value a picker input rejects on an XML page",
			`data:application/xml,${encodeURIComponent(`<root><input xmlns="http://www.w3.org/1999/xhtml" id="date" type="date" value="2026-10-12"/></root>`)}`,
			"12/10/2026",
			{ refused: expect.stringContaining('<input type=date> does not accept "12/10/2026"'), date: "2026-10-12" },
		],
	])(
		"%s",
		async (_label, url, value, expected) => {
			const code = `const refused = await tab.fill("#date", ${JSON.stringify(value)}).then(() => "", error => error.message);
return { refused, date: await tab.value("#date") };`;
			expect(await runInTab({ url }, code)).toEqual(expected);
		},
		30_000,
	);

	test("fills a customized built-in picker past a value tracker on the element", async () => {
		// Like React's value tracker: an own `value` on the element that records each write through it, so an
		// input event whose value it already recorded reads as no change. The element is a customized built-in, whose
		// own prototype does not hold `value`; both an observed element's handle and `tab.fill` must still reach the
		// native setter.
		const trackerHtml = `<!doctype html><script>
customElements.define("x-range", class extends HTMLInputElement {}, { extends: "input" });
</script><input id="volume" is="x-range" type="range" min="0" max="10" aria-label="Volume"><script>
const field = document.querySelector("#volume");
const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
let tracked = field.value;
Object.defineProperty(field, "value", {
  configurable: true,
  get() { return native.get.call(this); },
  set(next) { tracked = String(next); native.set.call(this, next); },
});
window.seen = [];
field.addEventListener("input", () => {
  if (field.value !== tracked) seen.push(field.value);
  tracked = field.value;
});
</script>`;
		const code = `const { elements } = await tab.observe();
const main = await tab.id(elements.find(element => element.name === "Volume").id);
await main.fill("7");
await tab.fill("#volume", "3");
return await tab.evaluate(() => ({ customized: Object.getPrototypeOf(document.querySelector("#volume")) !== HTMLInputElement.prototype, seen: window.seen }));`;
		expect(await runInTab(trackerHtml, code)).toEqual({ customized: true, seen: ["7", "3"] });
	}, 30_000);

	test("fills a customized built-in picker without running the page class's own constructor or value accessor", async () => {
		// The page's class counts its instances and overrides `value` to log each write. Fill validates on a plain
		// input and reaches the native setter, so it makes no instance and the accessor never runs.
		const accessorHtml = `<!doctype html><script>
window.calls = [];
window.made = 0;
customElements.define("x-range", class extends HTMLInputElement {
  constructor() { super(); made++; }
  get value() { return super.value; }
  set value(next) { calls.push(next); super.value = next; }
}, { extends: "input" });
</script><input id="volume" is="x-range" type="range" min="0" max="10" aria-label="Volume">`;
		const code = `await tab.fill("#volume", "3");
const filled = await tab.value("#volume");
const { elements } = await tab.observe();
await (await tab.id(elements.find(element => element.name === "Volume").id)).fill("7");
return {
  customized: await tab.evaluate(() => Object.getPrototypeOf(document.querySelector("#volume")) !== HTMLInputElement.prototype),
  values: [filled, await tab.value("#volume")],
  calls: await tab.evaluate(() => window.calls),
  made: await tab.evaluate(() => window.made),
};`;
		expect(await runInTab(accessorHtml, code)).toEqual({ customized: true, values: ["3", "7"], calls: [], made: 1 });
	}, 30_000);

	// Backgrounded headless tabs deliver no animation frames, which stalls every Puppeteer `Locator` precondition
	// (viewport/stability/enabled) forever. Virtual time pinned at "pause" reproduces that state deterministically.
	test("fills page and frame selectors on a tab that produces no animation frames", async () => {
		const starvedHtml = `<!doctype html><input id="q" value="stale"><div id="editable" contenteditable>stale</div>
<button id="top" onclick="this.dataset.clicked=1">Top level</button>
<iframe id="inner" srcdoc='<!doctype html><input id="deep" value="stale"><button id="go" onclick="this.dataset.clicked=1">Go</button>'></iframe>`;
		const code = `await tab.waitFor("#inner");
const cdp = await page.createCDPSession();
await cdp.send("Emulation.setVirtualTimePolicy", { policy: "pause" });
await tab.fill("#q", "typed");
const inner = await tab.frame("#inner");
await inner.fill("#deep", "nested");
await tab.fill("#editable", "replaced");
await inner.click("#go");
await tab.click("text/Top level");
return {
	page: await tab.value("#q"),
	frame: await inner.value("#deep"),
	editable: await tab.text("#editable"),
	clicked: await inner.attr("#go", "data-clicked"),
	textClicked: await tab.attr("#top", "data-clicked"),
};`;
		expect(await runInTab(starvedHtml, code, 25)).toEqual({
			page: "typed",
			frame: "nested",
			editable: "replaced",
			clicked: "1",
			textClicked: "1",
		});
	}, 40_000);

	test("checks custom-styled checkboxes where their drawn box is, for the left button only", async () => {
		// #terms, #nested and #shadowed hold a link or button inside the label, which no click may follow.
		const customHtml = `<!doctype html><style>label { position: relative; display: block; padding: 4px 24px } input { position: absolute; left: 4px; top: 4px; margin: 0 } .box { position: absolute; left: 2px; top: 2px; width: 18px; height: 18px; background: #fff; border: 1px solid #333 }</style>
<label><input id="faded" type="checkbox" style="opacity:0"><span style="position:absolute;left:4px;top:4px;width:14px;height:14px;border:1px solid #333"></span>Faded option</label>
<label><input id="covered" type="checkbox"><span class="box"></span>Covered option</label>
<label style="display:inline-block"><input id="terms" type="checkbox" style="opacity:0"><span class="box"></span>I agree to the <a href="#terms-page">Terms of Service and Privacy Policy</a></label>
<label><input id="nested" type="checkbox"><button class="box" type="button"></button>Nested option</label>
<label><input id="shadowed" type="checkbox"><a class="box" href="#tos"><x-icon></x-icon></a>Shadowed option</label>
<script>customElements.define("x-icon", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<span style="display:block;width:18px;height:18px"></span>'; } });</script>
<script>
window.changes = 0;
window.links = 0;
document.addEventListener("change", event => { if (event.isTrusted) changes++; });
document.addEventListener("click", event => { if (event.target.closest("a")) { links++; event.preventDefault(); } });
</script>`;
		const code = `await tab.check("#faded");
await tab.check("#covered");
await tab.uncheck("#covered");
await tab.click("#covered");
await tab.check("#terms");
const refusal = click => click().then(() => "pressed", error => error.message);
const nested = await refusal(() => tab.click("#nested"));
const shadowed = await refusal(() => tab.click("#shadowed"));
const { elements } = await tab.observe();
const covered = await tab.id(elements.find(element => element.name === "Covered option").id);
const rightClick = await refusal(() => covered.click({ button: "right" }));
const state = await tab.evaluate(() => ({
	faded: document.querySelector("#faded").checked,
	covered: document.querySelector("#covered").checked,
	terms: document.querySelector("#terms").checked,
	changes: window.changes,
	links: window.links,
}));
return { ...state, nested, shadowed, rightClick };`;
		expect(await runInTab(customHtml, code)).toEqual({
			faded: true,
			covered: true,
			terms: true,
			// One trusted change per call: a state forced through the DOM fires an untrusted one.
			changes: 5,
			links: 0,
			nested: expect.stringContaining("covered by <button.box>"),
			shadowed: expect.stringContaining("covered by"),
			rightClick: expect.stringContaining("covered by <span.box>"),
		});
	}, 30_000);

	test("does not overwrite page-owned switches or a cancelled checkbox click", async () => {
		const html = `<!doctype html>
<input id="cancel" type="checkbox" onclick="event.preventDefault()">
<button id="fixed" role="switch" aria-checked="false">Fixed</button>
<button id="switch" role="switch" aria-checked="false"
  onclick="if (event.isTrusted) this.setAttribute('aria-checked', 'true')">Toggle</button>
<input id="radio" type="radio" checked oninput="this.checked = true">`;
		const code = `const refusal = op => op().then(() => "", error => error.message);
await tab.check("#switch");
return {
  cancelled: await refusal(() => tab.check("#cancel")),
  fixed: await refusal(() => tab.check("#fixed")),
  radio: await refusal(() => tab.uncheck("#radio")),
  state: await tab.evaluate(() => [document.querySelector("#cancel").checked,
    document.querySelector("#fixed").getAttribute("aria-checked"),
    document.querySelector("#switch").getAttribute("aria-checked"),
    document.querySelector("#radio").checked]),
};`;
		expect(await runInTab(html, code)).toEqual({
			cancelled: expect.stringContaining("did not become checked"),
			fixed: expect.stringContaining("did not become checked"),
			radio: expect.stringContaining("did not become unchecked"),
			state: [false, "false", "true", true],
		});
	}, 30_000);

	test("clicks a radio or checkbox whose real input is transparent, by id, ref and selector", async () => {
		// GOV.UK radios: the opacity:0 input sits on top of the circle its label draws. #agree's label draws over its input.
		const radiosHtml = `<!doctype html><style>
.item { display: flex; position: relative; margin-bottom: 10px }
.radio { z-index: 1; width: 44px; height: 44px; margin: 0; opacity: 0 }
.item label::before { content: ""; position: absolute; top: 2px; left: 2px; width: 40px; height: 40px; border: 2px solid; border-radius: 50%; box-sizing: border-box }
#agree { position: absolute; left: 0; top: 0; width: 44px; height: 44px; margin: 0; opacity: 0 }
#agree + label { padding-left: 50px }
</style>
<div class="item"><input class="radio" id="maternity" name="leave" type="radio"><label for="maternity">Maternity</label></div>
<div class="item"><input class="radio" id="paternity" name="leave" type="radio"><label for="paternity">Paternity</label></div>
<div class="item"><input id="agree" type="checkbox"><label for="agree">I agree</label></div>
<script>window.changes = 0; document.addEventListener("change", event => { if (event.isTrusted) changes++; });</script>`;
		const code = `const { elements } = await tab.observe();
await (await tab.id(elements.find(element => element.name === "Maternity").id)).click();
const ref = (await tab.ariaSnapshot()).match(/radio "Paternity".*\\[ref=(e\\d+)\\]/)[1];
await (await tab.ref(ref)).click();
await tab.click("#agree");
return await tab.evaluate(() => ({
	leave: document.querySelector("input[name=leave]:checked")?.id,
	agree: document.querySelector("#agree").checked,
	changes: window.changes,
}));`;
		// One trusted change per click: each one really reached its input.
		expect(await runInTab(radiosHtml, code)).toEqual({ leave: "paternity", agree: true, changes: 3 });
	}, 30_000);

	test("clicks a checkbox hidden from the pointer through its label, and a label its own input lies over", async () => {
		// Design-system checkboxes: the real input is pointer-events:none, off-screen, zero-size or clipped, and its
		// label, around it or pointing at it with for=, is what the page draws. #material's transparent input lies over
		// its label, as #notes does over its own. #veiled's label is under an overlay, #linked's centre is a link, and
		// #far's label is a page below its fixed input.
		const hiddenHtml = `<!doctype html><style>
label { display: inline-block; padding: 6px 6px 6px 34px; position: relative }
.row { position: relative; margin: 4px 0 }
.pe { pointer-events: none; position: absolute; left: 6px; top: 10px; margin: 0 }
.off { position: absolute; left: -999em }
.zero { position: absolute; width: 0; height: 0; margin: 0; border: 0; appearance: none }
.clip { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); border: 0 }
#material, #notes { position: absolute; left: 0; top: 0; width: 160px; height: 34px; margin: 0; opacity: 0; z-index: 1 }
#veil { position: absolute; left: 0; width: 300px; height: 40px; z-index: 1 }
#far { position: fixed; left: 4px; top: 4px; margin: 0; pointer-events: none }
</style>
${["pe", "off", "zero", "clip"]
	.map(
		shape => `<div class="row"><label><input class="${shape}" type="checkbox">${shape} around</label></div>
<div class="row"><input class="${shape}" type="checkbox" id="${shape}-for"><label for="${shape}-for">${shape} for</label></div>`,
	)
	.join("\n")}
<div class="row"><input type="checkbox" id="material"><label for="material">Material</label></div>
<div id="veil"></div><div class="row"><input class="off" type="checkbox" id="veiled"><label for="veiled">Veiled</label></div>
<div class="row"><input class="pe" type="checkbox" id="linked"><label for="linked"><a href="#terms">the terms</a></label></div>
<div class="row"><textarea id="notes"></textarea><label for="notes">Notes</label></div>
<x-closed></x-closed>
<input type="checkbox" id="far"><div style="height: 3000px"></div><label for="far">Far</label>
<script>
window.changes = 0;
window.links = 0;
document.addEventListener("change", event => { if (event.isTrusted) changes++; });
document.addEventListener("click", event => { if (event.target.closest("a")) { links++; event.preventDefault(); } });
// A closed shadow root, whose host is all a hit test outside it sees: a visible checkbox is still clicked.
customElements.define("x-closed", class extends HTMLElement {
	constructor() {
		super();
		const root = this.attachShadow({ mode: "closed" });
		root.innerHTML = '<label><input type="checkbox">closed around</label>';
		window.closedInputs = root.querySelectorAll("input");
	}
});
</script>`;
		const code = `const { elements } = await tab.observe();
for (const element of elements.filter(element => element.role === "checkbox" && / (around|for)$/.test(element.name))) {
	await (await tab.id(element.id)).click();
}
await tab.click('label[for="material"]');
await tab.click("#far");
const refusal = click => click().then(() => "clicked", error => error.message);
const veiled = await refusal(() => tab.click("#veiled"));
const linked = await refusal(() => tab.click("#linked"));
const notes = await refusal(() => tab.click('label[for="notes"]'));
return await tab.evaluate(refusals => ({
	checked: Array.from(document.querySelectorAll("input"), input => input.checked),
	changes: window.changes,
	closed: Array.from(window.closedInputs, input => input.checked),
	links: window.links,
	notesFocused: document.activeElement?.id === "notes",
	...refusals,
}), { veiled, linked, notes });`;
		expect(await runInTab(hiddenHtml, code)).toEqual({
			// The eight hidden shapes, #material, #veiled, #linked, #far.
			checked: [true, true, true, true, true, true, true, true, true, false, false, true],
			// One trusted change per click: each one really reached its input.
			changes: 10,
			closed: [true],
			links: 0,
			notesFocused: false,
			veiled: expect.stringContaining("blocked: covered by <div#veil>"),
			linked: expect.stringContaining("blocked: covered by <a>"),
			notes: expect.stringContaining("blocked: covered by <textarea#notes>"),
		});
	}, 30_000);

	test("never aims a click at a label that cannot reach its hidden checkbox", async () => {
		await withPage(async page => {
			// #boxed and its label sit in the shadow root of a zero-size host, which clips them: the label's centre is
			// the body's. #nested's label centre is a link in an open shadow root. #veiled and #faint are visible under
			// their parent's ::after, not clipped, #faint despite a clip rule. #gone has no box, its label a page below.
			// #closed and its label sit in a closed shadow root. #bar's `labels` throws. #dim-label lies under its own
			// disabled checkbox. #inside sits in a modal dialog under an inert shell, which the dialog escapes; #outside
			// is outside it, with its label inside; #stacked is in a second modal over the first. #snug is clipped away
			// inside the slot of an open root's visible wrapper; #typed's label centre is editable, #drawn's an SVG link.
			await page.setContent(`<style>.veil { position: relative; display: inline-block } .veil::after { content: ""; position: absolute; inset: -4px }</style>
<input type="checkbox" id="off" disabled style="pointer-events:none"><label for="off">Off</label>
<div inert><input type="checkbox" id="asleep" style="pointer-events:none"></div><label for="asleep">Asleep</label>
<div style="interactivity: inert"><input type="checkbox" id="styled" style="pointer-events:none"></div><label for="styled">Styled</label>
<div id="tiny" style="width: 0; height: 0; overflow: hidden"></div><div id="nest"></div><div id="sealed"></div>
<div id="wrap"><input type="checkbox" id="snug" style="clip-path: inset(50%)"></div><label for="snug">Snug</label>
<input type="checkbox" id="typed" style="pointer-events:none"><label for="typed"><span contenteditable="plaintext-only">Typed</span></label>
<input type="checkbox" id="drawn" style="pointer-events:none"><label for="drawn"><svg width="80" height="20"><a xlink:href="#terms"><rect width="80" height="20"></rect></a></svg></label>
<div class="veil"><input type="checkbox" id="veiled"></div><label for="veiled">Veiled</label>
<div class="veil"><input type="checkbox" id="faint" style="clip-path: inset(0)"></div><label for="faint">Faint</label>
<div style="display: none"><input type="checkbox" id="gone"></div>
<div role="toolbar" id="bar">Bar</div>
<div style="position:relative"><input type="checkbox" disabled id="dim" style="position:absolute;left:0;top:0;width:160px;height:34px;margin:0;opacity:0;z-index:1"><label id="dim-label" for="dim" style="display:inline-block;padding:8px 40px">Dim</label></div>
<div style="position:relative"><input type="checkbox" id="lid" style="position:absolute;left:0;top:0;width:160px;height:34px;margin:0;opacity:0;z-index:1"><label id="lid-label" for="lid" style="display:inline-block;padding:8px 40px">Lid</label></div>
<input type="checkbox" id="live" style="pointer-events:none"><label for="live">Live</label>
<div inert><dialog id="modal"><input type="checkbox" id="inside" style="pointer-events:none"><label for="inside">Inside</label></dialog></div>
<dialog id="upper"><input type="checkbox" id="stacked" style="pointer-events:none"><label for="stacked">Stacked</label></dialog>
<input type="checkbox" id="outside" style="pointer-events:none"><label for="outside">Outside</label>
<div style="height: 3000px"></div><label for="gone">Gone</label>`);
			const shadowed = await page.evaluateHandle(`(() => {
	const tiny = document.getElementById("tiny").attachShadow({ mode: "open" });
	tiny.innerHTML = '<input type="checkbox" id="boxed" style="pointer-events:none"><label for="boxed">Boxed</label>';
	const nest = document.getElementById("nest").attachShadow({ mode: "open" });
	nest.innerHTML = '<input type="checkbox" id="nested" style="pointer-events:none"><label for="nested"><span id="link"></span></label>';
	nest.getElementById("link").attachShadow({ mode: "open" }).innerHTML = '<a href="#terms">the terms and conditions</a>';
	const sealed = document.getElementById("sealed").attachShadow({ mode: "closed" });
	sealed.innerHTML = '<input type="checkbox" id="closed" style="pointer-events:none"><label for="closed">Closed</label>';
	Object.defineProperty(document.getElementById("bar"), "labels", { get() { throw new Error("unresolved"); } });
	document.getElementById("wrap").attachShadow({ mode: "open" }).innerHTML = '<div style="padding: 12px; background: #eee"><slot></slot></div>';
	return { boxed: tiny.getElementById("boxed"), nested: nest.getElementById("nested"), closed: sealed.getElementById("closed") };
})()`);
			const aims: Record<string, unknown> = {};
			const aim = async (id: string, button?: "right") => {
				const handle = ["boxed", "nested", "closed"].includes(id)
					? (await shadowed.getProperty(id)).asElement()
					: await page.$(`#${id}`);
				if (!handle) throw new Error(`#${id} missing`);
				const result = await isClickActionable(handle as ElementHandle, undefined, { button, throughLabel: true });
				aims[button ? `${id}:${button}` : id] = result.ok
					? result.label === undefined
						? "point"
						: "label"
					: result.reason;
				await handle.dispose();
			};
			const ids = [
				"off",
				"asleep",
				"styled",
				"boxed",
				"nested",
				"closed",
				"veiled",
				"faint",
				"dim-label",
				"snug",
				"typed",
				"drawn",
			];
			for (const id of ids) {
				await aim(id);
			}
			// A label's own checkbox lying over it takes only the left click the label forwards.
			await aim("lid-label");
			await aim("lid-label", "right");
			for (const id of ["gone", "bar", "live"]) await aim(id);
			aims.scrolled = await page.evaluate("scrollY");
			await page.evaluate(`modal.showModal(); modal.append(document.querySelector('label[for="outside"]'))`);
			for (const id of ["inside", "outside"]) await aim(id);
			await page.evaluate("upper.showModal()");
			await aim("stacked");
			expect(aims).toEqual({
				off: "pointer-events:none",
				asleep: "pointer-events:none",
				styled: "pointer-events:none",
				boxed: "covered",
				nested: "covered",
				closed: "pointer-events:none",
				veiled: "point",
				faint: "point",
				"dim-label": "covered",
				"lid-label": "point",
				"lid-label:right": "covered",
				snug: "label",
				typed: "covered",
				drawn: "covered",
				gone: "zero-size",
				bar: "point",
				live: "label",
				scrolled: 0,
				inside: "label",
				outside: "pointer-events:none",
				stacked: "label",
			});
		});
	}, 30_000);

	test("aims past a label whose point lands on a closed shadow root, where it cannot be checked", async () => {
		await withPage(async page => {
			// At the centre of each first label, a plain <span> hosts a closed shadow root with a link: in #twice's label
			// itself, in #slotted's through a slot of the open root the label sits in. Each has a plain second label.
			// #icon's only label holds a closed root away from its centre, which the click never reaches. #later's only
			// label has one over its centre for a few frames, then the label takes the click. #sealed is clipped away
			// inside its wrapping label in a closed root, which takes the click at the host as on `main`.
			await page.setContent(`<input type="checkbox" id="later" style="pointer-events:none"><label for="later" style="position: relative">Later<span class="shut" id="fleeting" style="position: absolute; inset: 0"></span></label>
<input type="checkbox" id="twice" style="pointer-events:none"><label for="twice"><span class="shut"></span></label><label for="twice">Twice</label>
<x-slot><span class="shut"></span></x-slot><div id="sealed"></div>
<input type="checkbox" id="icon" style="pointer-events:none"><label for="icon">Icon<span class="shut" style="display:none"></span></label>`);
			const [slotted, sealed] = await Promise.all(
				["slottedBox", "sealedBox"].map(async name =>
					(
						await page.evaluateHandle(`(() => {
	if (!window.slottedBox) {
		window.linkClicks = 0;
		for (const span of document.querySelectorAll(".shut")) {
			span.attachShadow({ mode: "closed" }).innerHTML = '<a href="#terms" onclick="event.preventDefault(); window.linkClicks++">the terms and conditions</a>';
		}
		const root = document.querySelector("x-slot").attachShadow({ mode: "open" });
		root.innerHTML = '<input type="checkbox" id="box" style="pointer-events:none"><label for="box"><slot></slot></label><label for="box">Slotted</label>';
		window.slottedBox = root.getElementById("box");
		const sealed = document.getElementById("sealed").attachShadow({ mode: "closed" });
		sealed.innerHTML = '<label style="display: inline-block; padding: 12px">Wrapped <input type="checkbox" style="clip-path: inset(50%)"></label>';
		window.sealedBox = sealed.querySelector("input");
	}
	return window.${name};
})()`)
					).asElement(),
				),
			);
			const [twice, icon, later] = await Promise.all(
				["#twice", "#icon", "#later"].map(selector => page.$(selector)),
			);
			if (!slotted || !sealed || !twice || !icon || !later) throw new Error("fixture missing");
			await page.evaluate(`let frames = 0;
const tick = () => (++frames === 30 ? document.getElementById("fleeting").remove() : requestAnimationFrame(tick));
requestAnimationFrame(tick);`);
			await clickElement(later, "later");
			await clickElement(twice, "twice");
			await clickElement(slotted as ElementHandle, "slotted");
			await clickElement(icon, "icon");
			await clickElement(sealed as ElementHandle, "sealed");
			expect(
				await page.evaluate(
					"[later.checked, twice.checked, slottedBox.checked, icon.checked, sealedBox.checked, linkClicks]",
				),
			).toEqual([true, true, true, true, true, 0]);
			await Promise.all([slotted, sealed, twice, icon, later].map(handle => handle?.dispose()));
		});
	}, 30_000);

	test("confirms a click a label or its own checkbox takes in the other's place", async () => {
		await withPage(async page => {
			// #managed's label cancels its click and sets the box itself, so no click reaches the input. #picked, already
			// checked, lies over its label and takes its click without changing state; #kept, already checked and
			// hidden, has a label that cancels its click. #ctl and the label #odd carry a `control` that is no element;
			// #wrong's throws. `hits` counts trusted clicks by target, so delivery is proven apart from any page change.
			await page.setContent(`<input type="checkbox" id="managed" style="pointer-events:none">
<label id="managed-label" for="managed" onclick="event.preventDefault(); managed.checked = !managed.checked">Managed</label>
<div style="position:relative"><input type="radio" checked id="picked" style="position:absolute;left:0;top:0;width:160px;height:34px;margin:0;opacity:0;z-index:1"><label for="picked" style="display:inline-block;padding:8px 40px">Picked</label></div>
<input type="radio" checked id="kept" style="pointer-events:none"><label id="kept-label" for="kept" onclick="event.preventDefault()">Kept</label>
<button id="ctl">Ctl</button>
<label id="odd">Odd</label>
<label id="wrong">Wrong</label>`);
			await page.evaluate(`window.hits = {};
document.addEventListener("click", event => { if (event.isTrusted && event.target.id) hits[event.target.id] = (hits[event.target.id] ?? 0) + 1; }, true);
ctl.control = "not an element";
Object.defineProperty(odd, "control", { get: () => "a controller" });
Object.defineProperty(wrong, "control", { get() { throw new Error("unresolved"); } });
const foreign = document.body.appendChild(document.createElementNS("urn:demo", "label"));
foreign.id = "foreign";
foreign.textContent = "Foreign";`);
			// In a closed shadow root, where the window's event path names only the host: a label its own checkbox lies
			// over, which takes the click.
			const label = (
				await page.evaluateHandle(`(() => {
	const root = document.body.appendChild(document.createElement("div")).attachShadow({ mode: "closed" });
	root.innerHTML = '<div style="position:relative"><input type="checkbox" style="position:absolute;left:0;top:0;width:160px;height:34px;margin:0;opacity:0;z-index:1" id="box"><label for="box" style="display:inline-block;padding:8px 40px">Over</label></div>';
	window.overBox = root.querySelector("input");
	return root.querySelector("label");
})()`)
			).asElement();
			const [managed, picked, kept, ctl, odd, wrong, foreign] = await Promise.all(
				["#managed", 'label[for="picked"]', "#kept", "#ctl", "#odd", "#wrong", "#foreign"].map(selector =>
					page.$(selector),
				),
			);
			const handles = [label, managed, picked, kept, ctl, odd, wrong, foreign];
			if (!label || !managed || !picked || !kept || !ctl || !odd || !wrong || !foreign) {
				throw new Error("fixture missing");
			}
			await clickElement(label as ElementHandle, "label");
			await clickElement(managed, "managed");
			await clickElement(picked, "picked");
			await clickElement(kept, "kept");
			await clickElement(ctl, "ctl");
			await clickElement(odd, "odd");
			await clickElement(wrong, "wrong");
			await clickElement(foreign, "foreign");
			expect(await page.evaluate("[overBox.checked, managed.checked, picked.checked, kept.checked, hits]")).toEqual([
				true,
				true,
				true,
				true,
				{ "managed-label": 1, picked: 1, "kept-label": 1, ctl: 1, odd: 1, wrong: 1, foreign: 1 },
			]);
			await Promise.all(handles.map(handle => handle?.dispose()));
		});
	}, 30_000);

	test("never confirms a click its label or a clicked label's control did not take", async () => {
		await withPage(async page => {
			// Hovering the pointer brings up, without touching the DOM, a link over the centre of #veiled's label (#bold's
			// navigates), a closed shadow root's host with a link inside over #shy's, and a button that is the label
			// `#tip`'s own control over that label. On the pointer's arrival, #plain's label text becomes a link and #swap's
			// label points at #decoy. The click goes to each, and none counts. #held's label consumes the press and
			// reloads the page on release, which still counts.
			await page.setContent(`<style>.hover { position: relative; display: inline-block } .hover > .pop { display: none; position: absolute; inset: 0 } .hover:hover > .pop { display: block }</style>
<input type="checkbox" id="veiled" style="pointer-events:none"><label for="veiled" class="hover">Veiled label<a class="pop" href="#terms" onclick="event.preventDefault()">terms</a></label>
<input type="checkbox" id="shy" style="pointer-events:none"><label for="shy" class="hover">Shy label<span class="pop" id="shut"></span></label>
<input type="checkbox" id="bold" style="pointer-events:none"><label for="bold" class="hover">Bold label<a class="pop" href="#wrong">wrong</a></label>
<input type="checkbox" id="plain" style="pointer-events:none"><label for="plain"><a onpointerenter="this.setAttribute('href', '#plain')">Plain label</a></label>
<input type="checkbox" id="swap" style="pointer-events:none"><input type="checkbox" id="decoy"><label for="swap" onpointerenter="this.htmlFor = 'decoy'">Swap label</label>
<span class="hover"><label id="tip" for="pop">Tip label</label><button id="pop" class="pop">Pop</button></span>
<input type="checkbox" id="held" style="pointer-events:none"><label for="held" onpointerdown="event.preventDefault()" onpointerup="location.reload()">Held label</label>`);
			await page.evaluate(
				`shut.attachShadow({ mode: "closed" }).innerHTML = '<a href="#terms" onclick="event.preventDefault()">the terms</a>'`,
			);
			const handles = await Promise.all(
				["#veiled", "#shy", "#bold", "#plain", "#swap", "#tip", "#held"].map(selector => page.$(selector)),
			);
			const [veiled, shy, bold, plain, swap, tip, held] = handles;
			if (!veiled || !shy || !bold || !plain || !swap || !tip || !held) throw new Error("fixture missing");
			const outcome = async (handle: ElementHandle, name: string) =>
				await clickElement(handle, name).then(
					() => "clicked",
					(error: Error) => (error.message.includes("could not confirm") ? "unconfirmed" : error.message),
				);
			const outcomes = {
				veiled: await outcome(veiled, "veiled"),
				shy: await outcome(shy, "shy"),
				bold: await outcome(bold, "bold"),
				plain: await outcome(plain, "plain"),
				swap: await outcome(swap, "swap"),
				tip: await outcome(tip, "tip"),
				state: await page.evaluate(
					"[veiled.checked, shy.checked, bold.checked, plain.checked, swap.checked, decoy.checked, location.hash]",
				),
				held: await outcome(held, "held"),
			};
			expect(outcomes).toEqual({
				veiled: "unconfirmed",
				shy: "unconfirmed",
				bold: "unconfirmed",
				plain: "unconfirmed",
				swap: "unconfirmed",
				tip: "unconfirmed",
				state: [false, false, false, false, false, true, "#plain"],
				held: "clicked",
			});
			await Promise.all(handles.map(handle => handle?.dispose().catch(() => undefined)));
		});
	}, 30_000);

	test("scrolls below-the-fold text matches into view and clicks shadow-DOM buttons", async () => {
		const textHtml = `<!doctype html>
<style>
#covered-wrap { position: relative; width: max-content }
#text-overlay { position: absolute; inset: 0; background: white }
</style>
<div id="covered-wrap"><button>Covered match</button><div id="text-overlay"></div></div>
<button id="sliver" style="position: absolute; left: 0; top: calc(100vh - .5px)" onclick="window.clicks.sliver++">Sliver match</button>
<div style="height: 4000px">Tall content</div>
<button id="snippets" onclick="window.clicks.snippets++">View Snippets</button>
<div style="height: 2000px"></div>
<s-button id="save"></s-button>
<script>
window.clicks = { sliver: 0, snippets: 0, save: 0 };
customElements.define("s-button", class extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = '<button id="inner-save">Save</button>';
    root.querySelector("button").addEventListener("click", () => window.clicks.save++);
  }
});
</script>`;
		const code = `const blocked = await tab.click("text/Covered match").then(() => undefined, error => error.message);
await tab.click("text/Sliver match");
await tab.evaluate(() => window.scrollTo(0, 0));
await tab.click("text/View Snippets");
const afterSnippets = await tab.evaluate(() => ({ ...window.clicks }));
await tab.evaluate(() => window.scrollTo(0, 0));
await tab.click("text/Save");
await tab.evaluate(() => window.scrollTo(0, 0));
await tab.click("pierce/#inner-save");
return { blocked, afterSnippets, final: await tab.evaluate(() => window.clicks) };`;
		expect(await runInTab(textHtml, code, 30)).toEqual({
			blocked: expect.stringContaining("covered by <div#text-overlay>"),
			afterSnippets: { sliver: 1, snippets: 1, save: 0 },
			final: { sliver: 1, snippets: 1, save: 2 },
		});
	}, 40_000);

	test("clicks the first text match a scroll container shows a strip of, not one clipped or left an edge by an overlay", async () => {
		// `clipped` hides its first match entirely in a scroll panel, which must not scroll to it. Each other first
		// button shows only its edge: 1px of 120px at a scroll panel's edge, 2px beside a fixed overlay, or 2px beside
		// its wrapper's ::after, which hit testing reports as the wrapper, an ancestor.
		const fixtures = {
			clipped: `<div id="panel" style="width: 100px; overflow: auto; white-space: nowrap"><span style="display: inline-block; width: 400px"></span><button onclick="window.picks.push('clipped')">Pick</button></div>
<button onclick="window.picks.push('visible:' + document.querySelector('#panel').scrollLeft)">Pick</button>`,
			strip: `<div style="width: 100px; overflow: auto; white-space: nowrap"><span style="display: inline-block; width: 99px"></span><button style="width: 120px" onclick="window.picks.push('strip')">Pick</button></div>
<button onclick="window.picks.push('later')">Pick</button>`,
			covered: `<button style="position: absolute; left: 10px; top: 10px; width: 120px" onclick="window.picks.push('covered')">Pick</button>
<div style="position: fixed; left: 0; top: 0; width: 128px; height: 200px; background: white"><button style="margin-top: 100px" onclick="window.picks.push('overlay')">Pick</button></div>`,
			pseudo: `<style>#wrap { position: relative; display: inline-block } #wrap::after { content: ""; position: absolute; inset: 0 2px 0 0; background: white }</style>
<div id="wrap"><button style="width: 120px" onclick="window.picks.push('pseudo')">Pick</button></div>
<button onclick="window.picks.push('later')">Pick</button>`,
		};
		const code = `const picks = {};
for (const [name, html] of Object.entries(${JSON.stringify(fixtures)})) {
	await tab.evaluate(html => {
		document.body.innerHTML = html;
		window.picks = [];
	}, html);
	picks[name] = await tab.click("text/Pick").then(() => tab.evaluate(() => window.picks), error => String(error));
}
return picks;`;
		expect(await runInTab({ url: "about:blank" }, code)).toEqual({
			clipped: ["visible:0"],
			strip: ["strip"],
			covered: ["overlay"],
			pseudo: ["later"],
		});
	}, 30_000);

	test("fails a click the browser does not deliver and completes the rest", async () => {
		await withPage(async page => {
			const outcomes = async (ids: string[]): Promise<Record<string, string>> => {
				const result: Record<string, string> = {};
				for (const id of ids) {
					const handle = await page.$(`#${id}`);
					if (!handle) throw new Error(`Expected #${id}`);
					result[id] = await clickElement(handle, `click #${id}`).then(
						() => "clicked",
						error =>
							String(error).includes("could not confirm the click reached")
								? "refused"
								: String(error).includes("covered by")
									? "covered"
									: String(error),
					);
					await handle.dispose();
				}
				return result;
			};
			// Shadow roots hold a disabled button around the host's content, or around an alternate slot only.
			await page.setContent(`<button id="enabled">Enabled</button>
<button id="disabled" disabled>Disabled</button>
<div inert><button id="inert">Inert</button></div>
<div style="interactivity: inert"><button id="styled-inert">Styled inert</button></div>
<span id="shadowed">Shadowed</span>
<span id="actions">Go<span slot="alt" hidden>Alt</span></span>
<button id="menu-item">Menu item</button>
<div id="rerender-host"><button id="rerender">Rerender</button></div>
<script>
document.getElementById("shadowed").attachShadow({ mode: "open" }).innerHTML = "<button disabled><slot></slot></button>";
document.getElementById("actions").attachShadow({ mode: "open" }).innerHTML =
	'<button disabled><slot name="alt"></slot></button><button><slot></slot></button>';
// A menu item acts on pointerdown, consumes it (so no mouse events follow) and closes.
document.getElementById("menu-item").addEventListener("pointerdown", event => {
	event.preventDefault();
	event.currentTarget.remove();
});
// A framework re-renders the button on pointerdown, so the original node never sees the click.
document.getElementById("rerender").addEventListener("pointerdown", () => {
	document.getElementById("rerender-host").innerHTML = "<button>Rerendered</button>";
});
</script>`);
			const expected = {
				enabled: "clicked",
				disabled: "refused",
				inert: "refused",
				"styled-inert": "refused",
				shadowed: "refused",
				actions: "clicked",
				"menu-item": "clicked",
				rerender: "clicked",
			};
			expect(await outcomes(Object.keys(expected))).toEqual(expected);
			// A modal dialog escapes the inert shell it sits in; the shell lies under its backdrop.
			await page.setContent(`<div inert><button id="shell">Shell</button><dialog id="dlg"><button id="ok">OK</button></dialog></div>
<script>document.getElementById("dlg").showModal();</script>`);
			expect(await outcomes(["ok", "shell"])).toEqual({ ok: "clicked", shell: "covered" });
			// A button in a closed shadow root receives the click though the window only sees its host.
			const closed = await page.evaluateHandle(`(() => {
	const host = document.body.appendChild(document.createElement("div"));
	const root = host.attachShadow({ mode: "closed" });
	root.innerHTML = "<button>Closed</button>";
	return root.querySelector("button");
})()`);
			const closedButton = closed.asElement();
			if (!closedButton) throw new Error("Expected the closed-root button");
			await page.evaluate("document.querySelector('dialog').close()");
			expect(await clickElement(closedButton, "click closed").then(() => "clicked")).toBe("clicked");
			await closed.dispose();
		});
	}, 30_000);

	test("keeps a click on an inert target undelivered while the relay's overlay host comes, changes and goes", async () => {
		await withPage(async page => {
			// On the press, the overlay host mounted before the click is replaced by a new one, which is then restyled;
			// `pageToo` also changes the page itself, which still confirms the click.
			const outcome = async (pageToo: boolean): Promise<string> => {
				await page.setContent(`<div inert><button id="inert">Inert</button></div><p id="clock">0</p>
<omp-overlay></omp-overlay>
<script>
addEventListener("pointerdown", () => {
	document.querySelector("omp-overlay").remove();
	const host = document.createElement("OMP-OVERLAY");
	document.body.append(host);
	host.attachShadow({ mode: "closed" }).innerHTML = "<div>pointer</div>";
	host.setAttribute("data-state", "pressed");
	host.style.opacity = "0";
	${pageToo ? 'document.getElementById("clock").textContent = "1";' : ""}
}, true);
</script>`);
				const handle = await page.$("#inert");
				if (!handle) throw new Error("Expected #inert");
				const result = await clickElement(handle, "click #inert").then(
					() => "clicked",
					error => (String(error).includes("could not confirm the click reached") ? "refused" : String(error)),
				);
				await handle.dispose();
				// The host changed while the click was watched.
				expect(await page.evaluate(`document.querySelector("omp-overlay").dataset.state`)).toBe("pressed");
				return result;
			};
			expect(await outcome(false)).toBe("refused");
			expect(await outcome(true)).toBe("clicked");
		});
	}, 30_000);

	test("fails a click whose frame the page removes while the first press is down, and keeps one it removes on a click", async () => {
		await withPage(async page => {
			// Each frame counts its button's clicks on the top document, and removes itself on the `removeOn` event.
			const frameClick = async (removeOn: string, clickCount = 1): Promise<{ outcome: string; clicks: string }> => {
				const script = `const button = document.querySelector("button");
button.addEventListener("click", () => { top.document.body.dataset.clicks = String(Number(top.document.body.dataset.clicks || 0) + 1); });
button.addEventListener("${removeOn}", () => frameElement.remove());`;
				const srcdoc = `<button>Bump</button><script>${script}</script>`
					.replaceAll("&", "&amp;")
					.replaceAll('"', "&quot;");
				await page.setContent(
					`<button style="position:absolute;inset:0;width:100%;height:100%" onclick="document.body.dataset.stray='1'">Behind</button><iframe style="position:relative" name="inner" srcdoc="${srcdoc}"></iframe>`,
				);
				const frame = await page.waitForFrame(candidate => candidate.name() === "inner");
				const handle = await frame.waitForSelector("button");
				if (!handle) throw new Error("Expected the frame's button");
				const outcome = await clickElement(handle, "click bump", undefined, { count: clickCount }).then(
					() => "clicked",
					error => (String(error).includes("could not confirm the click") ? "unconfirmed" : String(error)),
				);
				await handle.dispose().catch(() => undefined);
				if (removeOn !== "click") expect(await page.evaluate("document.body.dataset.stray || '0'")).toBe("0");
				return { outcome, clicks: String(await page.evaluate("document.body.dataset.clicks || '0'")) };
			};
			expect(await frameClick("pointerdown")).toEqual({ outcome: "unconfirmed", clicks: "0" });
			expect(await frameClick("mousedown")).toEqual({ outcome: "unconfirmed", clicks: "0" });
			expect(await frameClick("pointerdown", 2)).toEqual({ outcome: "unconfirmed", clicks: "0" });
			// The page acts on the click and removes the frame after it, as a consent or sign-in frame closing does.
			expect(await frameClick("click")).toEqual({ outcome: "clicked", clicks: "1" });
			expect(await frameClick("click", 2)).toEqual({ outcome: "clicked", clicks: "1" });
		});
	}, 30_000);

	test("keeps a child-frame click delivered when the first press navigates its frame", async () => {
		await withPage(async page => {
			await page.setContent(
				`<iframe name="inner" srcdoc="<button onpointerdown='location.replace(&quot;about:blank&quot;)'>Go</button>"></iframe>`,
			);
			const frame = await page.waitForFrame(candidate => candidate.name() === "inner");
			const handle = await frame.waitForSelector("button");
			if (!handle) throw new Error("Expected the frame's button");
			const navigated = frame.waitForNavigation();
			expect(await clickElement(handle, "click go").then(() => "clicked")).toBe("clicked");
			await navigated;
			expect(frame.detached).toBe(false);
			expect(frame.url()).toBe("about:blank");
			await handle.dispose().catch(() => undefined);
		});
	});

	test("scrolls off-screen text matches only until the first reachable one", async () => {
		await withPage(async page => {
			await page.setContent(`<div style="height: 3000px"></div><button id="near">Far</button>
<div style="height: 3000px"></div><button id="farther">Far</button>`);
			expect(await resolvedWinner(page, "text/Far")).toBe("near");
			// The page stays where the last probe scrolled it, so the farther match must not have been probed.
			const probe = await page.evaluate(() => {
				const page = globalThis as unknown as {
					scrollY: number;
					innerHeight: number;
					document: { querySelector(selector: string): { offsetTop: number } };
				};
				return {
					scrollY: page.scrollY,
					nearBottomScroll: page.document.querySelector("#near").offsetTop + page.innerHeight,
				};
			});
			expect(probe.scrollY).toBeLessThan(probe.nearBottomScroll);
		});
	}, 30_000);

	test("clips query matches only by overflow boxes holding their containing block, through slots", async () => {
		const later = `<button id="later" style="position: absolute; top: 200px; left: 10px">Pick</button>`;
		const shadow = (id: string, html: string) =>
			`document.getElementById(${JSON.stringify(id)}).attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(html)};`;
		const zeroClip = `<div style="overflow: hidden; height: 0"><slot></slot></div>`;
		// Puppeteer's text handler yields a shadow host rather than its slotted children, so slotted
		// fixtures pass CSS-selected handles straight to the resolver.
		const fixtures: Record<string, { html: string; winner: string; selector?: string }> = {
			"off-screen and still clipped once scrolled to": {
				html: `<div style="height: 3000px"></div><div style="overflow: hidden; height: 0"><button id="clipped">Pick</button></div><div style="height: 3000px"></div><button id="enabled">Pick</button>`,
				winner: "enabled",
			},
			// The static overflow box is not the absolute button's containing block, so it does not clip it.
			"absolute escaping a static clip": {
				html: `<div style="overflow: hidden; height: 0"><button id="escaped" style="position: absolute; top: 10px; left: 10px">Pick</button></div>${later}`,
				winner: "escaped",
			},
			"fixed escaping a positioned clip": {
				html: `<div style="position: relative; overflow: hidden; height: 0"><button id="escaped" style="position: fixed; top: 10px; left: 10px">Pick</button></div>${later}`,
				winner: "escaped",
			},
			"absolute inside its positioned clip": {
				html: `<div style="position: relative; overflow: hidden; height: 0"><button id="clipped" style="position: absolute; top: 10px; left: 10px">Pick</button></div>${later}`,
				winner: "later",
			},
			"clipped by paint containment": {
				html: `<div style="contain: paint; height: 0"><button id="clipped">Pick</button></div>${later}`,
				winner: "later",
			},
			"clipped by content-visibility": {
				html: `<div style="content-visibility: auto; height: 0"><button id="clipped">Pick</button></div>${later}`,
				winner: "later",
			},
			"clipped by an inline svg viewport": {
				html: `<svg width="50" height="50"><text id="clipped" x="10" y="190">Pick</text></svg>${later}`,
				winner: "later",
			},
			"inside a scaled inline svg viewport": {
				html: `<svg width="50" height="50" style="transform: scale(4); transform-origin: 0 0"><text id="scaled" x="35" y="20">Pick</text></svg>${later}`,
				winner: "scaled",
			},
			"modal dialog escaping a transformed clip": {
				html: `<div style="transform: translateZ(0); overflow: hidden; height: 0"><dialog id="dlg" style="margin: 0"><button id="modal">Pick</button></dialog></div>${later}<script>document.getElementById("dlg").showModal();</script>`,
				winner: "modal",
			},
			"fixed match inside a modal dialog in a transformed clip": {
				html: `<div style="transform: translateZ(0); overflow: hidden; height: 0"><dialog id="dlg"><button id="modal" style="position: fixed; top: 10px; left: 10px">Pick</button></dialog></div>${later}<script>document.getElementById("dlg").showModal();</script>`,
				winner: "modal",
			},
			"slotted into a clipped shadow wrapper": {
				html: `<div id="host"><button id="slotted">Pick</button></div>${later}<script>${shadow("host", zeroClip)}</script>`,
				selector: "#slotted, #later",
				winner: "later",
			},
			"re-projected into a clipped inner shadow wrapper": {
				html: `<div id="outer"><button id="slotted">Pick</button></div>${later}<script>${shadow("outer", `<div id="inner"><slot></slot></div>`)}
document.getElementById("outer").shadowRoot.getElementById("inner").attachShadow({ mode: "open" }).innerHTML = ${JSON.stringify(zeroClip)};</script>`,
				selector: "#slotted, #later",
				winner: "later",
			},
		};
		await withPage(async page => {
			const winners: Record<string, string | undefined> = {};
			for (const name in fixtures) {
				const fixture = fixtures[name]!;
				await page.setContent(`<!doctype html><body style="margin: 0">${fixture.html}</body>`);
				winners[name] = await resolvedWinner(page, fixture.selector ?? "text/Pick");
			}
			expect(winners).toEqual(Object.fromEntries(Object.entries(fixtures).map(([name, f]) => [name, f.winner])));
		});
	}, 30_000);
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser element handle clicks", () => {
	test("presses the requested button and click count through an element handle, tab.click and frame.click", async () => {
		const record = `window.presses = []; for (const type of ["mousedown", "dblclick", "contextmenu"]) document.querySelector("#menu").addEventListener(type, event => { presses.push(type + ":" + event.button); event.preventDefault(); });`;
		const menuHtml = `<!doctype html><button id="menu">Menu</button><script>${record}</script><iframe name="inner" srcdoc="<button id='menu'>Menu</button>"></iframe>`;
		const code = `const { elements } = await tab.observe();
const menu = await tab.id(elements.find(element => element.name === "Menu").id);
await menu.click({ button: "right" });
await menu.click({ count: 2 });
const handle = await tab.evaluate(() => window.presses.splice(0));
await tab.click("#menu", { button: "right" });
await tab.click("text/Menu", { count: 2 });
const inner = await tab.frame("inner");
await inner.evaluate(${JSON.stringify(record)});
await inner.click("#menu", { button: "right" });
return [handle, await tab.evaluate(() => window.presses), await inner.evaluate(() => window.presses)];`;
		const sequence = ["mousedown:2", "contextmenu:2", "mousedown:0", "mousedown:0", "dblclick:0"];
		expect(await runInTab(menuHtml, code)).toEqual([sequence, sequence, ["mousedown:2", "contextmenu:2"]]);
	}, 30_000);

	// A trapped button takes no clicks, and the page rebuilds the list once a click scrolls the button to the middle
	// of the view, as a page that rebuilds a list after a request does: the handle the click resolved is detached
	// before it could take the click. `rebuild` is what the rebuild leaves: a clickable button, or nothing; `trapped`
	// arms the trap at load. Clicks are counted in the DOM, which frame helpers read from their own world.
	const replacingList = (rebuild: string, trapped = false) =>
		`<!doctype html><style>body { margin: 0; height: 3000px; } #list { position: absolute; top: 500px; }</style><div id="list"></div>
<script>window.render = trap => { scrollTo(0, 0); const list = document.querySelector("#list"); list.innerHTML = trap ? '<button id="vol" style="pointer-events: none">pgdata-2</button>' : '<button id="vol">pgdata-2</button>'; list.firstChild.addEventListener("click", () => { document.body.dataset.clicks = (document.body.dataset.clicks ?? "") + "vol "; }); };
addEventListener("scroll", () => { const vol = document.querySelector("#vol"); if (scrollY > 0 && vol?.style.pointerEvents === "none") ${rebuild}; }); render(${trapped});</script>`;

	test("looks a selector up again when the page replaces its element before the click, and fails a replaced handle at once", async () => {
		const frameHtml = replacingList("render(false)", true);
		const frameScript = `const inner = document.createElement("iframe"); inner.name = "inner"; inner.style = "position: absolute; top: 0; left: 300px; width: 900px; height: 700px; border: 0"; inner.srcdoc = ${JSON.stringify(frameHtml).replaceAll("</", "<\\/")}; document.body.append(inner);`;
		const code = `await tab.evaluate(() => window.render(true));
await tab.click("#vol");
await tab.evaluate(() => window.render(true));
await tab.click("text/pgdata-2");
const inner = await tab.frame("inner");
await inner.click("#vol");
const { elements } = await tab.observe();
const vol = await tab.id(elements.find(element => element.name === "pgdata-2").id);
await tab.evaluate(() => window.render(false));
const error = await vol.click().then(() => "", caught => String(caught?.message ?? caught));
const clicks = () => document.body.dataset.clicks;
return { clicks: await tab.evaluate(clicks), frameClicks: await inner.evaluate(clicks), error };`;
		const { error, ...clicks } = await runInTab<{ error: string }>(
			`${replacingList("render(false)")}<script>${frameScript}</script>`,
			code,
		);
		expect(clicks).toEqual({ clicks: "vol vol ", frameClicks: "vol " });
		expect(error).toContain("is detached from the document");
		expect(error).not.toContain("timed out");
	}, 30_000);

	test("looks replaced checkboxes up before returning their state and replaced radios up before unchecking", async () => {
		await withPage(async page => {
			await page.setContent(
				'<input id="check" type="checkbox"><input id="uncheck" type="checkbox" checked><input id="radio" type="radio" checked>',
			);
			const signal = new AbortController().signal;
			for (const [id, desired] of [
				["check", true],
				["uncheck", false],
				["radio", false],
			] as const) {
				let first = true;
				await withLiveElement(
					async () => {
						const handle = await page.locator(`#${id}`).waitHandle();
						if (first) {
							first = false;
							await handle.evaluate((input, desired) => {
								if (input.type === "radio") {
									// Detach after the state read, before the separate radio mutation.
									Object.defineProperty(input, "checked", {
										get() {
											queueMicrotask(() => input.replaceWith(input.cloneNode()));
											return true;
										},
									});
								} else {
									const next = input.cloneNode() as typeof input;
									input.checked = desired;
									next.checked = !desired;
									input.replaceWith(next);
								}
							}, desired);
						}
						return handle;
					},
					async handle => {
						try {
							await setElementChecked(handle, desired, `tab.${desired ? "check" : "uncheck"}`, signal);
						} finally {
							await handle.dispose();
						}
					},
					signal,
				);
			}
			expect(await page.$$eval("input", inputs => inputs.map(input => input.checked))).toEqual([true, false, false]);
		});
	});

	test.each([
		[
			"a click whose element the page removed after replacing it reports the selector matching nothing",
			replacingList('document.querySelector("#list").innerHTML = ""'),
			`await tab.evaluate(() => window.render(true)); await tab.click("#vol");`,
			2,
			["timed out", "selector currently matches no elements"],
			"detached",
		],
		[
			"an action on a selector the page cannot parse fails at once, naming a prefix inside a CSS list",
			"<input name=projectName>",
			`await tab.fill('input[name="projectName"], label/Project name', "omp");`,
			20,
			["is not a valid selector", "a label/ prefix applies to the whole selector and cannot join a CSS list"],
			"timed out",
		],
	])(
		"%s",
		async (_label, html, action, timeout, contains, absent) => {
			const error = await runInTab<string>(
				html,
				`try { ${action} return "done"; } catch (caught) { return String(caught?.message ?? caught); }`,
				timeout,
			);
			for (const part of contains) expect(error).toContain(part);
			expect(error).not.toContain(absent);
		},
		30_000,
	);
});

describe("looking a replaced element up again", () => {
	test("looks the element up again after each replacement, and reports a wait that runs out clicking as replaced", async () => {
		// Stands in for the handles `resolve` returns; `act` decides what happens to each.
		const handle = {} as ElementHandle;
		const controller = new AbortController();
		let lookups = 0;
		const error = await rejectionOf(
			withLiveElement(
				async () => {
					lookups++;
					return handle;
				},
				async () => {
					if (lookups < 3) throw new ElementDetachedError("tab.click(#vol)");
					controller.abort(new Error("deadline"));
					throw new Error("aborted");
				},
				controller.signal,
			),
		);
		expect(lookups).toBe(3);
		expect(error).toBeInstanceOf(ClickRefusedError);
		expect(error instanceof ClickRefusedError ? error.refusal : "").toContain("kept replacing");
	});
});
