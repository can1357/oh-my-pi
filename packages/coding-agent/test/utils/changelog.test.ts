/**
 * Startup changelog: first-run/untrusted markers persist the current version without replaying
 * history; returning users see a bounded slice (latest unseen releases, byte-capped); explicit
 * full rendering stays unbounded; the last-seen marker is a plain file in the agent dir.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { cfgStartupChangelogMode } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { TempDir, VERSION } from "@oh-my-pi/pi-utils";
import { lookup } from "../../src/config/registry";
import { Settings } from "../../src/config/settings";
import {
	CHANGELOG_COMMAND_USAGE,
	type ChangelogEntry,
	DEFAULT_LAST_CHANGELOG_COUNT,
	formatStartupChangelogSummary,
	getNewEntries,
	parseChangelog,
	parseChangelogView,
	RECENT_CHANGELOG_ENTRY_LIMIT,
	readLastChangelogVersion,
	renderChangelogEntries,
	resolveStartupChangelogForDisplay,
	STARTUP_CHANGELOG_FULL_HINT,
	STARTUP_CHANGELOG_MAX_BYTES,
	selectChangelogEntries,
	selectStartupChangelog,
	writeLastChangelogVersion,
} from "../../src/utils/changelog";

const CURRENT_VERSION = "2.0.0";

function release(version: string, body: string): ChangelogEntry {
	const [major, minor, patch] = version.split(".").map(Number);
	return { major: major!, minor: minor!, patch: patch!, content: `## [${version}] - 2026-07-11\n\n${body.trimEnd()}` };
}
const added = (version: string, text: string) => release(version, `### Added\n\n- ${text}`);
const firstHeading = (markdown: string | undefined) => markdown?.match(/## \[(\d+\.\d+\.\d+)\]/)?.[1];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});
function agentDir(): string {
	const dir = TempDir.createSync("@omp-changelog-marker-");
	dirs.push(dir);
	return dir.path();
}

describe("startup changelog mode settings", () => {
	test.each([
		["collapseChangelog: true\n", "summary"],
		["collapseChangelog: false\n", "expanded"],
		// An explicit new mode wins over the legacy key.
		["collapseChangelog: false\nstartup:\n  changelogMode: hidden\n", "hidden"],
	] as const)("migrates the legacy raw key out of the public schema: %p → %p", async (config, mode) => {
		expect(lookup("collapseChangelog")).toBeUndefined();
		const dir = agentDir();
		await Bun.write(`${dir}/config.yml`, config);
		const settings = await Settings.loadReadOnly({ cwd: dir, agentDir: dir });
		expect(cfgStartupChangelogMode.get(settings)).toBe(mode);
	});
});

describe("parseChangelogView", () => {
	test.each([
		["", { kind: "recent", count: RECENT_CHANGELOG_ENTRY_LIMIT }],
		["full", { kind: "full" }],
		["last", { kind: "last", count: DEFAULT_LAST_CHANGELOG_COUNT }],
		["LAST 2", { kind: "last", count: 2 }],
		["yesterday", { error: CHANGELOG_COMMAND_USAGE }],
		["last 0", { error: `${CHANGELOG_COMMAND_USAGE} (N must be a positive integer)` }],
	] as const)("maps %p", (args, view) => {
		expect(parseChangelogView(args)).toEqual(view);
	});

	test("slices last N and leaves an oversized count to the caller title", () => {
		const entries = [release("1.0.3", "c"), release("1.0.2", "b"), release("1.0.1", "a")];
		const select = (args: string) => {
			const view = parseChangelogView(args);
			if ("error" in view) throw new Error(view.error);
			return selectChangelogEntries(entries, view).map(entry => entry.patch);
		};
		expect(select("last 2")).toEqual([3, 2]);
		expect(select("last 999999")).toEqual([3, 2, 1]);
	});
});

describe("selectStartupChangelog", () => {
	const history = [added("2.0.0", "Current."), added("1.9.0", "Previous."), added("1.8.0", "Older.")];

	test.each([
		// Missing, empty, malformed or unreadable-equivalent markers are a first run.
		[undefined, true],
		["", true],
		["not-a-semver", true],
		["1.9", true],
		[" 1.9.0 ", true],
		// Already at the current version: nothing to render or rewrite.
		[CURRENT_VERSION, false],
	])("renders nothing for marker %p (persists the version: %p)", (marker, persist) => {
		const selection = selectStartupChangelog(history, marker, CURRENT_VERSION);
		expect(selection).toMatchObject({
			markdown: undefined,
			persistCurrentVersion: persist,
			truncated: false,
			selectedEntries: 0,
		});
	});

	test("selects at most the three newest unseen releases for an older marker", () => {
		const unseen = [5, 4, 3, 2, 1].map(patch => added(`1.0.${patch}`, `Unseen ${patch}.`));
		const selection = selectStartupChangelog([...unseen, added("1.0.0", "Already seen.")], "1.0.0", "1.0.5");
		expect(selection).toMatchObject({
			persistCurrentVersion: true,
			truncated: false,
			selectedEntries: RECENT_CHANGELOG_ENTRY_LIMIT,
			totalUnseenEntries: 5,
			latestVersion: "1.0.5",
			groups: [{ name: "Added", items: ["- Unseen 5.", "- Unseen 4.", "- Unseen 3."] }],
		});
		expect(firstHeading(selection.markdown)).toBe("1.0.5");
		for (const shown of ["1.0.4", "1.0.3"]) expect(selection.markdown).toContain(`## [${shown}]`);
		for (const hidden of ["1.0.2", "1.0.1", "1.0.0"]) expect(selection.markdown).not.toContain(`## [${hidden}]`);
	});

	const half = "x".repeat(Math.ceil(STARTUP_CHANGELOG_MAX_BYTES / 2));
	test.each([
		["one oversized release", [added("1.0.4", `${"x".repeat(STARTUP_CHANGELOG_MAX_BYTES * 2)}\nTAIL`)], 1],
		[
			"aggregate releases past the byte budget",
			[
				added("1.0.4", `Four ${half}`),
				added("1.0.3", `Three ${half}\nTAIL`),
				added("1.0.2", `Two ${half}`),
				added("1.0.1", "Seen."),
			],
			RECENT_CHANGELOG_ENTRY_LIMIT,
		],
	])("caps %s and appends the full-changelog hint", (_name, entries, selected) => {
		const selection = selectStartupChangelog(entries, "1.0.1", "1.0.4");
		expect(selection).toMatchObject({ persistCurrentVersion: true, selectedEntries: selected, truncated: true });
		expect(firstHeading(selection.markdown)).toBe("1.0.4");
		expect(selection.markdown).toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(selection.markdown).not.toContain("TAIL");
		expect(Buffer.byteLength(selection.markdown ?? "")).toBeLessThanOrEqual(STARTUP_CHANGELOG_MAX_BYTES);
	});
});

describe("formatStartupChangelogSummary", () => {
	test("summarizes selected releases and points to omitted history", () => {
		const selection = selectStartupChangelog(
			[
				release("2.0.0", "### Added\n\n- First addition.\n- Second addition.\n\n### Fixed\n\n- A fix."),
				release("1.9.0", "### Changed\n\n- A behavior change."),
				release("1.8.0", "### Security\n\n- A security improvement."),
				release("1.7.0", "### Fixed\n\n- An earlier fix."),
				added("1.6.0", "Already seen."),
			],
			"1.6.0",
			"2.0.0",
		);
		expect(formatStartupChangelogSummary(selection)).toBe(
			"Updated to v2.0.0 · 5 changes across 3 releases\n2 added · 1 changed · 1 fixed · 1 security · +1 earlier release · Use /changelog full for history.",
		);
	});

	test("uses the recent-details hint when every unseen release is represented", () => {
		const selection = selectStartupChangelog(
			[release("2.0.0", "### Breaking Changes\n\n- Removed the old wire format.")],
			"1.0.0",
			"2.0.0",
		);
		expect(formatStartupChangelogSummary(selection)).toBe(
			"Updated to v2.0.0 · 1 change in 1 release\n1 breaking change · Use /changelog for details.",
		);
	});
});

describe("parseChangelog", () => {
	test("reads current source release data and filters versions newer than the previous release", async () => {
		const [latest, previous] = await parseChangelog(undefined);
		// A release without user-facing changes gets no section, so the newest may lag VERSION but never lead it.
		const version = (entry: ChangelogEntry) => `${entry.major}.${entry.minor}.${entry.patch}`;
		expect(latest!.content).toContain(`## [${version(latest!)}]`);
		const entries = [latest!, previous!];
		expect(getNewEntries(entries, VERSION)).toEqual([]);
		expect(getNewEntries(entries, version(previous!))).toEqual([latest!]);
	});
});

describe("renderChangelogEntries", () => {
	test("renders complete history when no maxBytes cap is passed", () => {
		const large = "y".repeat(STARTUP_CHANGELOG_MAX_BYTES);
		const rendered = renderChangelogEntries(
			["3.0.0", "2.0.0", "1.0.0"].map(version => added(version, `${large}\nEND-${version}`)),
		);
		expect(firstHeading(rendered.markdown)).toBe("3.0.0");
		expect(rendered.truncated).toBe(false);
		for (const version of ["3.0.0", "2.0.0", "1.0.0"]) expect(rendered.markdown).toContain(`END-${version}`);
		expect(rendered.markdown).not.toContain(STARTUP_CHANGELOG_FULL_HINT);
		expect(Buffer.byteLength(rendered.markdown)).toBeGreaterThan(STARTUP_CHANGELOG_MAX_BYTES);
	});
});

describe("last changelog marker", () => {
	test("reads a missing marker as undefined and writes the current version in the supplied agent dir", async () => {
		const dir = agentDir();
		expect(await readLastChangelogVersion(dir)).toBeUndefined();
		await writeLastChangelogVersion(CURRENT_VERSION, dir);
		expect(await readLastChangelogVersion(dir)).toBe(CURRENT_VERSION);
		expect(await Bun.file(`${dir}/last-changelog-version`).text()).toBe(CURRENT_VERSION);
	});

	test.each([
		["1.0.0", CURRENT_VERSION],
		["3.0.0", "3.0.0"],
	])("hidden mode suppresses display and advances marker %p only for upgrades", async (lastVersion, after) => {
		const dir = agentDir();
		await writeLastChangelogVersion(lastVersion, dir);
		const display = await resolveStartupChangelogForDisplay({
			mode: "hidden",
			currentVersion: CURRENT_VERSION,
			lastVersion,
			agentDir: dir,
		});
		expect(display).toBeUndefined();
		expect(await readLastChangelogVersion(dir)).toBe(after);
	});

	test("summary mode keeps the last unseen release of a changelog that ends in a newline", async () => {
		const dir = agentDir();
		const changelogPath = `${dir}/CHANGELOG.md`;
		const history = [added("2.0.0", "Newest."), release("1.5.0", "### Fixed\n\n- Last section.")];
		await Bun.write(changelogPath, `# Changelog\n\n${history.map(entry => entry.content).join("\n\n")}\n`);

		const selection = await resolveStartupChangelogForDisplay({
			mode: "summary",
			currentVersion: CURRENT_VERSION,
			lastVersion: "1.0.0",
			changelogPath,
			agentDir: dir,
		});
		expect(selection?.totalUnseenEntries).toBe(2);
		expect(selection?.markdown).toContain("## [1.5.0]");
		expect(selection?.markdown).toContain("- Last section.");
	});
});
