import { expect, it } from "bun:test";
import { wordQuery } from "@oh-my-pi/pi-coding-agent/session/search-query";

it("matches text outside the full-text index as FTS5 matches indexed text", () => {
	const cases: [query: string, text: string, matches: boolean][] = [
		// Typographic punctuation separates words like its ASCII form.
		["git-commit", "Fixed Git — Commits…", true],
		["don't", "Don’t stop", true],
		// Accents fold on either side, composed or as combining marks.
		["resume", "RÉSUMÉ — draft", true],
		["resume", "re\u0301sume\u0301", true],
		["résumé", "resume the run", true],
		["kelvin", "\u212aelvin", true],
		// Every token occurs, but not at a word start, in order, or as a whole word before the last.
		["chiv", "archive", false],
		["git commit", "commit to git", true],
		["git-commit", "commit to git", false],
		["git-commit", "digit commit", false],
		["git-commit", "github commit", false],
	];
	const wrong = cases.filter(([query, text, matches]) => wordQuery(query)?.test(text) !== matches);
	expect(wrong).toEqual([]);
});
