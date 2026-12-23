import { describe, expect, it, vi } from "bun:test";
import {
	CHANGELOG_COMMAND_USAGE,
	getChangelogPath,
	parseChangelog,
	RECENT_CHANGELOG_ENTRY_LIMIT,
} from "@oh-my-pi/pi-coding-agent/utils/changelog";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

async function printedHeadings(input: string): Promise<string[]> {
	const h = acpSlash({});
	await h.run(input);
	return h.printed().match(/^## \[[^\]]+\]/gm) ?? [];
}

describe("/changelog", () => {
	it("shows the recent default, one release for bare last, N releases for last N, and all for full", async () => {
		const all = await parseChangelog(getChangelogPath());
		expect(all.length).toBeGreaterThan(RECENT_CHANGELOG_ENTRY_LIMIT);
		const headings = all.map(entry => `## [${entry.major}.${entry.minor}.${entry.patch}]`);
		expect(await printedHeadings("/changelog")).toEqual(headings.slice(0, RECENT_CHANGELOG_ENTRY_LIMIT));
		expect(await printedHeadings("/changelog last")).toEqual(headings.slice(0, 1));
		expect(await printedHeadings("/changelog last 2")).toEqual(headings.slice(0, 2));
		expect(await printedHeadings("/changelog full")).toEqual(headings);
	});

	it.each([
		["/changelog last 0", "positive integer"],
		["/changelog yesterday", CHANGELOG_COMMAND_USAGE],
	])("rejects %j", async (input, message) => {
		const h = acpSlash({});
		await h.run(input);
		expect(h.printed()).toContain(message);
	});

	it("forwards TUI args and clears the editor", async () => {
		const h = tuiSlash({ handleChangelogCommand: vi.fn(async () => {}) });
		expect(await h.run("/changelog last 3")).toBe(true);
		expect(h.handleChangelogCommand).toHaveBeenCalledWith("last 3");
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});
