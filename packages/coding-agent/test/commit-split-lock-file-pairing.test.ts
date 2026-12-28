import { describe, expect, it } from "bun:test";
import { assignLockFilesToPlan } from "../src/commit/agentic/lock-files";
import type { SplitCommitPlan } from "../src/commit/agentic/state";

// #4632: lock files hidden by git_overview still must be assigned to the split plan.
function plan(commits: string[][]): SplitCommitPlan {
	return {
		warnings: [],
		commits: commits.map(paths => ({
			changes: paths.map(path => ({ path, kind: "all" })),
			type: "chore",
			scope: null,
			summary: "test",
			details: [],
			issueRefs: [],
			dependencies: [],
		})),
	};
}

describe("assignLockFilesToPlan", () => {
	const cases: [name: string, groups: string[][], staged: string, expected: string[][]][] = [
		[
			"sibling manifest",
			[["pyproject.toml"], ["src/foo.py"]],
			"uv.lock",
			[["pyproject.toml", "uv.lock"], ["src/foo.py"]],
		],
		[
			"nearest manifest",
			[["package.json"], ["child/package.json"]],
			"child/package-lock.json",
			[["package.json"], ["child/package.json", "child/package-lock.json"]],
		],
		[
			"manifest elsewhere",
			[["crates/thing/Cargo.toml"], ["README.md"]],
			"Cargo.lock",
			[["crates/thing/Cargo.toml", "Cargo.lock"], ["README.md"]],
		],
		[
			"last commit without a manifest",
			[["src/a.ts"], ["src/b.ts"]],
			"package-lock.json",
			[["src/a.ts"], ["src/b.ts", "package-lock.json"]],
		],
		["already assigned", [["pyproject.toml", "uv.lock"]], "uv.lock", [["pyproject.toml", "uv.lock"]]],
		["unrecognized staged file", [["src/a.ts"]], "README.md", [["src/a.ts"]]],
		["empty plan", [], "uv.lock", []],
	];
	it.each(cases)("handles %s", (_name, groups, staged, expected) => {
		const target = plan(groups);
		assignLockFilesToPlan(target, [...new Set([...groups.flat(), staged])]);
		expect(target.commits.map(commit => commit.changes.map(change => change.path))).toEqual(expected);
	});
});
