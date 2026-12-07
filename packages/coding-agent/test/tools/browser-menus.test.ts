import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgmentBridge from "@oh-my-pi/pi-coding-agent/eval/judgment-bridge";
import type { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { actInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/act";
import { acquireBrowser, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";
import { acquireTab, releaseTab, runInTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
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

async function withTab<T>(html: string, use: (name: string) => Promise<T>): Promise<T> {
	const browser = await acquireBrowser({ kind: "headless", headless: true }, { cwd: process.cwd() });
	if (!("browser" in browser)) throw new Error("Expected a Puppeteer browser");
	const name = `menus-${process.pid}`;
	try {
		const url = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
		await acquireTab(name, browser, { url, timeoutMs: 30_000 });
		return await use(name);
	} finally {
		await releaseTab(name, { kill: true });
		if (browser.browser.connected) await releaseBrowser(browser, { kill: true });
	}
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
});
