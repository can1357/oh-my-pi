import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearCache as clearFsCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import {
	expandAtImports,
	MAX_AT_IMPORT_DEPTH,
	MAX_AT_IMPORT_EXPANSIONS,
} from "@oh-my-pi/pi-coding-agent/discovery/at-imports";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("expandAtImports", () => {
	let tmp: TempDir;

	beforeEach(async () => {
		tmp = TempDir.createSync("@omp-at-import-");
		await writeFiles(tmp.path(), {
			"AGENTS.md": "ALWAYS use uppercase letters.",
			"rules/no-push.md": "NEVER push.",
			"rules/plain.md": "PLAIN-OK",
			"rules/my rule.md": "SPACED-OK",
			"rules/other.md": "OTHER-OK",
			"b.md": "B then @c.md\n",
			"c.md": "LEAF.",
			"loop-a.md": "A: @loop-b.md\n",
			"loop-b.md": "B: @loop-a.md\n",
			"shared.md": "SHARED CONTENT\n",
			"left.md": "LEFT: @shared.md\n",
			"right.md": "RIGHT: @shared.md\n",
			"guide.md": "INLINED",
			"home/prefs.md": "use 2 spaces",
		});
	});

	afterEach(async () => {
		clearFsCache();
		await tmp.remove();
	});

	// [input, expected output (defaults to input), importing file]
	test.each<[string, string?, string?]>([
		// #2111: CLAUDE.md whose whole body is `@AGENTS.md` inlines the entire file.
		["@AGENTS.md\n", "ALWAYS use uppercase letters.\n", "CLAUDE.md"],
		// Relative paths resolve against the importing file's directory, not cwd.
		["Rule: @./no-push.md\n", "Rule: NEVER push.\n", "rules/AGENTS.md"],
		// Backslash-escaped spaces are part of the path; unescaped whitespace ends it.
		["@rules/plain.md and @rules/my\\ rule.md then @rules/other.md\n", "PLAIN-OK and SPACED-OK then OTHER-OK\n"],
		// `~/path` resolves against the home override.
		["See @~/prefs.md.\n", "See use 2 spaces.\n"],
		// Imports nest recursively.
		["A then @b.md\n", "A then B then LEAF.\n\n"],
		// A cycle back to an ancestor keeps its literal token.
		["A: @loop-b.md\n", "A: B: @loop-a.md\n\n", "loop-a.md"],
		// A repeated include is not a cycle, in one document or through two files.
		["A\n@shared.md\nB\n@shared.md\n", "A\nSHARED CONTENT\n\nB\nSHARED CONTENT\n\n"],
		["@left.md\n@right.md\n", "LEFT: SHARED CONTENT\n\n\nRIGHT: SHARED CONTENT\n\n\n"],
		// Missing files and mid-token `@` (emails, SSH URLs) are left untouched.
		["See @./does-not-exist.md and @./does-not\\ exist.md\n"],
		["Ping me at me@example.com or use git@github.com:foo/bar.git for clones.\n"],
		// Fenced blocks and inline code spans are opaque; trailing sentence punctuation is not path.
		["```bash\necho @./guide.md\n```\nAlso see @./guide.md.", "```bash\necho @./guide.md\n```\nAlso see INLINED."],
		["`npm i @./guide.md` or @./guide.md, ok\n", "`npm i @./guide.md` or INLINED, ok\n"],
	])("expands %p", async (input, expected = input, source = "AGENTS.md") => {
		expect(await expandAtImports(input, tmp.join(source), { home: tmp.join("home") })).toBe(expected);
	});

	test("caps recursion at MAX_AT_IMPORT_DEPTH hops", async () => {
		// The file at depth MAX is inlined verbatim, so its own import token survives.
		const total = MAX_AT_IMPORT_DEPTH + 2;
		const files: Record<string, string> = {};
		for (let i = 0; i < total; i++) {
			files[`step${i}.md`] = i === total - 1 ? "TERMINAL\n" : `step-${i} -> @step${i + 1}.md\n`;
		}
		await writeFiles(tmp.path(), files);

		const expanded = await expandAtImports(files["step0.md"], tmp.join("step0.md"));

		expect(expanded).toContain(`@step${MAX_AT_IMPORT_DEPTH + 1}.md`);
		expect(expanded).not.toContain("TERMINAL");
	});

	test("caps total repeated include expansions", async () => {
		const input = Array.from({ length: MAX_AT_IMPORT_EXPANSIONS + 20 }, () => "@c.md").join("\n");

		const expanded = await expandAtImports(input, tmp.join("root.md"));

		expect(expanded.split("LEAF").length - 1).toBe(MAX_AT_IMPORT_EXPANSIONS);
		expect(expanded).toContain("@c.md");
	});

	test("caps nested fan-out with one shared budget", async () => {
		// Each level includes the next four times; a per-level budget reset would emit 4^5 leaves.
		const fanOut = 4;
		const files: Record<string, string> = { [`f${MAX_AT_IMPORT_DEPTH + 1}.md`]: "LEAF\n" };
		for (let level = 1; level <= MAX_AT_IMPORT_DEPTH; level++) {
			files[`f${level}.md`] = Array.from({ length: fanOut }, () => `@f${level + 1}.md`).join("\n");
		}
		await writeFiles(tmp.path(), files);

		const expanded = await expandAtImports(files["f1.md"], tmp.join("f1.md"));
		const leaves = expanded.split("LEAF").length - 1;

		expect(leaves).toBeLessThanOrEqual(MAX_AT_IMPORT_EXPANSIONS);
		expect(leaves).toBeLessThan(fanOut ** MAX_AT_IMPORT_DEPTH);
		expect(expanded).toContain("@f");
	});
});
