import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromiumAvailable } from "./chromium-probe";
import { type UploadSite, uploadSite } from "../helpers/ucodingagen7";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
// Windows ignores POSIX read bits and root reads a mode-000 file, so neither can make delivery fail through one.
const MODE_BITS_ENFORCED = process.platform !== "win32" && process.getuid?.() !== 0;

// `#log` records what each control received; headless Chrome cancels a chooser nobody intercepts, so a `cancel`
// entry proves a click reached a real, uninterrupted chooser.
const html = `<!doctype html>
<style>button, div { display: block; margin: 8px; padding: 8px; }</style>
<input id="direct" type="file" multiple>
<button id="trigger" type="button">Upload</button><input id="trigger-input" type="file" hidden>
<button id="other" type="button">Upload another</button><input id="other-input" type="file" hidden>
<button id="picker" type="button">Open</button>
<div id="drop">Drop files here</div>
<script>
window.log = [];
const record = (id, event, files) => log.push({ id, event, names: [...(files || [])].map(file => file.name) });
for (const id of ["direct", "trigger-input", "other-input"]) {
  const input = document.getElementById(id);
  input.addEventListener("change", () => record(id, "change", input.files));
  input.addEventListener("cancel", () => record(id, "cancel"));
}
for (const id of ["trigger", "other"])
  document.getElementById(id).addEventListener("click", () => document.getElementById(id + "-input").click());
document.getElementById("picker").addEventListener("click", () =>
  showOpenFilePicker().then(() => record("picker", "picked"), error => record("picker", error.name)));
const drop = document.getElementById("drop");
drop.addEventListener("dragover", event => event.preventDefault());
drop.addEventListener("drop", event => { event.preventDefault(); record("drop", "drop", event.dataTransfer.files); });
</script>`;

let fixture: UploadSite;

beforeAll(async () => {
	if (CHROMIUM_AVAILABLE) fixture = await uploadSite(html, true);
});
afterAll(async () => fixture?.close());

interface LogEntry {
	id: string;
	event: string;
	names: string[];
}

async function attempt(code: string) {
	await using tab = await fixture.open();
	// change/cancel arrive after the CDP call returns and signal no end.
	return await tab.run<{ error?: string; log: LogEntry[] }>(`
let error;
try { ${code} } catch (e) { error = e instanceof Error ? e.message : String(e); }
await Bun.sleep(300);
return { error, log: await tab.evaluate(() => window.log) };`);
}

describe.skipIf(!CHROMIUM_AVAILABLE)("browser uploadFile", () => {
	test("fills the chooser a trigger opens", async () => {
		expect(await attempt(`await tab.uploadFile("#trigger", "alpha.txt");`)).toEqual({
			log: [{ id: "trigger-input", event: "change", names: ["alpha.txt"] }],
		});
		// A refused upload leaves the chooser unfilled; the page hears it close as a user's cancel would.
		const multiple = await attempt(`await tab.uploadFile("#trigger", "alpha.txt", "beta.txt");`);
		expect(multiple.error).toContain("Multiple file uploads only work with <input type=file multiple>");
		expect(multiple.log).toEqual([{ id: "trigger-input", event: "cancel", names: [] }]);
	}, 60_000);

	test.skipIf(!MODE_BITS_ENFORCED)(
		"cancels the chooser when delivering the files fails",
		async () => {
			const failed = await attempt(`await tab.uploadFile("#trigger", "locked.txt");`);
			expect(failed.error).toBeDefined();
			expect(failed.log).toEqual([{ id: "trigger-input", event: "cancel", names: [] }]);
		},
		60_000,
	);

	test("rejects a File System Access picker without killing the tab", async () => {
		// Puppeteer's chooser listener threw on the picker's node-less event, killing the tab worker;
		// the cell then hung until the supervisor killed the tab. The later trigger click proves the error
		// path also switched interception off: a `cancel` means its chooser reached the browser.
		const picker = await attempt(
			`try { await tab.uploadFile("#picker", "alpha.txt"); } finally { await tab.click("#trigger"); }`,
		);
		expect(picker.error).toContain("File System Access picker");
		expect(picker.log).toContainEqual({ id: "trigger-input", event: "cancel", names: [] });
	}, 60_000);

	test("leaves later file choosers to the page", async () => {
		// Puppeteer's waitForFileChooser left interception on, so a later chooser opened nothing at all.
		const result = await attempt(`await tab.uploadFile("#drop", "alpha.txt");
await tab.click("#trigger");`);
		expect(result.log).toEqual([
			{ id: "drop", event: "drop", names: ["alpha.txt"] },
			{ id: "trigger-input", event: "cancel", names: [] },
		]);
	}, 60_000);
});
