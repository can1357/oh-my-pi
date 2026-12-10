import { describe, expect, it } from "bun:test";
import { extractReadableFromHtml } from "@oh-my-pi/pi-coding-agent/tools/browser";

describe("browser readable extraction", () => {
	it.each([
		["markdown", "article", "Docs", "Responses API", "Stores output only when you opt in."],
		["text", "main data-pagefind-body", "Reference", "Apps SDK", "Build once, run in many places."],
	] as const)("extracts %s from %s", async (format, tag, title, heading, body) => {
		const html = `<!doctype html><title>${title}</title><nav>Navigation</nav><${tag}><h1>${heading}</h1><p>${body}</p></${tag.split(" ", 1)[0]}>`;
		const result = await extractReadableFromHtml(html, "https://example.com/", format);
		expect(result?.title).toBe(title);
		expect(result?.[format]).toContain(heading);
		expect(result?.[format]).toContain(body);
	});

	const signInPage = (bodyAttributes = "") =>
		`<!doctype html><html><head><title>Sign in</title></head><body${bodyAttributes}><h1>Sign in</h1><form style="--display: none"><label>Email <input name="email"></label><label>Password <input type="password"></label><p hidden>Wrong password.</p><div style="color: red; display: none !important">Locked.</div><details><summary>Trouble?</summary>Reset it.</details><iframe>Fallback warning</iframe><button>Sign in</button></form><script type="application/json">{"state":"ready"}</script></body></html>`;

	it.each(["text", "markdown"] as const)(
		"falls back to the shown page %s when Readability finds no article",
		async format => {
			const result = await extractReadableFromHtml(signInPage(), "https://example.com/login", format);
			const content = result?.[format];
			expect(result?.title).toBe("Sign in");
			if (format === "markdown") {
				expect(content?.trim()).toBe("# Sign in\n\nEmail Password\n\n**Trouble?**\n\nSign in");
			} else {
				expect(content).toMatch(/Sign in[\s\S]*Email[\s\S]*Password[\s\S]*Trouble\?[\s\S]*Sign in/);
				expect(content).not.toMatch(/Wrong password|Locked|Reset it|Fallback warning|ready/);
			}
		},
	);

	it("finds no content when Readability finds no article in a hidden body", async () => {
		expect(await extractReadableFromHtml(signInPage(" hidden"), "https://example.com/login", "text")).toBeNull();
	});

	const hiddenParts = `<details><summary>More</summary><p>Closed details body.</p></details><div hidden>Hidden attribute.</div><div style="color: red; display: none !important">Display none.</div><div style="visibility:hidden">Visibility hidden.</div><div aria-hidden="true">Aria hidden.</div>`;
	const prose = (n: number) =>
		`<p>Paragraph ${n} explains the fare rules in enough words that Readability scores this block as article prose rather than page chrome.</p>`;
	const hiddenLeaks = ["Closed details body", "Hidden attribute", "Display none", "Visibility hidden", "Aria hidden"];

	it("does not discard the only inline code when a high-coverage article omits it", async () => {
		const article = `<article><h1>Fares</h1>${Array.from({ length: 10 }, (_, index) => prose(index)).join("")}</article>`;
		const page = (aside: string) =>
			`<!doctype html><html><head><title>Fares</title></head><body>${article}<aside class="sidebar">${aside}</aside></body></html>`;
		const url = "https://example.com/fares";
		const html = page("<p>Use <code>farectl</code> to check.</p>");
		expect((await extractReadableFromHtml(html, url, "markdown"))?.markdown).toContain("`farectl`");
		const copyControl = page("<p>Copy <code>https://example.com/fare.pdf</code></p>");
		expect((await extractReadableFromHtml(copyControl, url, "markdown"))?.markdown).not.toContain("fare.pdf");
	});

	it.each(["text", "markdown"] as const)(
		"keeps visible page content outside a low-coverage article in %s",
		async format => {
			const notices =
				"Service alerts, station accessibility, fare zones, route maps, seasonal schedules and ticket offices.";
			const html = `<article><h1>Fares</h1>${prose(1)}${prose(2)}</article><aside class="sidebar">${`<p>${notices}</p>`.repeat(4)}</aside>`;
			const result = await extractReadableFromHtml(html, "https://example.com/fares", format);
			expect(result?.[format]).toContain("Paragraph 1");
			expect(result?.[format]).toContain("station accessibility");
		},
	);

	it.each([
		["article", `<article><h1>Fares</h1>${prose(1)}${prose(2)}${hiddenParts}${prose(3)}</article>`, {}],
		["selector", `<main><h1>Fares</h1><p>Shown.</p>${hiddenParts}<p>Paragraph 3.</p></main>`, { selector: "main" }],
	] as const)("drops hidden content from %s text as from its markdown", async (_path, body, options) => {
		const html = `<!doctype html><html><head><title>Fares</title></head><body>${body}</body></html>`;
		for (const format of ["text", "markdown"] as const) {
			const content = (await extractReadableFromHtml(html, "https://example.com/", format, options))?.[format];
			expect(content).toContain("More");
			expect(content).toContain("Paragraph 3");
			for (const leak of hiddenLeaks) expect(content).not.toContain(leak);
		}
	});

	it.each(["text", "markdown"] as const)("finds no %s in a selection holding only hidden content", async format => {
		const html = `<main><p>Shown.</p><section id="panel">${hiddenParts.replace("<summary>More</summary>", "")}</section></main>`;
		expect(await extractReadableFromHtml(html, "https://example.com/", format, { selector: "#panel" })).toBeNull();
	});

	it("scopes extraction to a selector", async () => {
		const html = `<main>
			<section id="first"><h1>First</h1><p>Keep me.</p></section>
			<section id="second"><h1>Second</h1><p>Drop me.</p></section>
		</main>`;
		const result = await extractReadableFromHtml(html, "https://example.com/", "markdown", {
			selector: "#first",
		});
		expect(result?.markdown).toContain("Keep me.");
		expect(result?.markdown).not.toContain("Drop me.");
	});

	it("returns a compact heading outline", async () => {
		const html = `<main><h1>Guide</h1><p>Intro.</p><h2>Install</h2><p>Steps.</p></main>`;
		const result = await extractReadableFromHtml(html, "https://example.com/", "markdown", { outline: true });
		expect(result?.markdown).toBe("# Guide\n## Install");
	});

	it("keeps only sections selected by heading text", async () => {
		const html = `<main>
			<h1>Guide</h1><p>Overview.</p>
			<h2>Install Linux</h2><p>Use apt.</p>
			<h2>Install macOS</h2><p>Use brew.</p>
			<h2>Troubleshooting</h2><p>Read logs.</p>
		</main>`;
		const result = await extractReadableFromHtml(html, "https://example.com/", "markdown", {
			filter: "macos",
		});
		expect(result?.markdown).toContain("Install macOS");
		expect(result?.markdown).toContain("Use brew.");
		expect(result?.markdown).not.toContain("Use apt.");
		expect(result?.markdown).not.toContain("Read logs.");
	});

	it("keeps underscores inside identifiers in filtered plain text", async () => {
		const html = `<main><h2>Setup DOCX_NEEDLE_1</h2><p>Set my__var, <em>not</em> _this_ or __init__.</p><h2>Other</h2><p>no</p></main>`;
		const result = await extractReadableFromHtml(html, "https://example.com/", "text", { filter: "setup" });
		expect(result?.text).toBe("Setup DOCX_NEEDLE_1\n\nSet my__var, not _this_ or __init__.");
	});

	it("keeps block boundaries as line breaks in Readability text", async () => {
		const paragraph = (n: number) =>
			`<p>Paragraph ${n} explains the fare rules in enough words that Readability scores this block as article prose rather than page chrome.</p>`;
		const html = `<!doctype html><html><head><title>Fares</title></head><body><nav>Home</nav><article><h1>Fares</h1>${paragraph(1)}${paragraph(2)}${paragraph(3)}<ul><li>Adult</li><li>Senior</li></ul><p>Transfers are <em>free</em>.<br>Passes are not.</p><pre><code>def fare(zone):\n    if zone == 1:\n        return 2.40\n\n\nprint(fare(1))</code></pre></article></body></html>`;

		const result = await extractReadableFromHtml(html, "https://example.com/fares", "text");
		const text = result?.text ?? "";

		expect(text).toContain(`${paragraph(1).replace(/<\/?p>/g, "")}\n\nParagraph 2`);
		expect(text).toContain("Adult\nSenior");
		expect(text).toContain("Transfers are free.\nPasses are not.");
		expect(text).toContain("def fare(zone):\n    if zone == 1:\n        return 2.40\n\n\nprint(fare(1))");
	});

	it("keeps rows, cells and inline spacing in fallback text and drops scripts and styles", async () => {
		const html = `<main><style>p { color: red }</style><h1>Fares</h1><p><span>One </span> <b> way.</b></p><table><tr><th>Zone</th><th>Day</th><th>Price</th></tr><tr><td></td><td>Sat</td><td>$2.40</td></tr><tr><td>1</td><td></td><td>$2.40</td></tr></table><p>Ends here <br></p><p><br></p><p>Last</p><script>track()</script></main>`;

		const result = await extractReadableFromHtml(html, "https://example.com/", "text", { selector: "main" });

		expect(result?.text).toBe(
			"Fares\n\nOne way.\n\nZone\tDay\tPrice\n\tSat\t$2.40\n1\t\t$2.40\n\nEnds here\n\n\nLast",
		);
	});

	it("returns the text of a selected script element verbatim", async () => {
		const json = '{\n  "name": "A   B",\n  "a": 1\n}';
		const html = `<main><p>Body.</p><script type="application/ld+json">${json}</script></main>`;
		const selector = "script[type='application/ld+json']";

		const text = await extractReadableFromHtml(html, "https://example.com/", "text", { selector });
		const markdown = await extractReadableFromHtml(html, "https://example.com/", "markdown", { selector });

		expect(text?.text).toBe(json);
		expect(markdown?.markdown).toContain('"a": 1');
	});

	it("keeps code whitespace when the selector lands inside a <pre>", async () => {
		const code = "def f(x):\n    if x:\n        return 1\n\nprint(f(1))";
		const html = `<main><p>Intro.</p><pre><code class="language-python">${code}</code></pre></main>`;

		const result = await extractReadableFromHtml(html, "https://example.com/", "text", { selector: "pre code" });

		expect(result?.text).toBe(code);
	});

	it("keeps an empty corner cell so the first row's headers stay over their columns", async () => {
		const html = `<main><table><tr><th></th><th>Free</th><th>Pro</th></tr><tr><td>Seats</td><td>1</td><td>10</td></tr></table></main>`;

		const result = await extractReadableFromHtml(html, "https://example.com/", "text", { selector: "table" });

		expect(result?.text).toBe("\tFree\tPro\nSeats\t1\t10");
	});

	it("does not collapse non-breaking spaces", async () => {
		const html = `<main><p>def f():<br>&nbsp;&nbsp;&nbsp;&nbsp;return 1</p></main>`;

		const result = await extractReadableFromHtml(html, "https://example.com/", "text", { selector: "p" });

		expect(result?.text).toBe("def f():\n\u00a0\u00a0\u00a0\u00a0return 1");
	});
});
