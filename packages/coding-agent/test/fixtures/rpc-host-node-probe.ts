// Entry an RPC host bundles for Node: one title check and one form answer, printed as JSON.
import { isLowSignalTitleInput } from "../../src/tiny/text";
import { formAnswers } from "../../src/tools/html-form/data";
import { parseHtmlForm } from "../../src/tools/html-form/parse";

const form = parseHtmlForm(
	'<form><p>Which approach?</p><label><input type="radio" name="pick" value="a"> Option\n  A</label></form>',
);
console.log(
	JSON.stringify({
		greeting: isLowSignalTitleInput("hi"),
		task: isLowSignalTitleInput("\u001b[31mfix the login redirect\u001b[0m"),
		answers: formAnswers(form, { pick: "a" }).map(answer => answer.answer),
	}),
);
