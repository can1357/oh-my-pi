import { describe, expect, test } from "bun:test";
import { validateRewrite } from "./rewrite-changelog";

const ISSUE = "[#12](https://github.com/can1357/oh-my-pi/issues/12)";
const PR = "[#34](https://github.com/can1357/oh-my-pi/pull/34) by [@dev](https://github.com/dev)";

const entries = [
	{ index: 1, category: "Fixed", text: `Fixed sed \`n\` restarting the script (${ISSUE})` },
	{ index: 2, category: "Fixed", text: `Fixed sed \`-i\` merging files (${PR})` },
	{ index: 3, category: "Fixed", text: `Fixed a crash in the new picker (${ISSUE})` },
];

function rewrite(text: string, sources: number[]): string[] {
	const [section] = validateRewrite({ sections: [{ category: "Fixed", items: [{ text, sources }] }] }, entries);
	return section?.items ?? [];
}

describe("validateRewrite references", () => {
	test("appends every source's issue link and contributor credit once, in source order", () => {
		expect(rewrite("Fixed sed `n` and `-i`", [1, 2, 3])).toEqual([`Fixed sed \`n\` and \`-i\` (${ISSUE}, ${PR})`]);
	});

	test("replaces references the model wrote itself with those of its sources", () => {
		const stray = "[#99](https://github.com/can1357/oh-my-pi/issues/99)";
		expect(rewrite(`Fixed sed \`-i\` (${stray})`, [2])).toEqual([`Fixed sed \`-i\` (${PR})`]);
	});

	test("puts the references inside a final period", () => {
		expect(rewrite("Fixed sed `n`.", [1])).toEqual([`Fixed sed \`n\` (${ISSUE}).`]);
	});

	test("keeps ordinary parentheses and adds nothing for unreferenced sources", () => {
		expect(rewrite("Fixed `run()` exiting early", [])).toEqual(["Fixed `run()` exiting early"]);
	});
});
