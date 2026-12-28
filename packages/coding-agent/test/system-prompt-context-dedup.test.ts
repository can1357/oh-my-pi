import { expect, it } from "bun:test";
import { dedupeContainedContextFiles } from "@oh-my-pi/pi-coding-agent/system-prompt";

const USER = "/home/user/.config/AGENTS.md";
const PROJECT = "/project/AGENTS.md";
const BOTH = [USER, PROJECT];

// Rows: name, user (depth 5) content, project (depth 0) content, kept paths, project listed first, user without depth.
it.each<[string, string, string, string[], boolean?, boolean?]>([
	["byte-identical files keep the more authoritative", "One.\n\nTwo.", "One.\n\nTwo.", [PROJECT]],
	["a contiguous run of paragraphs is contained", "A.\n\nB.\n\nC.", "A.\n\nB.\n\nC.\n\nProject-specific.", [PROJECT]],
	["interleaved paragraphs are not contained", "First.\n\nSecond.", "First.\n\nInterleaved.\n\nSecond.", BOTH],
	["containment is exact, not fuzzy", "Use tabs.\n\nNever commit.", "Use spaces.\n\nNever commit to main.", BOTH],
	["empty content has no blocks and is never matched", "", "Real content.", BOTH],
	["paragraph whitespace is trimmed before comparing", "  One.  \n\n  Two.  ", "One.\n\nTwo.\n\nThree.", [PROJECT]],
	// A fenced occurrence is an example, not an instruction.
	[
		"text inside a fenced code block is not an instruction",
		"Never delete data.",
		"Bad:\n\n```\nNever delete data.\n```",
		BOTH,
	],
	// Authority follows depth, not input order: the closer file survives though a farther one contains it.
	["a closer file with fewer paragraphs survives", "Shared rule.\n\nFar-only rule.", "Shared rule.", BOTH, true],
	[
		"a file without depth is less authoritative than project files",
		"Shared.\n\nUser-only.",
		"Shared.",
		BOTH,
		true,
		true,
	],
])("dedupeContainedContextFiles: %s", (...[, user, project, kept, projectFirst, noUserDepth]) => {
	const userFile = { path: USER, content: user, depth: noUserDepth ? undefined : 5 };
	const projectFile = { path: PROJECT, content: project, depth: 0 };
	const files = projectFirst ? [projectFile, userFile] : [userFile, projectFile];
	expect(dedupeContainedContextFiles(files).map(file => file.path)).toEqual(kept);
});

it("dedupeContainedContextFiles keeps all unrelated files and only the top of a transitive chain", () => {
	const paths = (contents: string[]) =>
		dedupeContainedContextFiles(contents.map((content, i) => ({ path: `/l${i}`, content, depth: 10 - i }))).map(
			file => file.path,
		);
	expect(paths(["Alpha.\n\nBeta.", "Gamma.\n\nDelta.", "Epsilon.\n\nZeta."])).toEqual(["/l0", "/l1", "/l2"]);
	expect(paths(["One.\n\nTwo.", "One.\n\nTwo.\n\nThree.", "One.\n\nTwo.\n\nThree.\n\nFour."])).toEqual(["/l2"]);
});
