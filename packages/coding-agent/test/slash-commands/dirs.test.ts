import { describe, expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { printRows } from "@oh-my-pi/pi-coding-agent/ui/print-rows";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

const sessionManager = {
	getCwd: () => "/work/app",
	getAdditionalDirectories: () => ["/work/lib", "/work/docs"],
};

describe("/dirs", () => {
	// #21536: the listing went to a status toast, which natively is one row and expires after 2.4s.
	test("shows the workspace directories as a report in the TUI", async () => {
		const reports: { title: string; rows: string[] }[] = [];
		const h = tuiSlash({
			session: { sessionManager },
			sessionManager,
			showCommandReport: (options: { title: string; body: () => JSXNode }) => {
				const rows = printRows(options.body, 100).map(row => stripVTControlCharacters(row).trimEnd());
				reports.push({ title: options.title, rows });
			},
		});

		await h.run("/dirs");

		expect(h.showStatus).not.toHaveBeenCalled();
		expect(reports).toEqual([
			{
				title: "Workspace Directories",
				rows: ["/work/app (working directory)", "/work/lib", "/work/docs"],
			},
		]);
	});

	test("prints the workspace directories where the host has no report surface", async () => {
		const h = acpSlash({}, { sessionManager } as never);

		await h.run("/dirs");

		expect(h.printed()).toBe(
			["Workspace directories:", "  /work/app (working directory)", "  /work/lib", "  /work/docs"].join("\n"),
		);
	});
});
