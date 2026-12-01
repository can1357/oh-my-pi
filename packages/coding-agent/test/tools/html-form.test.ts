import { expect, it } from "bun:test";
import { cardQuestion, formAnswers } from "../../src/tools/html-form/data";
import { parseHtmlForm } from "../../src/tools/html-form/parse";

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
