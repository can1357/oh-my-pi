import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { CmuxSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/socket-client";
import { CmuxTab } from "@oh-my-pi/pi-coding-agent/tools/browser/cmux/cmux-tab";
import { releaseAllTabs } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { TERN_KIT_SOURCE } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/page-kit";
import { TernTab } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/tern-tab";
import { TernSocketClient } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/wire";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";
import { browserHarness, browserValue, htmlUrl } from "../helpers/Ucodingagen5";
import { chromiumAvailable } from "./chromium-probe";
import { startFakeDaemon } from "./tern-fake-daemon";

const CHROMIUM_AVAILABLE = await chromiumAvailable();
const { tab } = browserHarness();
const main = tab("queries");
const names = tab("queries-role-names");
const ax = tab("queries-role-ax");

async function call(method: string, args: unknown[] = []): Promise<unknown> {
	const result = await main.call(method, ...args);
	return (result.details as { value?: unknown } | undefined)?.value;
}

async function run(code: string): Promise<unknown> {
	return browserValue(await main.run(code));
}

beforeAll(async () => {
	if (!CHROMIUM_AVAILABLE) return;
	const html = `<!doctype html>
		<style>#styled { color: rgb(1, 2, 3); display: block; } #hidden { display: none; }</style>
		<label for="username">User name</label><input id="username" value="alice">
		<label>Wrapped field <input id="wrapped" value="wrapped-value"></label>
		<input id="aria" aria-label="Secret code" value="1234">
		<input id="placeholder" placeholder="Search records" value="needle">
		<div data-testid="status-card">Ready</div>
		<img alt="Company logo" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">
		<div title="Helpful details">Titled content</div>
		<button id="save-long">Save Changes</button><button id="save-exact">Save</button>
		<div id="copy">Hello <strong>world</strong></div>
		<div class="item">one</div><div class="item">two</div>
		<div id="styled">Styled</div><div id="hidden">Hidden</div>
		<button id="enabled">Enabled</button><button id="disabled" disabled>Disabled</button>
		<input id="checked" type="checkbox" checked><input id="unchecked" type="checkbox">
		<div id="empty"></div>`;
	await main.open(htmlUrl(html));
	const namesHtml = `<!doctype html>
		<button title="Open the cart">Cart</button>
		<button><span aria-hidden="true">⚙</span> Settings</button>
		<button><img alt="bogusz's logo" src="data:,"> bogusz</button>
		<button>Sign
			in</button>
		<button>Save<span hidden>!</span></button>
		<button><div>Next</div><div>step</div></button>
		<button><span aria-label="Close dialog">×</span></button>
		<input type="submit">
		<input placeholder="Email">
		<input aria-placeholder="Search records">
		<button><span style="visibility:hidden">x</span>Keep</button>
		<button><span style="visibility:hidden">Hid<b style="visibility:visible">Shown</b></span></button>
		<button>Pick <select><option>Red</option><option selected>Blue</option></select></button>
		<label for="quantity">Size <input value="10"></label><input id="quantity">
		<button aria-labelledby="draft-label"></button><span id="draft-label" style="visibility:hidden"><b>Save draft</b></span>
		<button aria-labelledby="discard-label"></button><span id="discard-label" style="visibility:hidden">Discard<span style="display:none"> draft</span></span>
		<button aria-labelledby="publish-label"></button><span id="publish-label" style="visibility:hidden">Publish<span aria-hidden="true"> now</span></span>
		<button aria-labelledby="archive-label"></button><span id="archive-label" hidden>Archive <b>item</b></span>
		<span id="trash-label">Trash</span>
		<ul role="tree"><li role="treeitem"><input type="checkbox">Node</li><li role="treeitem"><select multiple><option selected>Red</option><option selected>Blue</option></select></li><li role="treeitem"><select aria-label="Palette"><option selected>Green</option></select></li><li role="treeitem"><input type="button" value="Delete" aria-label="Remove"></li><li role="treeitem"><input type="range" aria-valuetext="Medium" value="50"></li><li role="treeitem"><img alt="Delete" aria-labelledby="trash-label" src="data:,"></li></ul>`;
	await names.open(htmlUrl(namesHtml));
	// Markup whose role or name the page-side role/ handler computed differently from Chrome's accessibility tree.
	const axHtml = `<!doctype html>
		<style>#buy::before { content: "Buy "; }</style><button id="buy">now</button>
		<section aria-labelledby="file-target"></section><input id="file-target" type="file">
		<input list="colors"><datalist id="colors"><option>Red</option></datalist>
		<table><tr><th>Row one</th><td>1</td></tr><tr><th>Row two</th><td>2</td></tr></table>
		<details><summary>More</summary>Folded text</details>
		<label for="both">First</label><label for="both">Second</label><input id="both">
		<button>A<br>B</button>
		<div role="option">Stray option</div>
		<div aria-hidden="true"><button>Muted</button></div>
		<button style="visibility: hidden">Invisible</button>
		<video controls src="data:,"></video><input type="date">
		<div id="host"></div>
		<script>
			const shadow = document.getElementById("host").attachShadow({ mode: "open" });
			shadow.innerHTML = "<button>Shadow</button>";
			shadow.querySelector("button").onclick = event => { event.target.textContent = "Shadow clicked"; };
		</script>`;
	await ax.open(htmlUrl(axHtml));
});

afterAll(async () => {
	await releaseAllTabs({ kill: true });
	await disposeAllVmContexts();
});

describe.skipIf(!CHROMIUM_AVAILABLE)("browser semantic selectors and queries", () => {
	it("resolves semantic selector prefixes, role names, and exact role names", async () => {
		expect(await call("value", ["label/User name"])).toBe("alice");
		expect(await call("value", ["label/Wrapped field"])).toBe("wrapped-value");
		expect(await call("value", ["label/Secret code"])).toBe("1234");
		expect(await call("value", ["placeholder/Search records"])).toBe("needle");
		expect(await call("text", ["testid/status-card"])).toBe("Ready");
		expect(await call("attr", ["alt/Company", "alt"])).toBe("Company logo");
		expect(await call("text", ["title/Helpful"])).toBe("Titled content");
		expect(await call("text", ['role/button[name="save"]'])).toBe("Save Changes");
		expect(await call("text", ['role/button[name="save" exact]'])).toBe("Save");
		expect(await call("count", ["role/button"])).toBe(4);
	});

	it.each([
		["a title does not replace the text content", "button", "Cart"],
		["aria-hidden text is left out", "button", "Settings"],
		["an embedded image contributes its alt", "button", "bogusz's logo bogusz"],
		["whitespace collapses", "button", "Sign in"],
		["hidden text is left out", "button", "Save"],
		["block children are separated", "button", "Next step"],
		["a child's aria-label replaces its text", "button", "Close dialog"],
		["a submit input has no value", "button", "Submit"],
		["a textbox is named by its placeholder", "textbox", "Email"],
		["a textbox is named by its aria-placeholder", "textbox", "Search records"],
		["visibility: hidden text is left out", "button", "Keep"],
		["visible text inside a visibility: hidden parent stays", "button", "Shown"],
		["a nested select contributes its selected option", "button", "Pick Blue"],
		["a label contributes another field's value", "textbox", "Size 10"],
		["aria-labelledby points at hidden text", "button", "Save draft"],
		["a checkbox's value is not its text", "treeitem", "Node"],
		["a multi-select contributes every selected option", "treeitem", "Red Blue"],
		["a nested select contributes its value, not its label", "treeitem", "Green"],
		["a nested input button contributes its label", "treeitem", "Remove"],
		["a hidden aria-labelledby target keeps its display: none text", "button", "Discard draft"],
		["a nested range contributes its ARIA value text", "treeitem", "Medium"],
		["a nested image's aria-labelledby wins over its alt", "treeitem", "Trash"],
		["a hidden aria-labelledby target keeps its aria-hidden text", "button", "Publish now"],
		["a display-hidden aria-labelledby target is read whole", "button", "Archive item"],
	])("matches role/ exact names to the name observe() shows when %s", async (_, role, elementName) => {
		const value = browserValue<number>(
			await names.run(`const observed = (await tab.observe()).elements.find(entry => entry.role === ${JSON.stringify(role)} && entry.name.trim() === ${JSON.stringify(elementName)});
			return observed && await tab.count(\`role/${role}[name="\${observed.name}" exact]\`);`),
		);
		expect(value).toBe(1);
	});

	it("matches role/ exact names to every name the Tern page kit's observe() shows", async () => {
		const value = browserValue<[string, number][]>(
			await names.run(`await tab.evaluate(${JSON.stringify(`(function () {\n${TERN_KIT_SOURCE}\n})()`)});
			return await tab.evaluate(() => {
				const kit = globalThis.__ompTernKit;
				return kit.observe({}).elements
					.filter(entry => entry.name && ["button", "textbox", "treeitem"].includes(entry.role))
					.map(entry => [entry.name, kit.count({ engine: "role", query: entry.role + '[name="' + entry.name + '" exact]' })]);
			});`),
		);
		const named = value ?? [];
		expect(named.map(([observed]) => observed)).toEqual(
			expect.arrayContaining([
				"Cart",
				"Settings",
				"Keep",
				"Shown",
				"Pick Blue",
				"Size 10",
				"Search records",
				"Save draft",
				"Node",
			]),
		);
		expect(named.filter(([, matched]) => matched !== 1)).toEqual([]);
	});

	it("collapses whitespace in the queried role/ name and skips a title that is not the button's name", async () => {
		const value = browserValue<number[]>(
			await names.run(
				`return [await tab.count('role/button[name="Sign   in" exact]'), await tab.count('role/button[name="Open the cart" exact]')];`,
			),
		);
		expect(value).toEqual([1, 0]);
	});

	it.each([
		["CSS generated content is part of the name", "button", "Buy now"],
		["a th that starts a row is a row header", "rowheader", "Row one"],
		["a summary is Chrome's disclosure triangle", "DisclosureTriangle", "More"],
		["every label of a field names it", "textbox", "First Second"],
		["a line break separates words", "button", "A B"],
		["the button sits in an open shadow root", "button", "Shadow"],
	])(
		"matches role/ to the role and name Chrome's accessibility tree reports when %s",
		async (_, role, elementName) => {
			const value = browserValue<[boolean, number]>(
				await ax.run(`const observed = (await tab.observe({ includeAll: true })).elements.some(entry => entry.role === ${JSON.stringify(role)} && entry.name === ${JSON.stringify(elementName)});
			return [observed, await tab.count(${JSON.stringify(`role/${role}[name="${elementName}" exact]`)})];`),
			);
			expect(value).toEqual([true, 1]);
		},
	);

	it("names a region after the file input it is labelled by, and finds a datalist field as a combobox", async () => {
		const value = browserValue<[string, number, number]>(
			await ax.run(`const region = (await tab.observe({ includeAll: true })).elements.find(entry => entry.role === "region");
			return [region?.name, await tab.count(\`role/region[name="\${region?.name}" exact]\`), await tab.count("role/combobox")];`),
		);
		const [regionName, regions, comboboxes] = value ?? [];
		// Chrome names a file input "Choose File: No file chosen" (localized); the region takes that name.
		expect(regionName).toBeTruthy();
		expect([regions, comboboxes]).toEqual([1, 1]);
	});

	it("leaves out what Chrome's accessibility tree leaves out, and the browser's own shadow controls", async () => {
		const value = browserValue<number[]>(
			await ax.run(`return await Promise.all([
				'role/button[name="Muted"]',
				'role/button[name="Invisible"]',
				"role/option",
				'role/button[name="play"]',
				'role/button[name="date picker"]',
			].map(selector => tab.count(selector)));`),
		);
		expect(value).toEqual([0, 0, 0, 0, 0]);
	});

	it("waits for, clicks inside shadow DOM, and times out on role/ selectors through the accessibility tree", async () => {
		const value = browserValue<[boolean, number, string] | null>(
			await ax.run(`const appearing = tab.waitForSelector('role/button[name="Later" exact]', { timeout: 10_000 });
			await page.evaluate(() => {
				const later = document.createElement("button");
				later.id = "later";
				later.textContent = "Later";
				document.body.append(later);
			});
			const appeared = await appearing;
			const leaving = tab.waitForSelector('role/button[name="Later" exact]', { hidden: true, timeout: 10_000 });
			await page.evaluate(() => document.getElementById("later").remove());
			await leaving;
			await tab.click('role/button[name="Shadow" exact]');
			const clicked = await tab.count('role/button[name="Shadow clicked" exact]');
			try {
				await tab.waitForSelector('role/button[name="Never" exact]', { timeout: 300 });
				return null;
			} catch (error) {
				return [Boolean(appeared), clicked, error.message];
			}`),
		);
		const [appeared, clicked, message] = value ?? [];
		expect([appeared, clicked]).toEqual([true, 1]);
		expect(message).toContain("timed out after 300ms; selector currently matches no elements");
	});

	it("returns DOM content, values, attributes, counts, boxes, styles, and query state branches", async () => {
		expect(await call("text", ["#copy"])).toBe("Hello world");
		expect(await call("html", ["#copy"])).toBe("Hello <strong>world</strong>");
		expect(await call("value", ["#username"])).toBe("alice");
		expect(await call("value", ["#missing"])).toBeNull();
		expect(await call("attr", ["#username", "id"])).toBe("username");
		expect(await call("attr", ["#username", "missing"])).toBeNull();
		expect(await call("count", [".item"])).toBe(2);
		expect(await call("box", ["#copy"])).toEqual(
			expect.objectContaining({
				x: expect.any(Number),
				y: expect.any(Number),
				width: expect.any(Number),
				height: expect.any(Number),
			}),
		);
		expect(await call("box", ["#missing"])).toBeNull();
		expect(await call("styles", ["#styled", ["color", "display"]])).toEqual({
			color: "rgb(1, 2, 3)",
			display: "block",
		});
		const defaultStyles = (await call("styles", ["#styled"])) as Record<string, string>;
		expect(defaultStyles["font-family"]).toBeTruthy();
		expect(defaultStyles.color).toBe("rgb(1, 2, 3)");
		expect(await call("styles", ["#missing"])).toBeNull();
		expect(await call("isVisible", ["#copy"])).toBe(true);
		expect(await call("isVisible", ["#hidden"])).toBe(false);
		expect(await call("isVisible", ["#missing"])).toBe(false);
		expect(await call("isEnabled", ["#enabled"])).toBe(true);
		expect(await call("isEnabled", ["#disabled"])).toBe(false);
		expect(await call("isEnabled", ["#missing"])).toBe(false);
		expect(await call("isChecked", ["#checked"])).toBe(true);
		expect(await call("isChecked", ["#unchecked"])).toBe(false);
		expect(await call("isChecked", ["#missing"])).toBe(false);
	});

	it("reads the whole page body when text or html gets no selector", async () => {
		const text = (await call("text")) as string;
		expect(text).toContain("Titled content");
		expect(text).toContain("Hello world");
		expect(await call("html")).toContain('<div id="copy">Hello <strong>world</strong></div>');
		expect(await run(`return (await tab.text()).includes("Save Changes")`)).toBe(true);
	});

	it("exposes the same read queries on element handles", async () => {
		expect(
			await run(`const element = await tab.waitFor("#username"); return {
				text: await element.text(), html: await element.html(), value: await element.value(),
				attr: await element.attr("id"), styles: await element.styles(["display"]),
				enabled: await element.isEnabled(), checked: await element.isChecked()
			}`),
		).toEqual({
			text: "",
			html: "",
			value: "alice",
			attr: "username",
			styles: { display: "inline-block" },
			enabled: true,
			checked: false,
		});
	});

	it("waits for delayed body and scoped exact text and reports a named timeout", async () => {
		// Chromium and the worker share the CI host with other test processes; allow for scheduling delays
		// while still exercising the page's real timer and the text polling path.
		expect(
			await run(`await page.evaluate(() => {
				setTimeout(() => {
					const node = document.createElement("div");
					node.textContent = "appeared later";
					document.body.append(node);
				}, 100);
			});
			await tab.waitForText("appeared later", { timeout: 10_000 });
			return true`),
		).toBe(true);
		const mismatch = (await run(`await page.evaluate(() => {
			document.querySelector("#empty").textContent = "prefix exact scoped text suffix";
			const outside = document.createElement("div");
			outside.textContent = "exact scoped text";
			document.body.append(outside);
		});
		try {
			await tab.waitForText("exact scoped text", { selector: "#empty", exact: true, timeout: 150 });
			return null;
		} catch (error) {
			return { name: error.name, message: error.message };
		}`)) as { name: string; message: string } | null;
		expect(mismatch?.name).toBe("ToolError");
		expect(mismatch?.message).toContain("tab.waitForText");
		expect(
			await run(`await page.evaluate(() => {
				setTimeout(() => { document.querySelector("#empty").textContent = "exact scoped text"; }, 100);
			});
			await tab.waitForText("exact scoped text", { selector: "#empty", exact: true, timeout: 10_000 });
			return true`),
		).toBe(true);
	}, 60_000);

	it("waits for a RegExp, or for a string in any case unless exact", async () => {
		// A cell's RegExp crosses the bridge in the prelude's encoding.
		await call("waitForText", [{ __omp_re: { source: "^hello\\s+WORLD$", flags: "i" } }, { selector: "#copy" }]);
		await call("waitForText", ["hello WORLD", { timeout: 10_000 }]);
		const exact = call("waitForText", ["hello WORLD", { selector: "#copy", exact: true, timeout: 150 }]);
		expect(await rejectionOf(exact)).toMatchObject({ message: expect.stringContaining("timed out") });
	}, 60_000);

	it("makes non-native Tern waitForText match case-insensitively unless exact is set", async () => {
		const daemon = await startFakeDaemon(async op => {
			if (op.op !== "eval") return { ok: {} };
			try {
				const source = String(op.function);
				const args = Array.isArray(op.args) ? op.args : [];
				const { value } = browserValue<{ value: unknown }>(
					await main.run(
						`return { value: await tab.evaluate((source, args) => (0, eval)("(" + source + ")")(...args), ${JSON.stringify(source)}, ${JSON.stringify(args)}) };`,
					),
				);
				return { ok: { value } };
			} catch (error) {
				return { error: { kind: "js", message: errorMessage(error) } };
			}
		});
		const client = new TernSocketClient({ socketPath: daemon.socketPath });
		try {
			await main.run(`await tab.evaluate(() => {
				delete globalThis.__ompTernKit;
				const heading = document.createElement("div");
				heading.id = "tern-heading-upper";
				heading.textContent = "EXAMPLE HEADING";
				document.body.append(heading);
				const greek = document.createElement("div");
				greek.id = "tern-greek";
				greek.textContent = "ΚΟΣΜΟΣ";
				document.body.append(greek);
				const micro = document.createElement("div");
				micro.id = "tern-micro";
				micro.textContent = "µ";
				document.body.append(micro);
				const meta = document.createElement("div");
				meta.id = "tern-meta";
				meta.textContent = "a+b";
				document.body.append(meta);
			});`);
			await client.connect();
			const ternTab = new TernTab({ client, block: 7, name: "main", viewport: { width: 800, height: 600 } });
			await ternTab.waitForText("Example Heading", { timeout: 2_000 });
			await ternTab.waitForText("Example Heading", { selector: "#tern-heading-upper", timeout: 2_000 });
			await ternTab.waitForText("ΚΟΣ", { timeout: 2_000 });
			await ternTab.waitForText("ΚΟΣ", { selector: "#tern-greek", timeout: 2_000 });
			await ternTab.waitForText("Μ", { timeout: 2_000 });
			await ternTab.waitForText("Μ", { selector: "#tern-micro", timeout: 2_000 });
			await ternTab.waitForText("a+b", { selector: "#tern-meta", timeout: 2_000 });
			await expect(
				ternTab.waitForText("Example Heading", { selector: "#tern-heading-upper", exact: true, timeout: 150 }),
			).rejects.toThrow("tab.waitForText");
			await ternTab.waitForText("EXAMPLE HEADING", {
				selector: "#tern-heading-upper",
				exact: true,
				timeout: 2_000,
			});
		} finally {
			client.close();
			await daemon.close();
			await main.run(`await tab.evaluate(() => {
				document.querySelector("#tern-heading-upper")?.remove();
				document.querySelector("#tern-greek")?.remove();
				document.querySelector("#tern-micro")?.remove();
				document.querySelector("#tern-meta")?.remove();
				delete globalThis.__ompTernKit;
			});`);
		}
	});

	it("waits for a string shown in an open shadow root, not for one hidden there or broken up by a slot or component", async () => {
		await run(`await page.evaluate(() => {
			const attach = (parent, html) => {
				const host = document.createElement("div");
				host.attachShadow({ mode: "open" }).innerHTML = html;
				parent.append(host);
				return host;
			};
			const form = document.createElement("form");
			form.id = "order";
			form.innerHTML = '<input name="nodeType"><input name="shadowRoot">';
			document.body.append(form);
			const outer = attach(form, "<p>Payment <slot></slot>successful</p><p>Refund <i></i>sent</p>");
			outer.append("not ");
			attach(outer.shadowRoot.querySelector("i"), "<b>never </b>");
			attach(
				outer.shadowRoot,
				\`<p>Arrives Friday</p><p hidden>Return label</p>
				<details><summary>More</summary><b>Customs fee</b></details>\`,
			);
			// Deep enough to run a recursive walk out of stack.
			let deep = outer.shadowRoot;
			for (let depth = 0; depth < 10_000; depth++) {
				const wrapper = document.createElement("div");
				wrapper.style.display = "contents";
				deep.append(wrapper);
				deep = wrapper;
			}
		}); return null`);
		// cmux runs the same page script over its socket; answer it from this page.
		const client = new CmuxSocketClient({ socketPath: "/tmp/unused-shadow-text.sock" });
		spyOn(client, "request").mockImplementation(async (_method, params) => ({
			value: await call("evaluate", [params?.script]),
		}));
		const cmux = new CmuxTab({ client, surfaceId: "shadow-text" });
		// Two shadow roots deep.
		expect(await run(`await tab.waitForText("arrives friday", { selector: "#order" }); return true`)).toBe(true);
		await cmux.waitForText("arrives friday");
		// A slot and a component each show a word in the middle of the first two; the next two are hidden. The pattern
		// asks for a page without "Hello", which one element of a component alone would satisfy.
		const absent = ['"Payment successful"', '"Refund sent"', '"Return label"', '"Customs fee"', "/^(?!.*Hello)/s"];
		const outcomes = await run(`const outcomes = [];
			for (const text of [${absent.join()}]) {
				outcomes.push(await tab.waitForText(text, { timeout: 200 }).then(() => "found", error => error.message));
			}
			return outcomes`);
		expect(outcomes).toEqual(absent.map(text => expect.stringContaining(`tab.waitForText(${text}) timed out`)));
		// In cmux the script shares the page's globals; one that replaces a DOM class costs the shadow read, not the wait.
		await call("evaluate", ["window.Node = {}; 0"]);
		expect(await rejectionOf(cmux.waitForText("Payment successful", { timeout: 200 }))).toMatchObject({
			message: 'tab.waitForText("Payment successful") timed out after 200ms',
		});
	}, 60_000);
});
