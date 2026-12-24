import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadAgentsMd } from "@oh-my-pi/pi-coding-agent/discovery/agents-md";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("standalone AGENTS.md discovery with AGENTS.override.md", () => {
	test("a nonempty AGENTS.override.md takes the directory's slot instead of AGENTS.md", async () => {
		using tmp = TempDir.createSync("pi-agents-md-override-");
		fs.mkdirSync(tmp.join("repo/src"), { recursive: true });
		await writeFiles(tmp.path(), {
			"repo/AGENTS.md": "root agents",
			"repo/AGENTS.override.md": "root override",
			"repo/src/AGENTS.md": "src agents",
		});

		const result = await loadAgentsMd({
			cwd: tmp.join("repo/src"),
			home: tmp.join("home"),
			repoRoot: tmp.join("repo"),
		});

		expect(result.items.map(file => path.basename(file.path))).toEqual(["AGENTS.md", "AGENTS.override.md"]);
		expect(result.items.map(file => file.path)).toEqual([
			tmp.join("repo/src/AGENTS.md"),
			tmp.join("repo/AGENTS.override.md"),
		]);
		expect(result.items[1].content).toBe("root override");
	});

	test.each([
		// Missing override falls back to AGENTS.md.
		[{ "AGENTS.md": "root agents" }, "AGENTS.md", "root agents"],
		// Empty override falls back to AGENTS.md.
		[{ "AGENTS.md": "root agents", "AGENTS.override.md": "" }, "AGENTS.md", "root agents"],
		// Override alone loads without duplicating AGENTS.md.
		[{ "AGENTS.override.md": "override only" }, "AGENTS.override.md", "override only"],
	])("files %p", async (files, expectedName, expectedContent) => {
		using tmp = TempDir.createSync("pi-agents-md-override-fallback-");
		fs.mkdirSync(tmp.join(".git"));
		await writeFiles(tmp.path(), files);

		const result = await loadAgentsMd({
			cwd: tmp.path(),
			home: tmp.join("home"),
			repoRoot: tmp.path(),
		});

		expect(result.items).toHaveLength(1);
		expect(path.basename(result.items[0].path)).toBe(expectedName);
		expect(result.items[0].content).toBe(expectedContent);
	});
});
