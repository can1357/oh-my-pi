import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { buildAriaSnapshotScript } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { browserHarness, browserValue, htmlUrl } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser snapshot and readable parity", () => {
	test("filters snapshots, scopes observations, diffs revisions, and extracts selected sections", async () => {
		const { invoke, tab: forTab } = browserHarness();
		const name = `snapshot-plus-${crypto.randomUUID()}`;
		const tab = forTab(name);
		const filler = Array.from({ length: 24 }, (_, index) => `<p>Reference line ${index}</p>`).join("");
		const html = `<!doctype html><html><head><title>Snapshot fixture</title></head><body>
			<button id="outside">Outside control</button>
			<main id="scope">
				<h1>Product Guide</h1><p id="intro">Static introduction.</p>
				<section><h2>Install macOS</h2><p>Use brew.</p><button id="save">Save settings</button></section>
				<section><h2>Install Linux</h2><p>Use apt.</p></section>
				<a href="/help">Help center</a>${filler}
			</main>
		</body></html>`;
		await tab.open(htmlUrl(html));
		try {
			const interactive = browserValue<string>(
				await tab.run('return await tab.ariaSnapshot("#scope", { interactive: true, urls: true });'),
			);
			expect(interactive).toContain("Save settings");
			expect(interactive).toContain("Help center");
			expect(interactive).toContain("[href=");
			expect(interactive).not.toContain("Static introduction");

			const observed = browserValue<{ elements: Array<{ name?: string }> }>(
				await tab.call("observe", { selector: "#scope", includeAll: true, compact: true }),
			);
			expect(observed.elements.some(element => element.name === "Save settings")).toBeTrue();
			expect(observed.elements.some(element => element.name === "Outside control")).toBeFalse();

			const first = browserValue<{ status: string; revision: number; snapshot?: string }>(
				await tab.run("return await tab.ariaSnapshot(undefined, { diff: true });"),
			);
			expect(first).toMatchObject({ status: "full", revision: 1 });
			expect(first.snapshot).toContain("Static introduction");
			const unchanged = browserValue<{ status: string; revision: number }>(
				await tab.run("return await tab.ariaSnapshot(undefined, { diff: true });"),
			);
			expect(unchanged).toEqual({ status: "unchanged", revision: 1 });

			await invoke({
				action: "call",
				name,
				chain: [
					{ method: "evaluate", args: ['document.querySelector("#intro").textContent = "Changed introduction."'] },
				],
			});
			const changed = browserValue<{ status: string; revision: number; baseRevision?: number; delta?: string }>(
				await tab.run("return await tab.ariaSnapshot(undefined, { diff: true });"),
			);
			expect(changed).toMatchObject({ status: "delta", revision: 2, baseRevision: 1 });
			expect(changed.delta).toMatch(
				/^- +- paragraph \[ref=(e\d+)\]: Static introduction\.\n\+ +- paragraph \[ref=\1\]: Changed introduction\.$/m,
			);

			await tab.call("goto", `data:text/html,${encodeURIComponent("<h1>Another page</h1>")}`);
			const navigated = browserValue<{ status: string; revision: number; snapshot?: string }>(
				await tab.run("return await tab.ariaSnapshot(undefined, { diff: true });"),
			);
			expect(navigated).toMatchObject({ status: "full", revision: 3 });

			await tab.call("goto", `data:text/html,${encodeURIComponent(html)}`);
			const outline = browserValue<string>(
				await tab.call("extract", "markdown", { selector: "#scope", outline: true }),
			);
			expect(outline).toBe("# Product Guide\n## Install macOS\n## Install Linux");
			const filtered = browserValue<string>(
				await tab.call("extract", "markdown", { selector: "#scope", filter: "macOS" }),
			);
			expect(filtered).toContain("Use brew.");
			expect(filtered).not.toContain("Use apt.");
			const optionsFirst = browserValue<string>(
				await tab.run('return await tab.extract({ format: "text", selector: "#scope", filter: "macOS" });'),
			);
			expect(optionsFirst).toBe("Install macOS\n\nUse brew.\n\nSave settings");
			const nullFormat = browserValue<string>(
				await tab.call("extract", null, { format: "text", selector: "#scope", filter: "macOS" }),
			);
			expect(nullFormat).toBe(optionsFirst);
			const unknownFormat = browserValue<string>(
				await tab.run('return await tab.extract("outline").catch(error => String(error));'),
			);
			expect(unknownFormat).toContain('format must be "markdown" or "text", got "outline"');
		} finally {
			await tab.close();
		}
	}, 60_000);

	// #16622: `frame.ariaSnapshot({ diff: true })` ignored `diff` and returned the full text every time.
	test("revisions frame snapshots per frame across reacquired frame handles", async () => {
		const { tab: forTab } = browserHarness();
		const tab = forTab(`snapshot-frame-diff-${crypto.randomUUID()}`);
		const content = `${Array.from({ length: 24 }, (_, index) => `<p>Frame content ${index}.</p>`).join("")}<button>Run cell</button>`;
		await tab.open(
			htmlUrl(`<iframe id="first" srcdoc='${content}'></iframe><iframe id="second" srcdoc='${content}'></iframe>`),
		);
		try {
			const snapshot = async (frame: string) =>
				browserValue<{ status: string; revision: number; snapshot?: string; delta?: string }>(
					await tab.run(
						`return await (await tab.frame(${JSON.stringify(frame)})).ariaSnapshot(undefined, { diff: true });`,
					),
				);
			const first = await snapshot("#first");
			expect(first).toMatchObject({ status: "full", revision: 1 });
			expect(first.snapshot).toContain("Frame content 0.");
			expect(await snapshot("#first")).toMatchObject({ status: "unchanged", revision: 1 });
			expect(await snapshot("#second")).toMatchObject({ status: "full", revision: 1 });
			await tab.run(
				'await (await tab.frame("#first")).evaluate(() => { document.querySelector("button").textContent = "Run all cells"; });',
			);
			const changed = await snapshot("#first");
			expect(changed).toMatchObject({ status: "delta", revision: 2, baseRevision: 1 });
			expect(changed.delta).toContain("Run all cells");
			expect(await snapshot("#second")).toMatchObject({ status: "unchanged", revision: 1 });
		} finally {
			await tab.close();
		}
	}, 60_000);

	test("keeps a ref on its element when a later snapshot sees a changed page", async () => {
		const { tab: forTab } = browserHarness();
		const tab = forTab(`snapshot-ref-identity-${crypto.randomUUID()}`);
		await tab.open(
			htmlUrl(
				`<ul><li><input aria-label="Note A"></li><li><input aria-label="Note B"></li></ul><button>Delete</button>`,
			),
		);
		try {
			const result = browserValue<{ notes: string[]; stale: string }>(
				await tab.run(`const snapshot = await tab.ariaSnapshot();
const ref = name => snapshot.match(new RegExp(name + '".*?\\\\[ref=(e\\\\d+)\\\\]'))[1];
await tab.evaluate(() => {
	document.querySelector("ul").insertAdjacentHTML("afterbegin", '<li><input aria-label="Note new"></li>');
	document.querySelector("button").outerHTML = "<button>Publish</button>";
});
await tab.ariaSnapshot();
await tab.ref(ref("Note B")).fill("for B");
return {
	notes: await tab.evaluate(() => Array.from(document.querySelectorAll("input"), input => input.value)),
	stale: await tab.ref(ref("Delete")).click().then(() => "clicked", error => error.message),
};`),
			);
			expect(result.notes).toEqual(["", "", "for B"]);
			expect(result.stale).toContain("Unknown ARIA ref");
		} finally {
			await tab.close();
		}
	}, 60_000);

	test("fills the field a ref names after the page renames fields or moves one in from a frame", async () => {
		const { tab: forTab } = browserHarness();
		const tab = forTab(`snapshot-ref-reuse-${crypto.randomUUID()}`);
		await tab.open(
			htmlUrl(`<input aria-label="Billing"><input aria-label="Note" id="note">
				<iframe srcdoc='<input aria-label="Recipient">'></iframe>`),
		);
		try {
			const result = browserValue<{ values: Record<string, string>; renamed: string }>(
				await tab.run(`const ref = (snapshot, name) => snapshot.match(new RegExp(name + '".*?\\\\[ref=(e\\\\d+)\\\\]'))[1];
const first = await tab.ariaSnapshot();
await (await tab.frame("iframe")).ariaSnapshot();
await tab.evaluate(() => {
	document.body.prepend(document.querySelector("iframe").contentDocument.querySelector("input"));
	Object.assign(document.querySelector("#note"), { ariaLabel: "Payment", style: "pointer-events: none" });
});
await tab.ref(ref(first, "Billing")).fill("held ref");
const second = await tab.ariaSnapshot();
await tab.ref(ref(second, "Recipient")).fill("fresh ref");
return {
	renamed: await tab.ref(ref(first, "Note")).fill("for note").then(() => "filled", error => error.message),
	values: await tab.evaluate(() =>
		Object.fromEntries(Array.from(document.querySelectorAll("input"), input => [input.ariaLabel, input.value]))),
};`),
			);
			expect(result.values).toEqual({ Recipient: "fresh ref", Billing: "held ref", Payment: "" });
			expect(result.renamed).toContain("Unknown ARIA ref");
		} finally {
			await tab.close();
		}
	}, 60_000);

	test("cmux refs fill their own field on a page with a clashing form name and a moved-in field", async () => {
		const { tab: forTab } = browserHarness();
		const tab = forTab(`snapshot-ref-cmux-${crypto.randomUUID()}`);
		await tab.open(
			htmlUrl(`<form name="_ariaLastRef"><input aria-label=Billing></form><iframe srcdoc="<form><input>"></iframe>`),
		);
		// cmux evaluates its scripts in the page; replay them in this one.
		const request = spyOn(CmuxSocketClient.prototype, "request").mockImplementation(async (_method, params) => ({
			value: browserValue<unknown>(await tab.call("evaluate", params?.script)),
		}));
		try {
			const cmux = new CmuxTab({ client: new CmuxSocketClient({ socketPath: "unused" }), surfaceId: "refs" });
			const [, ref = ""] = /"Billing".*?\[ref=(e\d+)\]/.exec(String(await cmux.ariaSnapshot())) ?? [];
			expect(ref).not.toBe("");
			// Another document's own snapshot numbers its field alike; the page then moves that field here.
			await cmux.evaluate(`(({ contentWindow, contentDocument }) => {
	contentWindow.eval(${JSON.stringify(buildAriaSnapshotScript(undefined))});
	document.body.prepend(contentDocument.querySelector("input"));
})(document.querySelector("iframe"))`);
			await (await cmux.ref(ref)).fill("for billing");
			expect(await cmux.value("[aria-label=Billing]")).toBe("for billing");
			await cmux.evaluate(`(field => field.replaceWith(field.cloneNode()))(document.querySelector("form input"))`);
			await cmux.ariaSnapshot();
			const replaced = await cmux.ref(ref).then(String, (error: Error) => error.message);
			expect(replaced).toContain("Unknown ARIA ref");
		} finally {
			request.mockRestore();
			await tab.close();
		}
	}, 60_000);

	test("masks password field values in ARIA snapshots like observe() does", async () => {
		const { tab: forTab } = browserHarness();
		const name = `snapshot-password-${crypto.randomUUID()}`;
		const tab = forTab(name);
		const secret = "Fake-Secret-9931";
		// Quotes, a backslash, a double space, ": " and a control character make Playwright normalize, JSON-quote and
		// YAML-escape this one; a second unpatchable password contains it.
		const pinnedValue = `${secret}-pinned "q" \\ x  y: it's\x01`;
		const longerValue = `${pinnedValue}-longer`;
		// Besides a plain field: password inputs Playwright gives no ref (no pointer events, zero size), a control
		// named by a password input through aria-labelledby, whose accessible name is the input's value, an input
		// carrying the page's own `value` accessor (React's change tracker installs one), ones the page made
		// unpatchable (a non-configurable accessor, a non-extensible input), and one adopted from another frame,
		// whose prototype is not this window's.
		const html = `<!doctype html><html><head><title>Sign in</title></head><body><form>
			<label>Email <input id="user" autocomplete="username"></label>
			<label>Password <input id="pw" type="password" autocomplete="current-password"></label>
			<input id="nopointer" type="password" aria-label="NoPointer" style="pointer-events:none">
			<input id="zero" type="password" aria-label="Zero" style="width:0;height:0;padding:0;border:0">
			<input id="tracked" type="password" aria-label="Tracked">
			<button aria-labelledby="pw"></button>
			<button>Sign in</button>
			<textarea id="notes" aria-label="Notes"></textarea>
		</form></body></html>`;
		await tab.open(htmlUrl(html));
		try {
			await tab.run(`await tab.fill("#user", "dana@example.test"); await tab.fill("#pw", ${JSON.stringify(secret)});
await tab.fill("#notes", "plain notes");
await tab.evaluate(s => { document.querySelector("#nopointer").value = s + "-np"; document.querySelector("#zero").value = s + "-zero"; }, ${JSON.stringify(secret)});
await tab.evaluate(s => {
	const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
	const tracked = document.querySelector("#tracked");
	window.trackerGet = function () { return native.get.call(this); };
	Object.defineProperty(tracked, "value", { configurable: true, get: window.trackerGet, set(v) { native.set.call(this, v); } });
	tracked.value = s + "-tracked";
}, ${JSON.stringify(secret)});
await tab.evaluate((s, p, l) => {
	const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
	const form = document.querySelector("form");
	const pin = (id, v) => {
		const input = form.appendChild(document.createElement("input"));
		input.type = "password";
		input.id = id;
		input.setAttribute("aria-label", id);
		native.set.call(input, v);
		form.appendChild(document.createElement("button")).setAttribute("aria-labelledby", id);
		return input;
	};
	Object.defineProperty(pin("pinned", p), "value", { get() { return native.get.call(this); } });
	Object.defineProperty(pin("longer", l), "value", { get() { return native.get.call(this); } });
	Object.preventExtensions(pin("sealed", s + "-sealed"));
	// Overlapping, neither containing the other: a name reading "k9 abX4" holds the end of one and all of the other.
	Object.defineProperty(pin("ovl1", "k9 ab"), "value", { get() { return native.get.call(this); } });
	Object.defineProperty(pin("ovl2", "abX4"), "value", { get() { return native.get.call(this); } });
	const pub = form.appendChild(document.createElement("span"));
	pub.id = "pub";
	pub.textContent = "k9";
	form.appendChild(document.createElement("button")).setAttribute("aria-labelledby", "pub ovl2");
	const frame = document.body.appendChild(document.createElement("iframe"));
	const adopted = frame.contentDocument.createElement("input");
	adopted.type = "password";
	adopted.id = "adopted";
	adopted.value = s + "-adopted";
	form.append(adopted);
	// The page holding it keeps the element's wrapper, and so its prototype, from the frame it came from.
	window.adoptedInput = adopted;
	form.appendChild(document.createElement("button")).setAttribute("aria-labelledby", "adopted");
}, ${JSON.stringify(secret)}, ${JSON.stringify(pinnedValue)}, ${JSON.stringify(longerValue)});`);
			const snapshot = browserValue<string>(await tab.run("return await tab.ariaSnapshot();"));
			expect(snapshot).toContain("dana@example.test");
			expect(snapshot).toContain("plain notes");
			expect(snapshot).not.toContain(secret);
			expect(snapshot).toContain(`textbox "Password" [ref=`);
			expect(snapshot).toContain("•".repeat(secret.length));
			expect(snapshot).toContain(`textbox "NoPointer": ${"•".repeat(secret.length + 3)}`);
			// The page keeps its real values once the snapshot is done.
			const restored = browserValue<boolean>(
				await tab.run(
					`return await tab.evaluate(s => { const pw = document.querySelector("#pw"); return pw.value === s && !Object.getOwnPropertyDescriptor(pw, "value"); }, ${JSON.stringify(secret)});`,
				),
			);
			expect(restored).toBeTrue();

			// A hidden password field whose page getter throws must not fail the whole snapshot.
			await tab.run(`await tab.evaluate(() => {
	const input = document.body.appendChild(document.createElement("input"));
	input.type = "password";
	input.hidden = true;
	Object.defineProperty(input, "value", { configurable: true, get() { throw new Error("no value"); } });
});`);

			// cmux and frame snapshots run the same bundle in the page's own world, where the page's accessors are
			// the ones masked and must come back.
			const pageWorld = browserValue<{ snapshot: string; kept: boolean; crossRealm: boolean }>(
				await tab.run(`return await tab.evaluate((script, s, p, l) => {
	const snapshot = (0, eval)(script);
	const value = id => document.getElementById(id).value;
	const kept = value("pw") === s && value("tracked") === s + "-tracked" && value("pinned") === p && value("longer") === l
		&& value("sealed") === s + "-sealed" && value("adopted") === s + "-adopted"
		&& Object.getOwnPropertyDescriptor(document.getElementById("tracked"), "value")?.get === window.trackerGet
		&& !Object.getOwnPropertyDescriptor(document.getElementById("adopted"), "value");
	return { snapshot, kept, crossRealm: !(window.adoptedInput instanceof HTMLInputElement) };
}, ${JSON.stringify(buildAriaSnapshotScript(undefined))}, ${JSON.stringify(secret)}, ${JSON.stringify(pinnedValue)}, ${JSON.stringify(longerValue)});`),
			);
			expect(pageWorld.snapshot).not.toContain(secret);
			expect(pageWorld.snapshot).not.toContain("X4");
			for (const [id, value] of [
				["pinned", pinnedValue],
				["longer", longerValue],
				["sealed", `${secret}-sealed`],
			]) {
				expect(pageWorld.snapshot).toMatch(
					new RegExp(`textbox "${id}" \\[ref=e\\d+\\]: "?•{${value.length}}"?$`, "m"),
				);
				expect(pageWorld.snapshot).toContain(`button "${"•".repeat(value.length)}"`);
			}
			expect(pageWorld.snapshot).toContain(`button "${"•".repeat(secret.length + "-adopted".length)}"`);
			expect(pageWorld.crossRealm).toBeTrue();
			expect(pageWorld.kept).toBeTrue();

			const scoped = browserValue<string>(
				await tab.run('return await tab.ariaSnapshot("form", { interactive: true });'),
			);
			expect(scoped).not.toContain(secret);

			const diff = await tab.run("return await tab.ariaSnapshot(undefined, { diff: true });");
			expect(JSON.stringify(diff)).not.toContain(secret);
		} finally {
			await tab.close();
		}
	}, 60_000);

	test("masks password fields on XHTML pages, whose tag names are lowercase", async () => {
		const { tab: forTab } = browserHarness();
		const name = `snapshot-password-xhtml-${crypto.randomUUID()}`;
		const tab = forTab(name);
		const secret = "Fake-Xhtml-Secret-4417";
		const xhtml = `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Sign in</title></head><body><form>
			<label>Password <input id="pw" type="password"/></label>
		</form></body></html>`;
		await tab.open(htmlUrl(xhtml, "application/xhtml+xml"));
		try {
			await tab.run(`await tab.fill("#pw", ${JSON.stringify(secret)});`);
			const snapshot = browserValue<string>(await tab.run("return await tab.ariaSnapshot();"));
			expect(snapshot).not.toContain(secret);
			expect(snapshot).toContain(`textbox "Password" [active] [ref=`);
			expect(snapshot).toContain(`: ${"•".repeat(secret.length)}`);
		} finally {
			await tab.close();
		}
	}, 60_000);
});
