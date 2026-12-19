// Entry an RPC host bundles for Node: one title check and one form answer, printed as JSON.
import { isLowSignalTitleInput } from "@oh-my-pi/pi-coding-agent/tiny/text";
import { formAnswers } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";

const form = parseHtmlForm(
	'<form><p>Which approach?</p><label><input type="radio" name="pick" value="a"> Option\n  A</label></form>',
);
console.log(
	JSON.stringify({
		// Low-signal only once the escapes are stripped, so it fails if the Bun.stripANSI replacement does nothing.
		greeting: isLowSignalTitleInput("\u001b[31mhi\u001b[0m"),
		task: isLowSignalTitleInput("fix the login redirect"),
		answers: formAnswers(form, { pick: "a" }).map(answer => answer.answer),
	}),
);
