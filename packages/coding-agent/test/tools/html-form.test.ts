import { describe, expect, it } from "bun:test";
import { cardQuestion, fieldQuestions, formAnswers } from "../../src/tools/html-form/data";
import { type HtmlForm, parseHtmlForm, spansText } from "../../src/tools/html-form/parse";

const DECK = `<form>
  <p>Which findings should I fix?</p>
  <booldeck yes="Fix" no="Ignore">
    <card name="n_plus_one">
      <pre class="mermaid">graph LR; orders-->q1</pre>
      <p>N+1 queries in /orders</p>
      <ul><li>12 queries per page</li></ul>
      <label><input type="checkbox" name="stray" value="x"> not a field</label>
    </card>
    <card name="badge" yes="Ship it"><img src="shots/badge.png" alt="Badge after logout"></card>
  </booldeck>
  <p>Skip what you are unsure about.</p>
</form>`;

it("parses booldeck cards with side labels, questions, and verdicts, leaving the surrounding text as context", () => {
	const form = parseHtmlForm(DECK);
	expect(form.fields).toEqual([]);
	expect(form.cards.map(card => [card.name, card.yes, card.no])).toEqual([
		["n_plus_one", "Fix", "Ignore"],
		["badge", "Ship it", "Ignore"],
	]);
	const [fix, badge] = form.cards;
	expect(fix!.blocks.map(block => block.kind)).toEqual(["mermaid", "text", "list"]);
	expect(fix!.blocks[0]).toEqual({ kind: "mermaid", source: "graph LR; orders-->q1" });
	expect(form.sections.flatMap(section => section.blocks.map(block => block.kind))).toEqual(["text", "text"]);
	// A card is asked by its first text, else its picture's alt.
	expect([cardQuestion(fix!), cardQuestion(badge!)]).toEqual(["N+1 queries in /orders", "Badge after logout"]);
	// Verdicts show as their side labels; a skipped card as no answer.
	expect(formAnswers(form, { n_plus_one: false, badge: true }).map(answer => answer.answer)).toEqual([
		"Ignore",
		"Ship it",
	]);
	expect(formAnswers(form, { badge: false }).map(answer => answer.answer)).toEqual(["", "Ignore"]);
});

it("gives a <mark> inside <strong> its own style", () => {
	const html = `<form><p>a <strong>b <mark>c</mark></strong> d</p></form>`;
	expect(parseHtmlForm(html).sections[0]!.blocks[0]).toMatchObject({
		spans: [{ text: "a " }, { text: "b ", style: "strong" }, { text: "c", style: "mark" }, { text: " d" }],
	});
});

describe("html form table options", () => {
	it("labels options listed one per table row by their row, not by the shared column header", () => {
		const form = parseHtmlForm(`<form><p>Which approach?</p><table>
			<tr><th>Pick</th><th>Approach</th><th>Cost</th></tr>
			<tr><td><input type="radio" name="approach" value="rewrite" checked></td><td>Rewrite the cache</td><td>2 days</td></tr>
			<tr><td><input type="radio" name="approach" value="ttl"></td><td>Patch the TTL</td><td>1 hour</td></tr>
		</table></form>`);
		const field = form.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => [option.value, spansText(option.label)])).toEqual([
			["rewrite", "Rewrite the cache · 2 days"],
			["ttl", "Patch the TTL · 1 hour"],
		]);
		expect(fieldQuestions(form).get(field)).toBe("Which approach?");
		expect(
			form.sections.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
			),
		).toEqual(["Which approach?"]);
	});

	it("labels checkbox columns by row and captions each column group by its header", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><th>Test</th><th>Fix</th><th>Skip</th></tr>
			<tr><td>session refresh</td><td><input type="checkbox" name="fix" value="t1"></td><td><input type="checkbox" name="skip" value="t1"></td></tr>
			<tr><td>login redirect</td><td><input type="checkbox" name="fix" value="t2"></td><td><input type="checkbox" name="skip" value="t2"></td></tr>
		</table></form>`);
		const questions = fieldQuestions(form);
		expect(
			form.fields.map(field => [
				questions.get(field),
				field.kind === "choice" && field.options.map(option => [option.value, spansText(option.label)]),
			]),
		).toEqual([
			[
				"Fix",
				[
					["t1", "session refresh"],
					["t2", "login redirect"],
				],
			],
			[
				"Skip",
				[
					["t1", "session refresh"],
					["t2", "login redirect"],
				],
			],
		]);
		expect(form.sections.flatMap(section => section.blocks.map(block => block.kind))).toEqual([
			"text",
			"field",
			"text",
			"field",
		]);
	});

	it("keeps a row option's own label ahead of its row's other cells, and labels by row without a header row", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><td><label><input type="radio" name="a" value="1"> Rewrite</label></td><td>2 days</td></tr>
			<tr><td><label><input type="radio" name="a" value="2"> Patch</label></td><td>1 hour</td></tr>
		</table><table>
			<tr><td><input type="radio" name="b" value="1"></td><td>Rewrite</td></tr>
			<tr><td><input type="radio" name="b" value="2"></td><td>Patch</td></tr>
		</table></form>`);
		expect(
			form.fields.map(field => field.kind === "choice" && field.options.map(option => spansText(option.label))),
		).toEqual([
			["Rewrite · 2 days", "Patch · 1 hour"],
			["Rewrite", "Patch"],
		]);
		expect(form.sections.flatMap(section => section.blocks.map(block => block.kind))).toEqual(["field", "field"]);
	});

	it("keeps a row option's own label ahead of its row's text even when that text contains it", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><td><label><input type="radio" name="c" value="a"> A</label></td><td>Add a cache</td></tr>
			<tr><td><input type="radio" name="c" value="b" aria-label="B"></td><td>Bump the TTL</td></tr>
		</table></form>`);
		const field = form.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"A · Add a cache",
			"B · Bump the TTL",
		]);
	});

	it("keeps the matrix rules for a group when one of its rows has no text of its own, such as a row beside a rowspan question cell", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><td rowspan="2">Which db?</td><td><label><input type="radio" name="db" value="pg"> Postgres</label></td></tr>
			<tr><td><label><input type="radio" name="db" value="my"> MySQL</label></td></tr>
		</table></form>`);
		const field = form.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"Postgres",
			"MySQL",
		]);
		expect(fieldQuestions(form).get(field)).toBe("Which db?");
		expect(
			form.sections.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
			),
		).toEqual(["Which db?"]);
	});

	it("asks a rowspan cell's text as the question of the row options beside it, in any column", () => {
		for (const [pick, ask, kind] of [
			[0, 1, 2],
			[1, 0, 2],
			[2, 1, 0],
		]) {
			const order = (cells: string[]) => [pick, ask, kind].map(at => cells[at!]).join("");
			const form = parseHtmlForm(`<form><table>
				<tr>${order(["<th>Pick</th>", "<th>Q</th>", "<th>Kind</th>"])}</tr>
				<tr>${order(["<td><input type=radio name=db value=pg></td>", "<td rowspan=2>Which database?</td>", "<td>Relational</td>"])}</tr>
				<tr>${order(["<td><input type=radio name=db value=sqlite></td>", "", "<td>Embedded</td>"])}</tr>
			</table></form>`);
			const field = form.fields[0]!;
			expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
				"Relational",
				"Embedded",
			]);
			expect(fieldQuestions(form).get(field)).toBe("Which database?");
		}
		// A spanning cell is not text of the row it starts in, so that row's option keeps its column header, as on main.
		const form = parseHtmlForm(`<form><table>
			<tr><th>Pick</th><th>Q</th><th>Kind</th></tr>
			<tr><td><input type=radio name=db value=pg></td><td rowspan=3>Which database?</td><td></td></tr>
			<tr><td><input type=radio name=db value=sqlite></td><td>Embedded</td></tr>
			<tr><td><input type=radio name=db value=duck></td><td>In-process</td></tr>
		</table></form>`);
		const field = form.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"Pick",
			"Embedded",
			"In-process",
		]);
		expect(fieldQuestions(form).get(field)).toBe("Which database?");
	});

	it("labels row options by their rows when one row has no text cell, labeling that row's option by the text beside its other control, else its header", () => {
		const form = parseHtmlForm(`<form><p>Which?</p><table>
			<tr><th>Pick</th><th>Approach</th></tr>
			<tr><td><input type=radio name=a value=r></td><td>Rewrite</td></tr>
			<tr><td><input type=radio name=a value=p></td><td>Patch</td></tr>
			<tr><td><input type=radio name=a value=o></td><td>Other: <input type=text name=other></td></tr>
		</table></form>`);
		const [field, other] = form.fields;
		expect(field!.kind === "choice" && field!.options.map(option => [option.value, spansText(option.label)])).toEqual(
			[
				["r", "Rewrite"],
				["p", "Patch"],
				["o", "Other:"],
			],
		);
		expect(fieldQuestions(form).get(field!)).toBe("Which?");
		expect(spansText(other!.label)).toBe("Other:");
		expect(
			form.sections.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
			),
		).toEqual(["Which?"]);
		// A row with no text anywhere keeps its column header, as on main.
		const bare = parseHtmlForm(`<form><p>Which?</p><table>
			<tr><th>Pick</th><th>Approach</th></tr>
			<tr><td><input type=radio name=a value=r></td><td>Rewrite</td></tr>
			<tr><td><input type=radio name=a value=p></td><td>Patch</td></tr>
			<tr><td><input type=radio name=a value=n></td></tr>
		</table></form>`);
		const choice = bare.fields[0]!;
		expect(choice.kind === "choice" && choice.options.map(option => spansText(option.label))).toEqual([
			"Rewrite",
			"Patch",
			"Pick",
		]);
	});

	it("labels a row option by its aria-label or <label for> ahead of its row's text, without repeating one the row already shows", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><td><input type="radio" name="r" value="1" aria-label="Rewrite"></td><td>2 days</td></tr>
			<tr><td><input type="radio" name="r" value="2" id="r-patch"></td><td>1 hour</td></tr>
			<tr><td><input type="radio" name="r" value="3" id="r-revert"></td><td><label for="r-revert">Revert</label></td></tr>
		</table><label for="r-patch">Patch</label></form>`);
		const field = form.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"Rewrite · 2 days",
			"Patch · 1 hour",
			"Revert",
		]);
	});

	it("keeps column-header labels for a group side by side in a row and for a one-row toggle", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><th>Feature</th><th>Linux</th><th>Mac</th><th>Notify</th></tr>
			<tr><td>sync</td><td><input type="checkbox" name="on" value="sync-linux"></td><td><input type="checkbox" name="on" value="sync-mac"></td><td><input type="checkbox" name="notify_sync"></td></tr>
			<tr><td>backup</td><td><input type="checkbox" name="on" value="backup-linux"></td><td><input type="checkbox" name="on" value="backup-mac"></td><td><input type="checkbox" name="notify_backup"></td></tr>
		</table></form>`);
		expect(
			form.fields.map(field => field.kind === "choice" && field.options.map(option => spansText(option.label))),
		).toEqual([["Linux", "Mac", "Linux", "Mac"], ["Notify"], ["Notify"]]);
		expect(
			form.sections.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
			),
		).toEqual(["sync", "backup"]);
	});

	it("labels a row option beside another control by its own label, else its row, which still shows as a line", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><th>Pick</th><th>Approach</th><th>Note</th></tr>
			<tr><td><input type="radio" name="approach" value="rewrite"></td><td>Rewrite</td><td><input type="text" name="note_rewrite"></td></tr>
			<tr><td><input type="radio" name="approach" value="patch" aria-label="Patch the TTL"></td><td>Patch</td><td><input type="text" name="note_patch"></td></tr>
			<tr><td><label><input type="radio" name="approach" value="revert"> Revert it</label></td><td>Revert</td><td><input type="text" name="note_revert"></td></tr>
		</table></form>`);
		const field = form.fields.find(candidate => candidate.name === "approach")!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"Rewrite",
			"Patch the TTL",
			"Revert it",
		]);
		expect(
			form.sections.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
			),
		).toEqual(["Rewrite", "Patch", "Revert"]);
	});

	it("captions a lone option column by its header only when no text or legend before the table asks the question", () => {
		const rows = `<tr><th>Fix</th><th>Test</th></tr>
			<tr><td><input type="checkbox" name="tests" value="t1"></td><td>session refresh</td></tr>
			<tr><td><input type="checkbox" name="tests" value="t2"></td><td>login redirect</td></tr>`;
		const bare = parseHtmlForm(`<form><table>${rows}</table></form>`);
		expect(fieldQuestions(bare).get(bare.fields[0]!)).toBe("Fix");
		const titled = parseHtmlForm(
			`<form><fieldset><legend>Which tests?</legend><table>${rows}</table></fieldset></form>`,
		);
		expect(fieldQuestions(titled).get(titled.fields[0]!)).toBe("Which tests?");
		expect(titled.sections.flatMap(section => section.blocks.map(block => block.kind))).toEqual(["field"]);
	});

	it("labels row options by row when each row also holds a hidden input or a button, which add no field", () => {
		const rows = `<tr><th>Pick</th><th>Approach</th></tr>
			<tr><td><input type="hidden" name="row" value="1"><input type="radio" name="approach" value="rewrite"></td><td>Rewrite the cache</td></tr>
			<tr><td><input type="hidden" name="row" value="2"><input type="radio" name="approach" value="ttl"><input type="button" value="Details"></td><td>Patch the TTL</td></tr>`;
		const texts = (form: HtmlForm) =>
			form.sections.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : [])),
			);
		const asked = parseHtmlForm(`<form><p>Which approach?</p><table>${rows}</table></form>`);
		const field = asked.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"Rewrite the cache",
			"Patch the TTL",
		]);
		expect(asked.hidden).toEqual([
			["row", "1"],
			["row", "2"],
		]);
		expect(texts(asked)).toEqual(["Which approach?"]);
		// Without a question before the table, the header captions the group once, not once more for the hidden input.
		const bare = parseHtmlForm(`<form><table>${rows}</table></form>`);
		expect(texts(bare)).toEqual(["Pick"]);
		expect(fieldQuestions(bare).get(bare.fields[0]!)).toBe("Pick");
	});

	it("captions a row option group by its header when its first row has no text of its own", () => {
		const form = parseHtmlForm(`<form><table>
			<tr><th>Fix</th><th>Test</th></tr>
			<tr><td><input type="checkbox" name="tests" value="all"></td><td></td></tr>
			<tr><td><input type="checkbox" name="tests" value="t1"></td><td>session refresh</td></tr>
			<tr><td><input type="checkbox" name="tests" value="t2"></td><td>login redirect</td></tr>
		</table></form>`);
		const field = form.fields[0]!;
		expect(field.kind === "choice" && field.options.map(option => spansText(option.label))).toEqual([
			"Fix",
			"session refresh",
			"login redirect",
		]);
		expect(fieldQuestions(form).get(field)).toBe("Fix");
		expect(form.sections.flatMap(section => section.blocks.map(block => block.kind))).toEqual(["text", "field"]);
	});

	it("keeps a card's table rows as text, since a card drops their options", () => {
		const form = parseHtmlForm(`<form><booldeck><card name="ship"><p>Ship it?</p><table>
			<tr><th>Test</th><th>Fix</th><th>Skip</th></tr>
			<tr><td>session refresh</td><td><input type="checkbox" name="fix" value="t1"></td><td><input type="checkbox" name="skip" value="t1"></td></tr>
			<tr><td>login redirect</td><td><input type="checkbox" name="fix" value="t2"></td><td><input type="checkbox" name="skip" value="t2"></td></tr>
		</table></card></booldeck></form>`);
		expect(form.cards[0]!.blocks.flatMap(block => (block.kind === "text" ? [spansText(block.spans)] : []))).toEqual([
			"Ship it?",
			"session refresh",
			"login redirect",
		]);
	});
});
