import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { loadClaudeMd } from "@oh-my-pi/pi-coding-agent/discovery/claude-md";
import { TempDir } from "@oh-my-pi/pi-utils";
import { writeFiles } from "../helpers/tcodingagen30-discovery-context";

describe("standalone CLAUDE.md discovery", () => {
	// [home, repoRoot, cwd, dirs holding CLAUDE.md, expected dirs in load order]
	test.each<[string, string | null, string, string[], string[]]>([
		// Finds workspace context above a nested repository without loading home context.
		["home", "home/ws/repo", "home/ws/repo/src", ["home/ws/repo", "home/ws", "home"], ["home/ws/repo", "home/ws"]],
		// Without a repository root under home, loads cwd, intermediate, and home context.
		["home", null, "home/ws/p/svc", ["home/ws/p/svc", "home/ws/p", "home"], ["home/ws/p/svc", "home/ws/p", "home"]],
		// Includes home context when the repository root is above home.
		["ws/user", "ws", "ws/user/project", ["ws", "ws/user"], ["ws/user", "ws"]],
		// Keeps the repository root boundary when the repository is outside home.
		["home", "ws/svc", "ws/svc/src", ["ws/svc", "ws"], ["ws/svc"]],
		// Skips CLAUDE.md inside a hidden owner directory.
		["home", "home/repo", "home/repo/.hidden/svc", ["home/repo/.hidden", "home/repo"], ["home/repo"]],
		// Loads CLAUDE.md at a repository root whose name starts with a dot.
		[
			"home",
			"home/.dotfiles",
			"home/.dotfiles/nvim",
			["home/.dotfiles/nvim", "home/.dotfiles"],
			["home/.dotfiles/nvim", "home/.dotfiles"],
		],
		// Without a repository root, loads CLAUDE.md in a dot-named cwd but not in a dot-named ancestor.
		["home", null, "home/.cfg/.hidden", ["home/.cfg/.hidden", "home/.cfg", "home"], ["home/.cfg/.hidden", "home"]],
		// Still skips another tool's home config directory above a repository nested in it.
		[
			"home",
			"home/.claude/skills/repo",
			"home/.claude/skills/repo",
			["home/.claude/skills/repo", "home/.claude"],
			["home/.claude/skills/repo"],
		],
		// Loads the repository-root CLAUDE.md when the repository root is home.
		["home", "home", "home/project", ["home"], ["home"]],
	])("home=%p repoRoot=%p cwd=%p", async (home, repoRoot, cwd, dirs, expected) => {
		using tmp = TempDir.createSync("@pi-claude-md-");
		fs.mkdirSync(tmp.join(cwd), { recursive: true });
		await writeFiles(tmp.path(), Object.fromEntries(dirs.map(dir => [path.join(dir, "CLAUDE.md"), "context"])));

		const result = await loadClaudeMd({
			cwd: tmp.join(cwd),
			home: tmp.join(home),
			repoRoot: repoRoot === null ? null : tmp.join(repoRoot),
		});

		expect(result.items.map(file => file.path)).toEqual(expected.map(dir => tmp.join(dir, "CLAUDE.md")));
	});
});

describe("claude-md final registration and precedence", () => {
	const atProjectDepth = (depth: number) => (file: ContextFile) => file.level === "project" && file.depth === depth;
	const fromClaudeMd = (file: ContextFile) => file._source.providerName === "CLAUDE.md";

	test.each([
		// Standalone CLAUDE.md files register through the context-file capability.
		[{ "CLAUDE.md": "root context", "src/CLAUDE.md": "cwd context" }, fromClaudeMd, ["src/CLAUDE.md", "CLAUDE.md"]],
		// .claude/CLAUDE.md shadows standalone CLAUDE.md at the same depth.
		[{ "src/.claude/CLAUDE.md": "a", "src/CLAUDE.md": "b" }, atProjectDepth(0), ["src/.claude/CLAUDE.md"]],
		// Standalone AGENTS.md wins the depth tie against standalone CLAUDE.md.
		[{ "CLAUDE.md": "claude context", "AGENTS.md": "agents context" }, atProjectDepth(1), ["AGENTS.md"]],
		// Empty standalone files do not claim a depth scope.
		[{ "AGENTS.md": "", "CLAUDE.md": "claude context" }, atProjectDepth(1), ["CLAUDE.md"]],
	])("files %p", async (files, select, expected) => {
		using tmp = TempDir.createSync("@pi-claude-md-reg-");
		fs.mkdirSync(tmp.join(".git"));
		fs.mkdirSync(tmp.join("src"));
		await writeFiles(tmp.path(), files);

		const result = await loadCapability<ContextFile>(contextFileCapability.id, { cwd: tmp.join("src") });

		expect(result.items.filter(select).map(file => file.path)).toEqual(expected.map(rel => tmp.join(rel)));
	});
});
