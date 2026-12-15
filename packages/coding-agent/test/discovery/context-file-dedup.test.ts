import { describe, expect, test } from "bun:test";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";

function contextFile(path: string, level: ContextFile["level"], depth?: number): ContextFile {
	return { path, level, depth, content: "x", _source: { provider: "test", providerName: "Test", path, level } };
}

describe("contextFileCapability", () => {
	const key = contextFileCapability.key.bind(contextFileCapability);

	test("user files share one key; project keys group by depth (default 0) and never collide with user", () => {
		expect(key(contextFile("/home/user/.omp/agent/AGENTS.md", "user"))).toBe("user");
		expect(key(contextFile("/home/user/.agents/AGENTS.md", "user"))).toBe("user");
		expect(key(contextFile("/repo/AGENTS.md", "project", 0))).toBe(
			key(contextFile("/repo/.claude/CLAUDE.md", "project", 0)),
		);
		expect(key(contextFile("/repo/AGENTS.md", "project"))).toBe(key(contextFile("/repo/AGENTS.md", "project", 0)));

		const projectKeys = new Set(
			Array.from({ length: 20 }, (_, depth) => key(contextFile("/repo/AGENTS.md", "project", depth))),
		);
		expect(projectKeys.size).toBe(20);
		expect(projectKeys.has("user")).toBe(false);
	});

	test("validate rejects only a missing path", () => {
		expect(contextFileCapability.validate!(contextFile("/repo/AGENTS.md", "project", 0))).toBeUndefined();
		expect(contextFileCapability.validate!(contextFile("", "project"))).toBe("Missing path");
	});
});
