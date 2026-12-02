import { beforeAll, describe, expect, it } from "bun:test";
import { applyStealthPatches, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Frame, Page } from "puppeteer-core";
import { browserFixture } from "../../helpers/Ucodingagen15";

const FRAME = `<!doctype html><title>frame</title><body>frame</body>`;

/** What a detector reads from a frame's own realm. */
const PROBE = `//!world=main
	(() => ({
		cores: navigator.hardwareConcurrency,
		languages: navigator.languages.join(","),
		getterSource: Function.prototype.toString.call(
			Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), "hardwareConcurrency").get,
		),
		toStringSource: Function.prototype.toString.call(Function.prototype.toString),
	}))()`;

const fixture = browserFixture({ hostname: "localhost", otherHtml: FRAME });

let page: Page;
beforeAll(async () => {
	if (!fixture.available) return;
	page = await fixture.browser.newPage();
	await applyStealthPatches(fixture.browser, page, {
		browserSession: null,
		override: null,
		stealthScripts: [STEALTH_SCRIPTS.hardware, STEALTH_SCRIPTS.locale, STEALTH_SCRIPTS.worker],
	});
	await page.goto(fixture.url);
}, 60_000);

/** Appends an iframe and resolves the frame once it committed its own document. */
async function frame(url: string): Promise<Frame> {
	const pending = page.waitForFrame(candidate => candidate.url() === url);
	await page.evaluate(
		`(() => {
			const element = document.createElement("iframe");
			element.width = "300";
			element.height = "150";
			element.src = ${JSON.stringify(url)};
			document.body.append(element);
		})()`,
	);
	return await pending;
}

describe.skipIf(!fixture.available)("frame realms", () => {
	it("gives a cross-origin frame the page's values and mask", async () => {
		const cross = await frame(fixture.otherUrl);
		expect(await cross.evaluate(PROBE)).toEqual({
			cores: 8,
			languages: "en-US,en",
			getterSource: "function get hardwareConcurrency() { [native code] }",
			toStringSource: "function toString() { [native code] }",
		});
	}, 30_000);

	it("keeps a same-origin frame in step with the page", async () => {
		const same = await frame(new URL("same", fixture.url).href);
		expect(await same.evaluate(PROBE)).toMatchObject({ cores: 8, languages: "en-US,en" });
	}, 30_000);
});
