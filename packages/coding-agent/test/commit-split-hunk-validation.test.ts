import { afterEach, describe, expect, it, vi } from "bun:test";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import type { CommitAgentState } from "../src/commit/agentic/state";
import { createSplitCommitTool } from "../src/commit/agentic/tools/split-commit";

const STAGED_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 export function a() {
-	return 1;
+	return 2;
 }
diff --git a/src/b.ts b/src/b.ts
index 3333333..4444444 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -1,3 +1,3 @@
 export function b() {
-	return 1;
+	return 2;
 }
`;

type Change =
	| { path: string; kind: "all" }
	| { path: string; kind: "indices"; indices: number[] }
	| { path: string; kind: "lines"; start: number; end: number };

async function propose(groups: Change[][], changelogTargets: string[] = []) {
	vi.spyOn(vcs, "requireGit").mockReturnValue({ diffText: async () => STAGED_DIFF } as unknown as VcsGitRepo);
	const state: CommitAgentState = {
		overview: { files: ["src/a.ts", "src/b.ts"], stat: "", numstat: [], scopeCandidates: "", isWideScope: false },
	};
	const { details } = await createSplitCommitTool("/repo", state, changelogTargets).execute(
		"split-commit",
		{
			commits: groups.map(changes => ({
				changes,
				type: "fix",
				scope: null,
				summary: "Fixed split commit coverage",
			})),
		},
		undefined,
		{} as never,
	);
	return { details, proposal: state.splitProposal };
}

describe("split_commit hunk selector validation", () => {
	afterEach(() => vi.restoreAllMocks());

	const invalid: Change[] = [
		{ path: "src/a.ts", kind: "indices", indices: [2] },
		{ path: "src/a.ts", kind: "lines", start: 50, end: 60 },
	];
	it.each(invalid)("rejects $kind selectors matching no parsed hunk", async change => {
		const { details, proposal } = await propose([[change], [{ path: "src/b.ts", kind: "all" }]]);
		expect(details.valid).toBe(false);
		expect(details.errors).toContain("Commit 1: No hunks selected for src/a.ts");
		expect(proposal).toBeUndefined();
	});

	it("allows deferred changelog targets that are not in the staged diff yet", async () => {
		const changelog = "packages/coding-agent/CHANGELOG.md";
		const changes = ["src/a.ts", "src/b.ts", changelog].map(path => ({ path, kind: "all" as const }));
		const { details, proposal } = await propose([changes], [changelog]);
		expect(details.valid).toBe(true);
		expect(proposal?.commits[0]?.changes.map(change => change.path)).toContain(changelog);
	});
});
