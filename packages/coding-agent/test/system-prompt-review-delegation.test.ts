import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { ReviewCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review";
import type { CustomCommandAPI } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { HookCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/types";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import type { VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

/** 3 files, +15/-6: small enough for `/review` to ask for exactly one reviewer. */
const SMALL_DIFF = ["a", "b", "c"]
	.map(
		name =>
			`diff --git a/src/${name}.ts b/src/${name}.ts\n--- a/src/${name}.ts\n+++ b/src/${name}.ts\n@@ -1,2 +1,5 @@\n${"-old\n".repeat(2)}${"+new\n".repeat(5)}`,
	)
	.join("");

describe("restrained delegation and /review", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("lets an explicitly requested single reviewer through the one-slice ban", async () => {
		using tempDir = TempDir.createSync("@pi-prompt-review-");
		// The /review menu needs a checkout; the diff itself comes from the mock below.
		await $`git init -q`.cwd(tempDir.path()).quiet();
		spyOn(vcs, "require").mockReturnValue({
			kind: () => "jj",
			uncommittedDiff: async () => SMALL_DIFF,
		} as unknown as VcsRepo);
		const command = new ReviewCommand({ cwd: tempDir.path() } as unknown as CustomCommandAPI);
		const ctx = {
			hasUI: true,
			sessionManager: { getEntries: () => [], getBranch: () => [], getCwd: () => tempDir.path() },
			ui: { select: async () => "2. Review uncommitted changes", setStatus: () => {}, notify: () => {} },
		} as unknown as HookCommandContext;
		expect(await command.execute([], ctx)).toContain("Create exactly **1 reviewer task**");

		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir.path(),
			contextFiles: [],
			skills: [],
			rules: [],
			workspaceTree: { rootPath: tempDir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			toolNames: ["read", "task"],
			delegationBias: "restrained",
		});
		const delegation = systemPrompt[0].split("# Delegation\n")[1]?.split("## Delegation gates")[0] ?? "";
		expect(delegation).toContain("NEVER delegate one slice");
		const exception = delegation.split("\n").find(line => /\bunless\b.*\bexplicit/i.test(line)) ?? "";
		expect(exception).toMatch(/\/review/);
		expect(exception).toMatch(/\bskill\b/i);
		expect(exception).toMatch(/\buser\b/i);
	});
});
