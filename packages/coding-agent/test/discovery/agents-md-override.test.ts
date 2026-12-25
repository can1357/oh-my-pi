import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import type { ContextFile } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { loadAgentsMd } from "@oh-my-pi/pi-coding-agent/discovery/agents-md";
// Provider registration side effect for loadCapability("context-file", …).
import "@oh-my-pi/pi-coding-agent/discovery/index.js";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("standalone AGENTS.md discovery with AGENTS.override.md", () => {
	test("a nonempty AGENTS.override.md is emitted ahead of the base file at its depth", async () => {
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

		// The override claims the root directory's scope first; the base file is
		// still emitted so disabling the override's extension falls back to it.
		expect(result.items.map(file => path.basename(file.path))).toEqual([
			"AGENTS.md",
			"AGENTS.override.md",
			"AGENTS.md",
		]);
		expect(result.items.map(file => file.path)).toEqual([
			tmp.join("repo/src/AGENTS.md"),
			tmp.join("repo/AGENTS.override.md"),
			tmp.join("repo/AGENTS.md"),
		]);
		expect(result.items[1].content).toBe("root override");
		expect(result.items[2].content).toBe("root agents");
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

	// Disabling the override's extension must restore the base AGENTS.md: a
	// disabled row never claims its scope key, so the base file survives dedup.
	test("disabling the override's extension restores the base AGENTS.md", async () => {
		using tmp = TempDir.createSync("pi-agents-md-override-disable-");
		fs.mkdirSync(tmp.join(".git"));
		await writeFiles(tmp.path(), {
			"AGENTS.md": "root agents",
			"AGENTS.override.md": "root override",
		});

		const enabled = await loadCapability<ContextFile>("context-files", { cwd: tmp.path() });
		const enabledNames = enabled.items
			.filter(item => path.basename(item.path).toLowerCase().startsWith("agents"))
			.map(item => path.basename(item.path));
		expect(enabledNames).toEqual(["AGENTS.override.md"]);

		const disabled = await loadCapability<ContextFile>("context-files", {
			cwd: tmp.path(),
			disabledExtensions: ["context-file:project:AGENTS.override.md"],
		});
		const disabledAgents = disabled.items
			.filter(item => path.basename(item.path).toLowerCase().startsWith("agents"))
			.map(item => [path.basename(item.path), item.content]);
		expect(disabledAgents).toContainEqual(["AGENTS.md", "root agents"]);
		expect(disabledAgents).not.toContainEqual(["AGENTS.override.md", "root override"]);
	});
});
