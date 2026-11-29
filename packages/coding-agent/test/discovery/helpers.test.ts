import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { loadFilesFromDir } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { parseFrontmatter, TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("parseFrontmatter", () => {
	test.each([
		{
			name: "parses mixed complex YAML and normalizes kebab-case keys to camelCase",
			content: `---
name: complex-test
version: 1.0.0
tags:
  - prod
  - critical
thinking-level: medium
nested-field:
  inner-key: value
  created: 2024-01-01
description: |
  Multi-line description
  with formatting
---
Body content`,
			frontmatter: {
				name: "complex-test",
				version: "1.0.0",
				tags: ["prod", "critical"],
				thinkingLevel: "medium",
				nestedField: { innerKey: "value", created: "2024-01-01" },
				description: "Multi-line description\nwith formatting\n",
			},
		},
		{ name: "handles missing frontmatter", content: "Body content", frontmatter: {} },
		{ name: "handles empty frontmatter", content: "---\n---\nBody content", frontmatter: {} },
	])("$name", ({ content, frontmatter }) => {
		expect(parseFrontmatter(content, { source: "tests:frontmatter", level: "off" })).toEqual({
			frontmatter,
			body: "Body content",
		});
	});
});

// Regression for #8552: the native glob defaults to recursive, so the non-recursive default used to
// rewrite `*.{ts,js}` to `**/*.{ts,js}` and import frontend assets from a Python venv below a tool.
describe("loadFilesFromDir recursion", () => {
	const asset = path.join("mineru", "Lib", "site-packages", "gradio", "assets", "svelte", "media-query-D37ajmZt.js");
	let tmp: TempDir;

	beforeEach(async () => {
		clearCache();
		tmp = TempDir.createSync("@pi-loadfiles-recursion-");
		await writeFiles(tmp.path(), { "my-tool.ts": "export default () => ({});\n", [asset]: "window.matchMedia;\n" });
	});

	afterEach(() => {
		clearCache();
		tmp.removeSync();
	});

	test.each<{ recursive?: boolean; expected: string[] }>([
		{ recursive: undefined, expected: ["my-tool.ts"] },
		{ recursive: true, expected: [asset, "my-tool.ts"] },
	])("recursive=$recursive", async ({ recursive, expected }) => {
		const dir = tmp.path();
		const result = await loadFilesFromDir({ cwd: dir, home: dir, repoRoot: dir }, dir, "test", "user", {
			extensions: ["ts", "js"],
			recursive,
			transform: (_name, _content, filePath) => ({ name: path.relative(dir, filePath) }),
		});
		expect(result.items.map(item => item.name).sort()).toEqual(expected);
	});
});
