import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { browserHost, disposeBrowsers, serveHtml } from "../helpers/Ucodingagen6";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

// Drop zones that read `files`, read only `items`, read them after awaiting in an async drop handler, are delegated
// from one document listener (React 16 and older, jQuery `.on("drop", selector)`), are rerendered by the framework on
// `dragenter` (the element under the pointer is replaced before `drop`), or are taken by a document capture listener
// the page registered before the upload ran, which stops the drop there; and a plain element that neither opens a
// chooser nor takes a drop, though it reads `items` on dragenter, and again deferred to a microtask on dragover, as
// zones do to style themselves. Like react-dropzone, the page cancels dragover and drop everywhere so a file dropped
// outside a zone does not navigate away.
const html = `<!doctype html>
<style>div { display: block; margin: 8px; padding: 8px; }</style>
<div id="drop">Drop files here</div>
<div id="items">Drop files here too</div>
<div id="awaited">Async drop zone</div>
<div id="delegated"><span>Delegated drop zone</span></div>
<div id="rerendered">Rerendered drop zone</div>
<div id="captured">Captured drop zone</div>
<div id="inert">Not a drop zone</div>
<script>
window.log = [];
document.addEventListener("drop", event => {
  if (event.target.id !== "captured") return;
  event.preventDefault();
  event.stopImmediatePropagation();
  log.push({ id: "captured", names: [...event.dataTransfer.files].map(file => file.name) });
}, true);
const drop = document.getElementById("drop");
drop.addEventListener("dragover", event => event.preventDefault());
drop.addEventListener("drop", event => {
  event.preventDefault();
  log.push({ id: "drop", names: [...event.dataTransfer.files].map(file => file.name) });
});
document.getElementById("items").addEventListener("drop", event => {
  event.preventDefault();
  log.push({ id: "items", names: Array.from(event.dataTransfer.items, item => item.getAsFile().name) });
});
document.getElementById("awaited").addEventListener("drop", async event => {
  event.preventDefault();
  await null;
  await Promise.resolve();
  log.push({ id: "awaited", names: [...event.dataTransfer.files].map(file => file.name) });
});
const inert = document.getElementById("inert");
inert.addEventListener("dragenter", event => log.push({ id: "inert-dragenter", items: event.dataTransfer.items.length }));
inert.addEventListener("dragover", event =>
  queueMicrotask(() => log.push({ id: "inert-dragover", items: event.dataTransfer.items.length })),
);
inert.addEventListener("drop", event => log.push({ id: "inert", names: [] }));
document.addEventListener("drop", event => {
  if (!event.target.closest("#delegated")) return;
  log.push({ id: "delegated", names: [...event.dataTransfer.files].map(file => file.name) });
});
document.addEventListener("dragenter", event => {
  const zone = event.target.closest?.("#rerendered");
  if (zone) queueMicrotask(() => zone.replaceWith(zone.cloneNode(true)));
});
document.addEventListener("drop", event => {
  if (!event.target.closest("#rerendered")) return;
  log.push({ id: "rerendered", names: [...event.dataTransfer.files].map(file => file.name) });
});
document.addEventListener("dragover", event => event.preventDefault());
document.addEventListener("drop", event => event.preventDefault());
</script>`;

// A zone that reads the dropped file and leaves the page from a microtask, before omp's drop settles. An about:blank
// navigation needs no network, so it can commit and destroy the page's worlds before the drop's own task runs.
const navigatingHtml = `<!doctype html>
<div id="zone" style="padding:16px">Drop to upload</div>
<script>
const zone = document.getElementById("zone");
zone.addEventListener("dragover", event => event.preventDefault());
zone.addEventListener("drop", event => {
  event.preventDefault();
  sessionStorage.setItem("dropped", event.dataTransfer.files[0].name);
  queueMicrotask(() => location.replace("about:blank"));
});
</script>`;

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-browser-upload-"));
await Bun.write(path.join(tempDir, "alpha.txt"), "alpha");
const { server, url } = serveHtml({ "/navigating": navigatingHtml, "*": html });

afterAll(async () => {
	await disposeBrowsers();
	server.stop(true);
	await fs.rm(tempDir, { recursive: true, force: true });
});

/** Opens a fresh tab on `pageUrl`, runs `code` in it, and returns the run's value. */
async function runOnPage(pageUrl: string, code: string): Promise<unknown> {
	const { invoke, run } = browserHost(tempDir);
	const name = `upload-${crypto.randomUUID()}`;
	await invoke({ action: "open", name, url: pageUrl });
	try {
		return await run(name, code, { timeout: 15 });
	} finally {
		await invoke({ action: "close", name, kill: true }).catch(() => undefined);
	}
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser uploadFile", () => {
	test("fails when the target neither opens a chooser nor accepts a drop", async () => {
		const { errors, log } = (await runOnPage(
			url,
			`const errors = [];
for (const selector of ["#drop", "#items", "#awaited", "#delegated", "#rerendered", "#captured", "#inert"]) {
	try { await tab.uploadFile(selector, "alpha.txt"); errors.push(null); }
	catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
}
return { errors, log: await tab.evaluate(() => window.log) };`,
		)) as { errors: (string | null)[]; log: unknown[] };
		expect(errors).toEqual([
			...Array(6).fill(null),
			expect.stringContaining("nothing on the page took the dropped files"),
		]);
		// The inert element and the document saw the drag events but did not take the drop's files; the inert
		// element's deferred dragover read settles before the drop.
		expect(log).toEqual([
			...["drop", "items", "awaited", "delegated", "rerendered", "captured"].map(id => ({
				id,
				names: ["alpha.txt"],
			})),
			{ id: "inert-dragenter", items: 1 },
			{ id: "inert-dragover", items: 1 },
			{ id: "inert", names: [] },
		]);
	}, 60_000);

	test("succeeds when the drop zone reads the files and navigates before the drop settles", async () => {
		const result = await runOnPage(
			`${url}navigating`,
			`let error = null;
try { await tab.uploadFile("#zone", "alpha.txt"); } catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
await tab.page.waitForFunction(() => location.href === "about:blank", { timeout: 5000 });
return { error };`,
		);
		expect(result).toEqual({ error: null });
	}, 60_000);
});
