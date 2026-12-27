import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { type AnswerFor, type NoulAnswer, type Questions, tokenUsage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgmentBridge from "@oh-my-pi/pi-coding-agent/eval/judgment-bridge";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { actInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/act";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { decodePng } from "@oh-my-pi/pi-coding-agent/tools/browser/screenshot";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

const session = {
	cwd: process.cwd(),
	hasUI: false,
	settings: Settings.isolated(),
	getSessionFile: () => null,
} as unknown as ToolSession;

/** A bank's navigation: submenus of `javascript:void(0)` links that show only while their item is hovered. */
const HOVER_MENU = `<style>nav li ul { display: none } nav li:hover > ul { display: block }</style>
<nav><ul>
  <li><a href="javascript:void(0)" onclick="document.title = 'parent'">Hesap ve Ürün</a>
    <ul>
      <li><a href="javascript:void(0)" onclick="document.title = 'hesap'">Hesap</a></li>
      <li><a href="javascript:void(0)" onclick="document.title = 'hesap kart'">Kredi Kartı</a></li>
    </ul>
  </li>
  <li><a href="javascript:void(0)">Kart</a>
    <ul><li><a href="javascript:void(0)" onclick="document.title = 'kart'">Kredi Kartı</a></li></ul>
  </li>
</ul></nav>`;

/** Four "Kredi Kartı" links: under a menu link, a menu button, a heading, and a labelled navigation. */
const FOUR_CARDS = `<nav><ul>
  <li><a href="javascript:void(0)">Kart</a><ul><li><a href="javascript:void(0)">Kredi Kartı</a></li></ul></li>
  <li><button>Ödeme</button><ul><li><a href="javascript:void(0)">Kredi Kartı</a></li></ul></li>
</ul></nav>
<section><h3>Kampanyalar</h3><ul><li><a href="/kampanya">Kredi Kartı</a></li></ul></section>
<nav aria-label="Footer"><a href="/footer">Kredi Kartı</a></nav>`;

async function withTab<T>(page: string | URL, use: (name: string) => Promise<T>): Promise<T> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
	const name = `menus-${process.pid}`;
	try {
		const url = page instanceof URL ? page.href : `data:text/html;charset=utf-8,${encodeURIComponent(page)}`;
		await acquireTab(name, browser, { url, timeoutMs: 30_000 });
		return await use(name);
	} finally {
		await releaseTab(name, { kill: true });
		if (browser.browser.connected) await releaseBrowser(browser, { kill: true });
	}
}

/** What the judge is shown of `/next`, a black page: its path, title and top left pixel. */
const NEXT_PAGE = { path: "/next", title: "Next", corner: [0, 0, 0] };

/** Whether every one of `questions` is the yes/no kind that `answers` holds. */
function answersYesNo<Q extends Questions>(
	questions: Q,
	answers: Record<string, NoulAnswer>,
): answers is Record<string, NoulAnswer> & { [K in keyof Q]: AnswerFor<Q[K]> } {
	return Object.entries(questions).every(([key, question]) => question.type === "noul" && key in answers);
}

/**
 * Click Save on a page that runs `onSaved` once the save answers, then call `tab.expect` at once: what the judge was
 * shown, what the cell was told, and what the call threw.
 */
async function expectAfterSave(onSaved: string) {
	const judged: unknown[] = [];
	const settings = Settings.isolated({ "act.enabled": "on" });
	const registry = new ModelRegistry(createInMemoryAuthStorage(), "/nonexistent/browser-menus-models.yml");
	const judge = new ChainJudge({ settings, registry, purpose: "test" });
	spyOn(judge, "judge").mockImplementation(async ({ state, questions, images }) => {
		const { page } = state as { page: { url: string; title: string } };
		const { pixels } = await decodePng(Buffer.from(images![0]!.data!, "base64"));
		judged.push({ path: new URL(page.url).pathname, title: page.title, corner: [...pixels.subarray(0, 3)] });
		const answers = Object.fromEntries(Object.keys(questions).map(key => [key, { type: "noul" as const, noul: 1 }]));
		if (!answersYesNo(questions, answers)) throw new Error("Expected yes/no questions");
		return { api: "test", provider: "test", model: "test", usage: tokenUsage(0, 0), answers };
	});
	spyOn(judgmentBridge, "sessionJudge").mockReturnValue(judge);
	const released = Promise.withResolvers<void>();
	const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const { pathname } = new URL(request.url);
			if (pathname === "/save") return new Response("Saved");
			if (pathname === "/release") released.resolve();
			if (pathname === "/next") {
				await released.promise;
				return html('<title>Next</title><body style="background: #000">');
			}
			return html(
				`<title>Editing</title><button>Save</button><dialog id="done">Saved to archive <button>OK</button></dialog>` +
					`<script>document.querySelector("button").onclick = () => fetch("/save").then(() => { ${onSaved} });</script>`,
			);
		},
	});
	let printed = "";
	let error: unknown;
	try {
		await withTab(new URL(server.url), async name => {
			const code = `
				await page.emulateNetworkConditions({ download: -1, upload: -1, latency: 600 });
				await tab.click("button");
			`;
			await runInTab(name, { code, timeoutMs: 10_000, session });
			const acting = { ...session, settings };
			const print = (text: string) => void (printed += text);
			await createBrowserPrelude(acting)
				.invoke(
					{ action: "expect", name, condition: "the form is saved" },
					{ session: acting, toolCallId: "expect", print },
				)
				.catch(thrown => {
					error = thrown;
				});
		});
	} finally {
		released.resolve();
		server.stop(true);
	}
	return { judged, printed, error };
}

afterEach(() => {
	mock.restore();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser menus", () => {
	it("tab.act opens a hover menu and clicks the item under the named parent, not the parent", async () => {
		const offered: string[] = [];
		spyOn(judgmentBridge, "sessionJudge").mockReturnValue({
			judge: async ({ state }: { state: { candidates: Record<string, { label: string; menu?: string }> } }) => {
				let pick = "none";
				for (const ref in state.candidates) {
					const candidate = state.candidates[ref]!;
					offered.push(candidate.label);
					if (candidate.label === "Hesap" && candidate.menu === "Hesap ve Ürün") pick = ref;
				}
				return { answers: { target: { type: "choice", probabilities: { [pick]: 0.95, none: 0.05 } } } };
			},
		} as unknown as ChainJudge);
		const result = await withTab(HOVER_MENU, async name => {
			const decision = await actInTab(session, name, "click 'Hesap' under the Hesap ve Ürün menu", {}, 20_000);
			const { returnValue } = await runInTab(name, { code: "return await tab.title();", timeoutMs: 5_000, session });
			return { decision, title: returnValue };
		});
		expect(offered).not.toContain("Hesap ve Ürün");
		expect(result.decision).toMatchObject({ label: "Hesap", menu: "Hesap ve Ürün", acted: "click" });
		expect(result.title).toBe("hesap");
	}, 45_000);

	it("tab.observe gives same-named links distinct menu paths", async () => {
		const paths = await withTab(FOUR_CARDS, async name => {
			const { returnValue } = await runInTab(name, {
				code: `return (await tab.observe()).elements.filter(e => e.name === "Kredi Kartı").map(e => e.path);`,
				timeoutMs: 20_000,
				session,
			});
			return returnValue;
		});
		expect(paths).toEqual([
			"Kart › Kredi Kartı",
			"Ödeme › Kredi Kartı",
			"Kampanyalar › Kredi Kartı",
			"Footer › Kredi Kartı",
		]);
	}, 45_000);

	describe("tab.expect right after a click", () => {
		it("judges the page the click brought and reports the dialog it opened", async () => {
			const { judged, printed } = await expectAfterSave(
				"history.pushState(null, '', '/next'); document.title = 'Next'; document.body.style.background = '#000'; done.showModal();",
			);
			expect(judged).toEqual([NEXT_PAGE]);
			expect(printed).toContain("Saved to archive");
		}, 45_000);

		it("judges one document when the click's navigation outlasts the wait", async () => {
			// The server holds /next until the page asks for /release, past the 3 s bound.
			const { judged } = await expectAfterSave("location = '/next'; setTimeout(() => fetch('/release'), 4000);");
			expect(judged).toEqual([NEXT_PAGE]);
		}, 45_000);

		it("throws for a confirm the click opens, without asking the judge", async () => {
			const { judged, error } = await expectAfterSave("confirm('Overwrite?');");
			expect(String(error)).toContain('confirm("Overwrite?") dialog');
			expect(judged).toEqual([]);
		}, 45_000);
	});
});
