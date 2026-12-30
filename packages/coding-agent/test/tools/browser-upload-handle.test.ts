import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromiumAvailable } from "./chromium-probe";
import { type UploadSite, uploadSite } from "../helpers/ucodingagen7";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

// Every way a page asks for a file; `#log` records the name and contents each control received.
const html = `<!doctype html>
<style>button, label, div { display: block; margin: 8px; padding: 8px; }</style>
<input id="direct" type="file" multiple>
<label id="styled" for="hidden-input">Choose file</label><input id="hidden-input" type="file" style="display:none">
<button id="trigger" type="button">Upload</button><input id="trigger-input" type="file" hidden>
<div id="drop">Drop files here</div>
<script>
window.log = [];
const record = async (id, files) =>
  log.push({ id, files: await Promise.all([...files].map(async file => file.name + ":" + (await file.text()))) });
for (const id of ["direct", "hidden-input", "trigger-input"]) {
  const input = document.getElementById(id);
  input.addEventListener("change", () => record(id, input.files));
}
document.getElementById("trigger").addEventListener("click", () => document.getElementById("trigger-input").click());
const drop = document.getElementById("drop");
drop.addEventListener("dragover", event => event.preventDefault());
drop.addEventListener("drop", event => { event.preventDefault(); record("drop", event.dataTransfer.files); });
</script>`;

let fixture: UploadSite;

beforeAll(async () => {
	if (CHROMIUM_AVAILABLE) fixture = await uploadSite(html);
});
afterAll(async () => fixture?.close());

describe.skipIf(!CHROMIUM_AVAILABLE)("browser uploadFile", () => {
	test("element handles fill inputs, chooser triggers and drop zones from session-relative paths", async () => {
		await using tab = await fixture.open();
		// Poll from the page's main world; the input's listeners read files asynchronously.
		const received = await tab.run(`const errors = [];
for (const [selector, files] of [["#direct", ["alpha.txt"]], ["#styled", ["alpha.txt"]], ["#trigger", ["beta.txt"]], ["#drop", ["alpha.txt", "beta.txt"]]]) {
	try { await (await tab.waitFor(selector)).uploadFile(...files); }
	catch (error) { errors.push(selector + ": " + (error instanceof Error ? error.message : String(error))); }
}
const logged = count => wait(async () => (await tab.evaluate(() => window.log.length)) >= count, { timeout: 5000 }).catch(() => undefined);
await logged(4);
await (await tab.waitFor("#direct")).uploadFile();
await logged(5);
return { errors, log: await tab.evaluate(() => window.log) };`);
		expect(received).toEqual({
			errors: [],
			log: [
				{ id: "direct", files: ["alpha.txt:alpha"] },
				{ id: "hidden-input", files: ["alpha.txt:alpha"] },
				{ id: "trigger-input", files: ["beta.txt:beta"] },
				{ id: "drop", files: ["alpha.txt:alpha", "beta.txt:beta"] },
				{ id: "direct", files: [] },
			],
		});
	}, 60_000);

	test("fills a chooser that opens only after a click slower than the chooser wait", async () => {
		await using tab = await fixture.open();
		const received = await tab.run(`await tab.evaluate(() => {
	document.getElementById("trigger").addEventListener("mousedown", () => {
		for (const end = performance.now() + 600; performance.now() < end; );
	});
});
await tab.uploadFile("#trigger", "beta.txt");
await wait(async () => (await tab.evaluate(() => window.log.length)) >= 1, { timeout: 5000 }).catch(() => undefined);
return await tab.evaluate(() => window.log);`);
		expect(received).toEqual([{ id: "trigger-input", files: ["beta.txt:beta"] }]);
	}, 60_000);

	test("delivers a drop-zone handle upload after a click that leaves under the chooser wait on the action deadline", async () => {
		await using tab = await fixture.open();
		const received = await tab.run<{
			uploadMs: number;
			log: Array<{ id: string; files: string[] }>;
		}>(`await tab.evaluate(() => {
	document.getElementById("drop").addEventListener("mousedown", () => {
		for (const end = performance.now() + 7750; performance.now() < end; );
	}, { once: true });
});
const started = Date.now();
await (await tab.waitFor("#drop")).uploadFile("alpha.txt");
const uploadMs = Date.now() - started;
await wait(async () => (await tab.evaluate(() => window.log.length)) >= 1, { timeout: 5000 }).catch(() => undefined);
return { uploadMs, log: await tab.evaluate(() => window.log) };`);
		// Finished only because the post-click chooser wait ran past the 8 s action deadline.
		expect(received.uploadMs).toBeGreaterThan(8000);
		expect(received.log).toEqual([{ id: "drop", files: ["alpha.txt:alpha"] }]);
	}, 60_000);

	test("times out an upload on a page stuck past the action deadline and keeps the tab usable", async () => {
		for (const upload of [
			'await (await tab.waitFor("#drop")).uploadFile("alpha.txt");',
			'await tab.uploadFile("#drop", "alpha.txt");',
		]) {
			await using tab = await fixture.open();
			const received = await tab.run<{
				outcome: string;
				elapsedMs: number;
				log: Array<{ id: string; files: string[] }>;
			}>(`await tab.evaluate(() => {
	document.getElementById("drop").addEventListener("mousedown", () => {
		for (const end = performance.now() + 12000; performance.now() < end; );
	}, { once: true });
});
const started = Date.now();
let outcome;
try {
	${upload}
	outcome = "delivered";
} catch (error) {
	outcome = error instanceof Error ? error.message : String(error);
}
const elapsedMs = Date.now() - started;
// Once the loop ends, the same tab must still answer and run a later chooser upload cleanly.
await tab.evaluate(() => true);
await tab.uploadFile("#trigger", "alpha.txt");
await wait(async () => (await tab.evaluate(() => window.log.length)) >= 1, { timeout: 2000 }).catch(() => undefined);
return { outcome, elapsedMs, log: await tab.evaluate(() => window.log) };`);
			expect(received.outcome).toContain("timed out after 8000ms");
			expect(received.elapsedMs).toBeLessThan(11_000);
			expect(received.log).toEqual([{ id: "trigger-input", files: ["alpha.txt:alpha"] }]);
		}
	}, 60_000);
});
