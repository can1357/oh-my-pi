import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";
import { parseItems, syntheticLines } from "./fix-changelogs";
import { CHANGELOG_ATTRIBUTES_LINE, MERGE_DRIVER_CMD, mergeChangelogContent } from "./merge-changelog";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
const MERGE_SCRIPT = path.join(REPO_ROOT, "scripts", "merge-changelog.ts");
const FIX_SCRIPT = path.join(REPO_ROOT, "scripts", "fix-changelogs.ts");

const ARCHIVE_FOOTER =
	"Older entries are archived in [packages/coding-agent/CHANGELOG.md@0123456789ab](https://github.com/can1357/oh-my-pi/blob/0123456789abcdef0123456789abcdef01234567/packages/coding-agent/CHANGELOG.md).";

async function runGit(
	cwd: string,
	args: readonly string[],
	allowFailure = false,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const result = await $`git -c core.fsmonitor=false -c commit.gpgsign=false -c tag.gpgsign=false ${args}`
		.cwd(cwd)
		.quiet()
		.nothrow();
	const stdout = result.stdout.toString();
	const stderr = result.stderr.toString();
	if (!allowFailure && result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${result.exitCode}):\n${stdout}\n${stderr}`);
	}
	return { exitCode: result.exitCode, stdout, stderr };
}

async function initTempRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-merge-changelog-test-"));
	await runGit(dir, ["init", "-b", "main"]);
	await runGit(dir, ["config", "user.name", "Test User"]);
	await runGit(dir, ["config", "user.email", "test@example.com"]);
	await runGit(dir, ["config", "commit.gpgsign", "false"]);
	await runGit(dir, ["config", "merge.changelog.name", "Keep-a-Changelog semantic merge driver"]);
	const normalizedScript = process.platform === "win32" ? MERGE_SCRIPT.replaceAll("\\", "/") : MERGE_SCRIPT;
	const quotedScript = `'${normalizedScript.replaceAll("'", "'\\''").replaceAll("%", "%%")}'`;
	await runGit(dir, ["config", "merge.changelog.driver", `bun ${quotedScript} %O %A %B %L %P`]);
	await Bun.write(path.join(dir, ".gitattributes"), "packages/*/CHANGELOG.md merge=changelog\n");
	return dir;
}

async function commitFile(dir: string, relPath: string, content: string, message: string): Promise<void> {
	await Bun.write(path.join(dir, relPath), content);
	await runGit(dir, ["add", relPath]);
	await runGit(dir, ["commit", "-m", message]);
}

describe("mergeChangelogContent", () => {
	test("merges concurrent PR additions to same and different subsections while preserving historical sections and footer", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Historical   quirky   spacing",
			"",
			"   - Historically indented item",
			"",
			ARCHIVE_FOOTER,
			"",
		].join("\n");

		const ours = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Fixed alpha race",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Historical   quirky   spacing",
			"",
			"   - Historically indented item",
			"",
			ARCHIVE_FOOTER,
			"",
		].join("\n");

		const theirs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Added beta command",
			"",
			"### Fixed",
			"",
			"- Fixed gamma crash",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Historical   quirky   spacing",
			"",
			"   - Historically indented item",
			"",
			ARCHIVE_FOOTER,
			"",
		].join("\n");

		const result = mergeChangelogContent(base, ours, theirs);
		expect(result.status).toBe("merged");
		if (result.status !== "merged") return;

		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- Added beta command",
				"",
				"### Fixed",
				"",
				"- Fixed alpha race",
				"- Fixed gamma crash",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Historical   quirky   spacing",
				"",
				"   - Historically indented item",
				"",
				ARCHIVE_FOOTER,
				"",
			].join("\n"),
		);
	});

	test("handles rebase across release cut and reverse merge from released main", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Existing unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const mainWithRelease = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Existing unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const prBranch = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Existing unreleased fix",
			"- New PR fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const expected = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- New PR fix",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Existing unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		// Rebase onto main (ours = mainWithRelease, theirs = prBranch)
		const rebaseResult = mergeChangelogContent(base, mainWithRelease, prBranch);
		expect(rebaseResult).toEqual({ status: "merged", content: expected });

		// Reverse git merge main into PR branch (ours = prBranch, theirs = mainWithRelease)
		const mergeResult = mergeChangelogContent(base, prBranch, mainWithRelease);
		expect(mergeResult).toEqual({ status: "merged", content: expected });
	});

	test("preserves rewrite-changelog consolidation in both directions without resurrecting old bullets", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Internal fix one",
			"- Internal fix two",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const rewrittenMain = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Consolidated user-facing fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const prBranch = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Internal fix one",
			"- Internal fix two",
			"- Unrelated PR fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const expected = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Consolidated user-facing fix",
			"- Unrelated PR fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		expect(mergeChangelogContent(base, rewrittenMain, prBranch)).toEqual({ status: "merged", content: expected });
		expect(mergeChangelogContent(base, prBranch, rewrittenMain)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Unrelated PR fix",
				"- Consolidated user-facing fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});
	});

	test("replaces a bullet in-place on 1:1 follow-up attribution/reword edit", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- First bullet",
			"- Target bullet",
			"- Last bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- New feature",
			"",
			"### Fixed",
			"",
			"- First bullet",
			"- Target bullet",
			"- Last bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const theirsWithAttribution = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- First bullet",
			"- Target bullet ([#42](https://github.com/can1357/oh-my-pi/pull/42) by [@dev](https://github.com/dev))",
			"- Last bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const result = mergeChangelogContent(base, ours, theirsWithAttribution);
		expect(result.status).toBe("merged");
		if (result.status !== "merged") return;

		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- New feature",
				"",
				"### Fixed",
				"",
				"- First bullet",
				"- Target bullet ([#42](https://github.com/can1357/oh-my-pi/pull/42) by [@dev](https://github.com/dev))",
				"- Last bullet",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		);
	});

	test("auto-heals a poisoned commit that added a bullet into an existing released section", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Clean unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released fix",
			"",
		].join("\n");

		const poisonedSide = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Clean unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released fix",
			"- Poisoned PR bullet",
			"",
		].join("\n");

		const cleanOtherSide = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Clean unreleased fix",
			"- Other PR fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released fix",
			"",
		].join("\n");

		const result = mergeChangelogContent(base, cleanOtherSide, poisonedSide);
		expect(result.status).toBe("merged");
		if (result.status !== "merged") return;

		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased fix",
				"- Other PR fix",
				"- Poisoned PR bullet",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
			].join("\n"),
		);
	});

	test("preserves multi-line bullet with indented sub-bullets as one item", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Parent bullet",
			"  - Sub-bullet one",
			"  - Sub-bullet two",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const theirs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Another feature",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const result = mergeChangelogContent(base, ours, theirs);
		expect(result.status).toBe("merged");
		if (result.status !== "merged") return;

		expect(result.content).toContain("- Parent bullet\n  - Sub-bullet one\n  - Sub-bullet two\n- Another feature");
	});

	test("falls back on genuine conflicts and unsafe edits", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const oursEdit = base.replace("- Shared bullet", "- Shared bullet (ours)");
		const theirsEdit = base.replace("- Shared bullet", "- Shared bullet (theirs)");
		expect(mergeChangelogContent(base, oursEdit, theirsEdit).status).toBe("fallback");

		const oursReleased = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");
		expect(mergeChangelogContent(base, oursReleased, theirsEdit).status).toBe("fallback");

		const theirsReleased = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.6.1] - 2026-12-11",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");
		expect(mergeChangelogContent(base, oursReleased, theirsReleased).status).toBe("fallback");

		const withMarkers = `${oursEdit}\n<<<<<<< ours\nfoo\n=======\nbar\n>>>>>>> theirs\n`;
		expect(mergeChangelogContent(base, withMarkers, theirsEdit).status).toBe("fallback");
	});

	test("auto-heals poisoned ours and preserves modified prefix on clean ours when theirs is poisoned", () => {
		const base = [
			"# Changelog",
			"",
			"Original intro.",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Clean unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released fix",
			"",
		].join("\n");

		const poisonedOurs = base.replace("- Released fix", "- Released fix\n- Poisoned ours bullet");
		const cleanTheirs = base.replace("- Clean unreleased fix", "- Clean unreleased fix\n- Clean theirs fix");

		const oursPoisonedResult = mergeChangelogContent(base, poisonedOurs, cleanTheirs);
		expect(oursPoisonedResult).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"Original intro.",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased fix",
				"- Poisoned ours bullet",
				"- Clean theirs fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
			].join("\n"),
		});

		const cleanOursModifiedPrefix = base
			.replace("Original intro.", "Updated intro on ours.")
			.replace("- Clean unreleased fix", "- Clean unreleased fix\n- Clean ours fix");
		const poisonedTheirs = base.replace("- Released fix", "- Released fix\n- Poisoned theirs bullet");

		const theirsPoisonedResult = mergeChangelogContent(base, cleanOursModifiedPrefix, poisonedTheirs);
		expect(theirsPoisonedResult).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"Updated intro on ours.",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased fix",
				"- Clean ours fix",
				"- Poisoned theirs bullet",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
			].join("\n"),
		});
	});

	test("handles overlapping removal and replacement matrix", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Target bullet",
			"- Kept bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const pureDelete = base.replace("- Target bullet\n", "");
		const editBullet = base.replace("- Target bullet", "- Target bullet (edited)");

		// (a) Both sides purely delete the same bullet -> merged
		expect(mergeChangelogContent(base, pureDelete, pureDelete)).toEqual({
			status: "merged",
			content: pureDelete,
		});

		// Non-conflicting addition in another category alongside identical pure delete -> merged
		const pureDeleteOurs = pureDelete.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\n### Added\n\n- Ours feature\n\n### Fixed",
		);
		const pureDeleteTheirs = pureDelete.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\n### Changed\n\n- Theirs change\n\n### Fixed",
		);
		expect(mergeChangelogContent(base, pureDeleteOurs, pureDeleteTheirs)).toEqual({
			status: "merged",
			content: pureDelete.replace(
				"## [Unreleased]\n\n### Fixed",
				"## [Unreleased]\n\n### Added\n\n- Ours feature\n\n### Changed\n\n- Theirs change\n\n### Fixed",
			),
		});

		// (b) One side deletes while the other edits -> fallback
		expect(mergeChangelogContent(base, pureDelete, editBullet).status).toBe("fallback");
		expect(mergeChangelogContent(base, editBullet, pureDelete).status).toBe("fallback");

		// (c) Both sides make identical 1:1 replacement -> merged
		const editOurs = editBullet.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\n### Added\n\n- Ours feature\n\n### Fixed",
		);
		const editTheirs = editBullet.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\n### Changed\n\n- Theirs change\n\n### Fixed",
		);
		expect(mergeChangelogContent(base, editOurs, editTheirs)).toEqual({
			status: "merged",
			content: editBullet.replace(
				"## [Unreleased]\n\n### Fixed",
				"## [Unreleased]\n\n### Added\n\n- Ours feature\n\n### Changed\n\n- Theirs change\n\n### Fixed",
			),
		});
	});

	test("promotes a poisoned new subsection added inside a released section to [Unreleased]", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const cleanOurs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Clean fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const poisonedNewSubsection = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Added",
			"",
			"- Misplaced new feature",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		expect(mergeChangelogContent(base, cleanOurs, poisonedNewSubsection)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- Misplaced new feature",
				"",
				"### Fixed",
				"",
				"- Clean fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});
	});

	test("merges single-side unreleased leading text edits and falls back on divergent edits", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Base fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const oursWithBullet = base.replace("- Base fix", "- Base fix\n- Ours fix");
		const theirsWithLeading = base.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\nHighlights for upcoming release.\n\n### Fixed",
		);

		expect(mergeChangelogContent(base, oursWithBullet, theirsWithLeading)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"Highlights for upcoming release.",
				"",
				"### Fixed",
				"",
				"- Base fix",
				"- Ours fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});

		const oursDivergentLeading = base.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\nOurs leading note.\n\n### Fixed",
		);
		expect(mergeChangelogContent(base, oursDivergentLeading, theirsWithLeading)).toEqual({
			status: "fallback",
			reason: "conflicting unreleased leading text",
			semantic: true,
		});
	});

	test("falls back on non-bullet content in unreleased subsections and duplicate Unreleased headings (F1)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Existing fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const oursClean = base.replace("- Existing fix", "- Existing fix\n- Ours fix");

		// * bullet alone in a new/existing subsection
		const theirsStarOnly = base.replace("- Existing fix", "* Star bullet");
		expect(mergeChangelogContent(base, oursClean, theirsStarOnly)).toEqual({
			status: "fallback",
			reason: "non-bullet content modified in unreleased subsection",
		});

		// * bullet appended after a - bullet
		const theirsStarAppended = base.replace("- Existing fix", "- Existing fix\n* Star bullet");
		expect(mergeChangelogContent(base, oursClean, theirsStarAppended)).toEqual({
			status: "fallback",
			reason: "non-bullet content modified in unreleased subsection",
		});

		// Prose-only subsection added in [Unreleased]
		const theirsProseSubsection = base.replace(
			"## [Unreleased]\n\n### Fixed",
			"## [Unreleased]\n\n### Notes\n\nMigration guidance.\n\n### Fixed",
		);
		expect(mergeChangelogContent(base, oursClean, theirsProseSubsection)).toEqual({
			status: "fallback",
			reason: "non-bullet content modified in unreleased subsection",
		});

		// Non-bullet intro line edit inside an [Unreleased] subsection
		const baseWithIntro = base.replace("### Fixed\n\n- Existing fix", "### Fixed\n\nIntro note.\n\n- Existing fix");
		const oursWithIntroClean = baseWithIntro.replace("- Existing fix", "- Existing fix\n- Ours fix");
		const theirsEditedIntro = baseWithIntro.replace("Intro note.", "Updated intro note.");
		expect(mergeChangelogContent(baseWithIntro, oursWithIntroClean, theirsEditedIntro)).toEqual({
			status: "fallback",
			reason: "non-bullet content modified in unreleased subsection",
		});

		// Duplicate ## [Unreleased] headings
		const duplicateUnreleased = `${base}\n## [Unreleased]\n\n### Added\n\n- Extra\n`;
		expect(mergeChangelogContent(base, oursClean, duplicateUnreleased)).toEqual({
			status: "fallback",
			reason: "duplicate Unreleased headings",
		});
	});

	test("merges single-side prefix edits across tails and rejects divergent prefix edits as semantic conflicts (F2)", () => {
		const base = [
			"# Changelog",
			"",
			"Original intro.",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Base fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released fix",
			"",
		].join("\n");

		// Single-side theirs prefix edit preserved
		const oursBullet = base.replace("- Base fix", "- Base fix\n- Ours fix");
		const theirsPrefix = base.replace("Original intro.", "Theirs updated intro.");
		expect(mergeChangelogContent(base, oursBullet, theirsPrefix)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"Theirs updated intro.",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Base fix",
				"- Ours fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
			].join("\n"),
		});

		// ours prefix edit + poisoned ours (tail taken from base) preserves ours prefix
		const poisonedOursWithPrefix = base
			.replace("Original intro.", "Ours updated intro.")
			.replace("- Released fix", "- Released fix\n- Poisoned ours fix");
		const theirsBullet = base.replace("- Base fix", "- Base fix\n- Theirs fix");
		expect(mergeChangelogContent(base, poisonedOursWithPrefix, theirsBullet)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"Ours updated intro.",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Base fix",
				"- Poisoned ours fix",
				"- Theirs fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
			].join("\n"),
		});

		// Divergent prefix edits return semantic conflict fallback
		const oursPrefix = base.replace("Original intro.", "Ours updated intro.");
		expect(mergeChangelogContent(base, oursPrefix, theirsPrefix)).toEqual({
			status: "fallback",
			reason: "conflicting changelog prefix edits",
			semantic: true,
		});

		// ours prefix edit preserved even when theirs cuts a release (trunkRaw = theirs)
		const theirsReleaseCut = [
			"# Changelog",
			"",
			"Original intro.",
			"",
			"## [Unreleased]",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Base fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released fix",
			"",
		].join("\n");
		expect(mergeChangelogContent(base, oursPrefix, theirsReleaseCut)).toEqual({
			status: "merged",
			content: theirsReleaseCut.replace("Original intro.", "Ours updated intro."),
		});
	});

	test("handles poisoned commits that move an unreleased bullet into a released section (F3)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Shared unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const poisonedMove = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"- Shared unreleased fix",
			"",
		].join("\n");

		const cleanOtherAdd = base.replace("- Shared unreleased fix", "- Shared unreleased fix\n- Concurrent clean fix");

		const expectedNormal = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Shared unreleased fix",
			"- Concurrent clean fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		expect(mergeChangelogContent(base, cleanOtherAdd, poisonedMove)).toEqual({
			status: "merged",
			content: expectedNormal,
		});
		expect(mergeChangelogContent(base, poisonedMove, cleanOtherAdd)).toEqual({
			status: "merged",
			content: expectedNormal,
		});

		// Release-trunk mode: one side cuts 19.6.0 with Shared unreleased fix, other side poisoned 19.5.0
		const releaseCut = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Shared unreleased fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		expect(mergeChangelogContent(base, releaseCut, poisonedMove)).toEqual({
			status: "merged",
			content: releaseCut,
		});
		expect(mergeChangelogContent(base, poisonedMove, releaseCut)).toEqual({
			status: "merged",
			content: releaseCut,
		});
	});

	test("preserves cross-category move plus replacement in unreleased merge (F5)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Feature B",
			"",
			"### Fixed",
			"",
			"- Bug A",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = base.replace("- Feature B", "- Feature B\n- Feature C");
		const theirs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Feature B",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- Feature C",
				"",
				"### Fixed",
				"",
				"- Feature B",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});
	});

	test("flags delete-vs-edit unreleased conflict even when one side also changed releases (F7)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Released entry",
			"- Contested entry",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const oursReleaseAndEdit = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Contested entry (edited)",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Released entry",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const theirsDeleteContested = base.replace("- Contested entry\n", "");
		expect(mergeChangelogContent(base, oursReleaseAndEdit, theirsDeleteContested)).toEqual({
			status: "fallback",
			reason: "both sides modified the same unreleased entry",
			semantic: true,
		});
		expect(mergeChangelogContent(base, theirsDeleteContested, oursReleaseAndEdit)).toEqual({
			status: "fallback",
			reason: "both sides modified the same unreleased entry",
			semantic: true,
		});
	});

	test("deletes all copies of a duplicate bullet in [Unreleased] (F8)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Duplicate fix",
			"- Keep me",
			"- Duplicate fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = base.replace("- Keep me", "- Keep me\n- Ours addition");
		const theirs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Keep me",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Keep me",
				"- Ours addition",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});
	});

	test("preserves mixed-indentation sibling bullets without dropping indented items (F9)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"  - Shared fix",
			"- Sibling fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = base.replace("- Sibling fix", "- Sibling fix\n- Ours fix");
		const theirs = base.replace("- Sibling fix", "- Sibling fix\n- Theirs fix");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"  - Shared fix",
				"- Sibling fix",
				"- Ours fix",
				"- Theirs fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});
	});

	test("merges identical release cuts on both sides with different [Unreleased] additions (F13)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Released in 19.6.0",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const cutHeader = [
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Released in 19.6.0",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Ours post-release fix",
			"",
			cutHeader,
		].join("\n");
		const theirs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Theirs post-release fix",
			"",
			cutHeader,
		].join("\n");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Ours post-release fix",
				"- Theirs post-release fix",
				"",
				cutHeader,
			].join("\n"),
		});
	});

	test("detects conflict markers wider than 7 characters (F14)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Base fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const oursWideMarkers = `${base}\n<<<<<<<<< ours\n- Foo\n=========\n- Bar\n>>>>>>>>> theirs\n`;
		const theirs = base.replace("- Base fix", "- Base fix\n- Theirs fix");

		expect(mergeChangelogContent(base, oursWideMarkers, theirs)).toEqual({
			status: "fallback",
			reason: "existing conflict markers",
		});
	});

	test("does not treat pre-existing historical keys as newly released when both sides make identical historical edits (R2-1)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"- Old typo",
			"",
		].join("\n");

		const ours = base.replace("- Old typo", "- Fixed old typo").replace("### Fixed\n\n- Shared bullet\n\n", "");
		const theirs = base
			.replace("- Old typo", "- Fixed old typo")
			.replace(
				"## [Unreleased]\n\n### Fixed\n\n- Shared bullet",
				"## [Unreleased]\n\n### Fixed\n\n- Shared bullet reworded",
			);

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "fallback",
			reason: "both sides modified the same unreleased entry",
			semantic: true,
		});
	});

	test("marks fallback as semantic when both sides modify released sections differently (R2-2)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [19.6.0] - 2026-12-10",
			"",
			"### Fixed",
			"",
			"- Shared bullet",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const theirs = base
			.replace("- Shared bullet", "- Shared bullet reworded")
			.replace("- Old fix", "- Old fix corrected");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "fallback",
			reason: "both sides modified released sections",
			semantic: true,
		});
	});

	test("parses CommonMark tab indentation, marker content column, and ATX headings in parseItems and mergeChangelogContent (R2-3)", () => {
		const tabNested = parseItems(syntheticLines(["- Parent", "\t- Nested"]));
		expect(tabNested).toEqual([
			{
				startLine: 0,
				endLine: 0,
				lines: ["- Parent", "\t- Nested"],
			},
		]);

		const markerCol = parseItems(syntheticLines(["-   A", "  - B"]));
		expect(markerCol).toEqual([
			{
				startLine: 0,
				endLine: 0,
				lines: ["-   A"],
			},
			{
				startLine: 0,
				endLine: 0,
				lines: ["  - B"],
			},
		]);

		const atxTerminated = parseItems(syntheticLines(["- Item", "#### Details", "- Next"]));
		expect(atxTerminated).toEqual([
			{
				startLine: 0,
				endLine: 0,
				lines: ["- Item"],
			},
			{
				startLine: 0,
				endLine: 0,
				lines: ["- Next"],
			},
		]);

		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Existing unreleased",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Released parent",
			"",
		].join("\n");
		const ours = base.replace("- Existing unreleased", "- Existing unreleased\n- Ours fix");
		const theirs = base.replace("- Released parent", "- Released parent\n\t- Nested");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Existing unreleased",
				"- Ours fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released parent",
				"\t- Nested",
				"",
			].join("\n"),
		});
	});

	test("preserves target entries in chained cross-category replacements (R2-4)", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- A",
			"",
			"### Fixed",
			"",
			"- B",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = base.replace("- A", "- A\n- Ours addition");
		const theirs = base
			.replace("### Added\n\n- A", "### Added\n\n- B")
			.replace("### Fixed\n\n- B", "### Fixed\n\n- C");

		expect(mergeChangelogContent(base, ours, theirs)).toEqual({
			status: "merged",
			content: [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- B",
				"- Ours addition",
				"",
				"### Fixed",
				"",
				"- C",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		});
	});
});

describe("git integration", () => {
	test("rebases a 6-PR stack (with attribution edit and poisoned release bullet) across concurrent PRs, rewrite-changelog, and release cut", async () => {
		const repo = await initTempRepo();
		try {
			const changelogRel = "packages/coding-agent/CHANGELOG.md";
			const baseChangelog = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Base churn one",
				"- Base churn two",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Original 19.5.0 fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, baseChangelog, "chore: base changelog");

			// Create 6-commit PR stack from base
			await runGit(repo, ["checkout", "-b", "pr-stack"]);

			const stack1 = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Base churn one",
				"- Base churn two",
				"- Stack PR 1 fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Original 19.5.0 fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, stack1, "fix: stack 1");

			const stack2 = stack1.replace("- Stack PR 1 fix", "- Stack PR 1 fix\n- Stack PR 2 fix");
			await commitFile(repo, changelogRel, stack2, "fix: stack 2");

			// Commit 3: attribution edit on stack 2's bullet
			const stack3 = stack2.replace(
				"- Stack PR 2 fix",
				"- Stack PR 2 fix ([#102](https://github.com/can1357/oh-my-pi/pull/102) by [@alice](https://github.com/alice))",
			);
			await commitFile(repo, changelogRel, stack3, "docs: attribute stack 2");

			const stack4 = stack3.replace(
				"- Stack PR 2 fix ([#102](https://github.com/can1357/oh-my-pi/pull/102) by [@alice](https://github.com/alice))",
				"- Stack PR 2 fix ([#102](https://github.com/can1357/oh-my-pi/pull/102) by [@alice](https://github.com/alice))\n- Stack PR 4 fix",
			);
			await commitFile(repo, changelogRel, stack4, "fix: stack 4");

			// Commit 5: poisoned commit adding a bullet directly into ## [19.5.0]
			const stack5 = stack4.replace("- Original 19.5.0 fix", "- Original 19.5.0 fix\n- Stack PR 5 poisoned fix");
			await commitFile(repo, changelogRel, stack5, "fix: stack 5 poisoned");

			// Commit 6: Added subsection bullet
			const stack6 = stack5.replace(
				"## [Unreleased]\n\n### Fixed",
				"## [Unreleased]\n\n### Added\n\n- Stack PR 6 feature\n\n### Fixed",
			);
			await commitFile(repo, changelogRel, stack6, "feat: stack 6");

			// Advance main: concurrent PR, rewrite-changelog consolidation, release 19.6.0, then another main PR
			await runGit(repo, ["checkout", "main"]);
			const main1 = baseChangelog.replace("- Base churn two", "- Base churn two\n- Concurrent main PR");
			await commitFile(repo, changelogRel, main1, "fix: concurrent main PR");

			const mainRewritten = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Consolidated base fixes",
				"- Concurrent main PR",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Original 19.5.0 fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, mainRewritten, "chore: rewrite changelog");

			const mainReleased = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"## [19.6.0] - 2026-12-10",
				"",
				"### Fixed",
				"",
				"- Consolidated base fixes",
				"- Concurrent main PR",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Original 19.5.0 fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, mainReleased, "chore: release 19.6.0");

			const mainPostRelease = mainReleased.replace(
				"## [Unreleased]\n",
				"## [Unreleased]\n\n### Fixed\n\n- Post-release main fix\n",
			);
			await commitFile(repo, changelogRel, mainPostRelease, "fix: post-release main");

			// Rebase pr-stack onto main
			await runGit(repo, ["checkout", "pr-stack"]);
			const rebase = await runGit(repo, ["rebase", "main"]);
			expect(rebase.exitCode).toBe(0);

			const finalContent = await Bun.file(path.join(repo, changelogRel)).text();
			expect(finalContent).not.toContain("<<<<<<<");
			expect(finalContent).toBe(
				[
					"# Changelog",
					"",
					"## [Unreleased]",
					"",
					"### Added",
					"",
					"- Stack PR 6 feature",
					"",
					"### Fixed",
					"",
					"- Post-release main fix",
					"- Stack PR 1 fix",
					"- Stack PR 2 fix ([#102](https://github.com/can1357/oh-my-pi/pull/102) by [@alice](https://github.com/alice))",
					"- Stack PR 4 fix",
					"- Stack PR 5 poisoned fix",
					"",
					"## [19.6.0] - 2026-12-10",
					"",
					"### Fixed",
					"",
					"- Consolidated base fixes",
					"- Concurrent main PR",
					"",
					"## [19.5.0] - 2026-12-01",
					"",
					"### Fixed",
					"",
					"- Original 19.5.0 fix",
					"",
				].join("\n"),
			);
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("falls back to standard git conflict markers when both branches edit the same bullet", async () => {
		const repo = await initTempRepo();
		try {
			const changelogRel = "packages/coding-agent/CHANGELOG.md";
			const base = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Shared entry",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, base, "chore: base");

			await runGit(repo, ["checkout", "-b", "branch-a"]);
			await commitFile(repo, changelogRel, base.replace("- Shared entry", "- Shared entry (branch A)"), "fix: a");

			await runGit(repo, ["checkout", "main"]);
			await commitFile(repo, changelogRel, base.replace("- Shared entry", "- Shared entry (main)"), "fix: main");

			const merge = await runGit(repo, ["merge", "branch-a"], true);
			expect(merge.exitCode).not.toBe(0);

			const conflicted = await Bun.file(path.join(repo, changelogRel)).text();
			expect(conflicted).toContain("<<<<<<< ours");
			expect(conflicted).toContain("=======");
			expect(conflicted).toContain(">>>>>>> theirs");
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("fix-changelogs.ts --branch <base> promotes misplaced branch additions without modifying historical formatting", async () => {
		const repo = await initTempRepo();
		try {
			const changelogRel = "packages/coding-agent/CHANGELOG.md";
			const base = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased entry",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"",
				"## [19.4.0] - 2026-11-20",
				"",
				"### Fixed",
				"",
				"- Quirky   historical   item",
				"",
				"   - Indented historical entry",
				"",
				ARCHIVE_FOOTER,
				"",
			].join("\n");
			await commitFile(repo, changelogRel, base, "chore: base");

			await runGit(repo, ["checkout", "-b", "poisoned-pr"]);
			const poisoned = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased entry",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Added",
				"",
				"- Misplaced branch feature",
				"",
				"### Fixed",
				"",
				"- Released fix",
				"- Misplaced branch fix",
				"",
				"## [19.4.0] - 2026-11-20",
				"",
				"### Fixed",
				"",
				"- Quirky   historical   item",
				"",
				"   - Indented historical entry",
				"",
				ARCHIVE_FOOTER,
				"",
			].join("\n");
			await commitFile(repo, changelogRel, poisoned, "fix: poisoned branch commit");

			const proc = await $`bun ${FIX_SCRIPT} --branch main --repo-root ${repo}`.quiet().nothrow();
			expect(proc.exitCode).toBe(0);

			const repaired = await Bun.file(path.join(repo, changelogRel)).text();
			expect(repaired).toBe(
				[
					"# Changelog",
					"",
					"## [Unreleased]",
					"",
					"### Added",
					"",
					"- Misplaced branch feature",
					"",
					"### Fixed",
					"",
					"- Clean unreleased entry",
					"- Misplaced branch fix",
					"",
					"## [19.5.0] - 2026-12-01",
					"",
					"### Fixed",
					"",
					"- Released fix",
					"",
					"## [19.4.0] - 2026-11-20",
					"",
					"### Fixed",
					"",
					"- Quirky   historical   item",
					"",
					"   - Indented historical entry",
					"",
					ARCHIVE_FOOTER,
					"",
				].join("\n"),
			);
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("merge-changelog.ts --install configures local git config and --if-git-repo skips outside git", async () => {
		const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-merge-changelog-nogit-"));
		const repo = await fs.mkdtemp(path.join(os.tmpdir(), "omp-merge-changelog-install-"));
		try {
			const skipProc = await $`bun ${MERGE_SCRIPT} --install --if-git-repo`.cwd(nonGitDir).quiet().nothrow();
			expect(skipProc.exitCode).toBe(0);

			const failProc = await $`bun ${MERGE_SCRIPT} --install`.cwd(nonGitDir).quiet().nothrow();
			expect(failProc.exitCode).toBe(1);

			await runGit(repo, ["init", "-b", "main"]);
			await Bun.write(path.join(repo, ".gitattributes"), "packages/*/CHANGELOG.md merge=union\n");
			const beforeAttr = await runGit(repo, ["check-attr", "merge", "packages/coding-agent/CHANGELOG.md"]);
			expect(beforeAttr.stdout.trim()).toBe("packages/coding-agent/CHANGELOG.md: merge: union");

			const installProc = await $`bun ${MERGE_SCRIPT} --install`.cwd(repo).quiet().nothrow();
			expect(installProc.exitCode).toBe(0);

			const driver = await runGit(repo, ["config", "--local", "--get", "merge.changelog.driver"]);
			expect(driver.stdout.trim()).toBe(MERGE_DRIVER_CMD);

			const afterAttr = await runGit(repo, ["check-attr", "merge", "packages/coding-agent/CHANGELOG.md"]);
			expect(afterAttr.stdout.trim()).toBe("packages/coding-agent/CHANGELOG.md: merge: changelog");

			// Re-running --install is idempotent and does not duplicate the info/attributes line.
			const reinstallProc = await $`bun ${MERGE_SCRIPT} --install`.cwd(repo).quiet().nothrow();
			expect(reinstallProc.exitCode).toBe(0);
			const infoAttrs = await Bun.file(path.join(repo, ".git", "info", "attributes")).text();
			expect(infoAttrs.split("\n").filter(line => line.trim() === CHANGELOG_ATTRIBUTES_LINE)).toHaveLength(1);
		} finally {
			await fs.rm(nonGitDir, { recursive: true, force: true });
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("merge-changelog.ts CLI handles --help, rejects unknown --install flags, and surfaces fatal fallback exit codes", async () => {
		const helpProc = await $`bun ${MERGE_SCRIPT} --help`.quiet().nothrow();
		expect(helpProc.exitCode).toBe(0);
		expect(helpProc.stdout.toString()).toContain("Usage: bun scripts/merge-changelog.ts");

		const badInstallProc = await $`bun ${MERGE_SCRIPT} --install --unknown-flag`.quiet().nothrow();
		expect(badInstallProc.exitCode).toBe(2);
		expect(badInstallProc.stderr.toString()).toContain("Unknown argument(s) for --install: --unknown-flag");

		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-merge-changelog-missing-"));
		try {
			const missingProc =
				await $`bun ${MERGE_SCRIPT} ${path.join(dir, "missing-base.md")} ${path.join(dir, "missing-ours.md")} ${path.join(dir, "missing-theirs.md")}`
					.quiet()
					.nothrow();
			expect(missingProc.exitCode).toBeGreaterThanOrEqual(128);
			expect(missingProc.stderr.toString().length).toBeGreaterThan(0);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	test("keeps changelog unmerged in git when release cut conflicts semantically with unreleased edit (F4)", async () => {
		const repo = await initTempRepo();
		try {
			const changelogRel = "packages/coding-agent/CHANGELOG.md";
			const base = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Context one",
				"- Context two",
				"- Context three",
				"- Shared bullet",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, base, "chore: base");

			// Branch edits Shared bullet in [Unreleased]
			await runGit(repo, ["checkout", "-b", "feature-edit"]);
			await commitFile(
				repo,
				changelogRel,
				base.replace("- Shared bullet", "- Shared bullet (edited on branch)"),
				"docs: edit shared bullet",
			);

			// Main cuts 19.6.0 above ### Fixed (non-overlapping textual hunks so plain merge-file would exit 0)
			await runGit(repo, ["checkout", "main"]);
			await commitFile(
				repo,
				changelogRel,
				base.replace("## [Unreleased]\n\n### Fixed", "## [Unreleased]\n\n## [19.6.0] - 2026-12-10\n\n### Fixed"),
				"chore: release 19.6.0",
			);

			const merge = await runGit(repo, ["merge", "feature-edit"], true);
			expect(merge.exitCode).not.toBe(0);
			expect(merge.stderr).toContain(`merge-changelog: `);
			expect(merge.stderr).toContain(changelogRel);

			const unmerged = await runGit(repo, ["ls-files", "-u"]);
			expect(unmerged.stdout).toContain(changelogRel);
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("fix-changelogs.ts --branch main ignores historical corrections in mixed replace+add hunks (F6) and handles diff prefix configs (F10)", async () => {
		const repo = await initTempRepo();
		try {
			const changelogRel = "packages/coding-agent/CHANGELOG.md";
			const base = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased entry",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"- Untouched historical fix",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, base, "chore: base");

			await runGit(repo, ["checkout", "-b", "mixed-and-pure"]);
			const updated = [
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Fixed",
				"",
				"- Clean unreleased entry",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- New misplaced fix",
				"- Corrected old fix",
				"- Untouched historical fix",
				"",
				"### Added",
				"",
				"- Pure misplaced feature",
				"",
			].join("\n");
			await commitFile(repo, changelogRel, updated, "fix: mixed edit and pure misplaced addition");

			// Test with diff.noPrefix=true (F10)
			await runGit(repo, ["config", "diff.noPrefix", "true"]);
			const noPrefixProc = await $`bun ${FIX_SCRIPT} --branch main --repo-root ${repo}`.quiet().nothrow();
			expect(noPrefixProc.exitCode).toBe(0);

			const afterNoPrefix = await Bun.file(path.join(repo, changelogRel)).text();
			expect(afterNoPrefix).toBe(
				[
					"# Changelog",
					"",
					"## [Unreleased]",
					"",
					"### Added",
					"",
					"- Pure misplaced feature",
					"",
					"### Fixed",
					"",
					"- Clean unreleased entry",
					"",
					"## [19.5.0] - 2026-12-01",
					"",
					"### Fixed",
					"",
					"- New misplaced fix",
					"- Corrected old fix",
					"- Untouched historical fix",
					"",
				].join("\n"),
			);

			// Also verify diff.mnemonicPrefix=true (F10) when resetting and adding a pure misplaced fix
			await runGit(repo, ["checkout", "--", changelogRel]);
			await runGit(repo, ["config", "--unset", "diff.noPrefix"]);
			await runGit(repo, ["config", "diff.mnemonicPrefix", "true"]);
			const mnemonicProc = await $`bun ${FIX_SCRIPT} --branch main --repo-root ${repo}`.quiet().nothrow();
			expect(mnemonicProc.exitCode).toBe(0);
			const afterMnemonic = await Bun.file(path.join(repo, changelogRel)).text();
			expect(afterMnemonic).toBe(afterNoPrefix);
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});

	test("merges identical multi-item rewrites in one category alongside independent additions in another", () => {
		const base = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Fixed",
			"",
			"- Internal fix one",
			"- Internal fix two",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const ours = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Feature from ours",
			"",
			"### Fixed",
			"",
			"- Consolidated fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const theirs = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"### Added",
			"",
			"- Feature from theirs",
			"",
			"### Fixed",
			"",
			"- Consolidated fix",
			"",
			"## [19.5.0] - 2026-12-01",
			"",
			"### Fixed",
			"",
			"- Old fix",
			"",
		].join("\n");

		const result = mergeChangelogContent(base, ours, theirs);
		expect(result.status).toBe("merged");
		if (result.status !== "merged") return;
		expect(result.content).toBe(
			[
				"# Changelog",
				"",
				"## [Unreleased]",
				"",
				"### Added",
				"",
				"- Feature from ours",
				"- Feature from theirs",
				"",
				"### Fixed",
				"",
				"- Consolidated fix",
				"",
				"## [19.5.0] - 2026-12-01",
				"",
				"### Fixed",
				"",
				"- Old fix",
				"",
			].join("\n"),
		);
	});

	test("MERGE_DRIVER_CMD falls back to git merge-file with conflict markers when scripts/merge-changelog.ts is absent", async () => {
		const repo = await initTempRepo();
		try {
			await runGit(repo, ["config", "merge.changelog.driver", MERGE_DRIVER_CMD]);
			const changelogRel = "packages/coding-agent/CHANGELOG.md";
			const base = ["# Changelog", "", "## [Unreleased]", "", "### Fixed", "", "- Shared bullet", ""].join("\n");
			await commitFile(repo, changelogRel, base, "chore: base");

			await runGit(repo, ["checkout", "-b", "branch-a"]);
			await commitFile(repo, changelogRel, base.replace("- Shared bullet", "- Shared bullet (A)"), "fix: a");

			await runGit(repo, ["checkout", "main"]);
			await commitFile(repo, changelogRel, base.replace("- Shared bullet", "- Shared bullet (main)"), "fix: main");

			// Neither branch has scripts/merge-changelog.ts in the working tree; driver must fall back cleanly
			const merge = await runGit(repo, ["merge", "branch-a"], true);
			expect(merge.exitCode).not.toBe(0);

			const conflicted = await Bun.file(path.join(repo, changelogRel)).text();
			expect(conflicted).toContain("<<<<<<< ours");
			expect(conflicted).toContain("- Shared bullet (main)");
			expect(conflicted).toContain("=======");
			expect(conflicted).toContain("- Shared bullet (A)");
			expect(conflicted).toContain(">>>>>>> theirs");
		} finally {
			await fs.rm(repo, { recursive: true, force: true });
		}
	});
});
