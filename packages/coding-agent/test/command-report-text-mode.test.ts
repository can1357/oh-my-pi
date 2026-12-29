import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { jsx } from "@oh-my-pi/pi-tui";
import { getAgentDir, getMCPConfigPath, getProjectDir, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { useModeHarness } from "./helpers/tcodingagen19";

const ROWS = 32;

/** The viewport row showing `text` (blocks are indented), or -1. */
const rowOf = (screen: string[], text: string) => screen.findIndex(row => row.trim() === text);
const shows = (screen: string[], text: string) => screen.some(row => row.includes(text));

describe("text-mode command reports on a real terminal core", () => {
	const h = useModeHarness({ terminal: { columns: 120, rows: ROWS }, settingsOverrides: { "git.enabled": false } });

	async function mountTranscript(rows: number): Promise<string> {
		// init() defers startup work (status bar finish, prewarms) behind a quiet timer that ends with the
		// model-connection prewarm. Let it land first, or its status repaint falls between a baseline and its check.
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		await h.mode.init({ suppressWelcomeIntro: true });
		void h.mode.getUserInput();
		await startupRan.promise;
		await h.term.settle();
		for (let i = 0; i < rows; i++) h.mode.present(() => jsx("text", { text: `TRANSCRIPT ${i}` }));
		const last = `TRANSCRIPT ${rows - 1}`;
		await h.term.waitFor(screen => rowOf(screen, last) !== -1);
		await h.term.settle();
		return last;
	}

	async function runCommand(command: string, shown: string): Promise<void> {
		h.term.type(command);
		await h.term.waitFor(screen => shows(screen, command));
		h.term.press("enter");
		await h.term.waitFor(screen => shows(screen, shown));
	}

	it.each([5, 40])(
		"opens `/changelog full` as a scrollable full-screen page and Esc returns to the untouched screen (%i transcript rows)",
		async rows => {
			const last = await mountTranscript(rows);
			const before = rowOf(h.term.screen(), last);
			await runCommand("/changelog full", "Full Changelog");
			expect(shows(h.term.screen(), "PgUp/PgDn scroll")).toBe(true);
			expect(rowOf(h.term.screen(), last)).toBe(-1);
			const page = h.term.screen().join("\n");
			h.term.press("pagedown");
			await h.term.waitFor(screen => screen.join("\n") !== page);
			expect(shows(h.term.screen(), "Full Changelog")).toBe(true);

			h.term.press("escape");
			await h.term.waitFor(screen => !shows(screen, "Full Changelog"));
			expect(rowOf(h.term.screen(), last)).toBe(before);
			// Nothing of the page reached the main screen, and no transcript row was duplicated.
			const buffer = [...h.term.scrollback(), ...h.term.screen()];
			expect(buffer.filter(row => row.trim() === last)).toHaveLength(1);
			expect(shows(buffer, "Full Changelog")).toBe(false);
		},
	);

	it("shows a report that fits above the editor like /btw and Esc takes it away", async () => {
		const last = await mountTranscript(40);
		// Typing the command opens the autocomplete menu, which pushes transcript rows into history
		// for good; open and close it once so the baseline already has that shift.
		h.term.type("/tools");
		await h.term.waitFor(screen => shows(screen, "Open debug tools selector"));
		for (let i = 0; i < "/tools".length; i++) h.term.press("backspace");
		await h.term.waitFor(screen => !shows(screen, "Open debug tools selector"));
		await h.term.settle();
		const lastRow = rowOf(h.term.screen(), last);
		await runCommand("/tools", "Available Tools");
		expect(shows(h.term.screen(), "to close")).toBe(true);
		// Inline: on the main screen, covering the live transcript rows; none of it reaches history.
		expect(h.term.engine.isMainScreen).toBe(true);
		expect(shows(h.term.scrollback(), "Available Tools")).toBe(false);

		h.term.press("escape");
		await h.term.waitFor(screen => !shows(screen, "Available Tools"));
		expect(rowOf(h.term.screen(), last)).toBe(lastRow);
	});

	it.each([
		[3, "leaves it in place"],
		[40, "clips its top rows"],
	])("draws a docked report under the transcript rows that still fit (%i transcript rows: %s)", async rows => {
		const last = await mountTranscript(rows);
		const before = h.term.screen();
		const scrolled = h.term.scrollback().length;
		await runCommand("/ssh help", "SSH Host Management");
		const screen = h.term.screen();
		const reportTop = screen.findIndex(row => row.includes("SSH Host Management"));
		// The transcript's tail stays on screen, the report right under it.
		expect(rowOf(screen, last)).toBe(reportTop - 1);
		if (rows === 3) expect(rowOf(screen, last)).toBe(rowOf(before, last));
		else expect(rowOf(screen, "TRANSCRIPT 38")).toBe(reportTop - 3);
		// The rows it covers are not moved into history: closing it brings the screen back as it was.
		expect(h.term.scrollback()).toHaveLength(scrolled);

		h.term.press("escape");
		await h.term.waitFor(screen => !shows(screen, "SSH Host Management"));
		expect(h.term.screen()).toEqual(before);
	});

	it("lists a server force-enabled by the user allowlist as active", async () => {
		const projectDir = h.dir;
		const originalProjectDir = getProjectDir();
		const originalAgentDir = getAgentDir();
		const agentDir = path.join(projectDir, "agent");
		setProjectDir(projectDir);
		setAgentDir(agentDir);
		try {
			await fs.mkdir(agentDir, { recursive: true });
			await Bun.write(
				getMCPConfigPath("project", projectDir),
				JSON.stringify({
					mcpServers: {
						github: { type: "http", url: "https://example.test/mcp", enabled: false },
					},
				}),
			);
			await Bun.write(getMCPConfigPath("user", projectDir), JSON.stringify({ enabledServers: ["github"] }));
			await mountTranscript(40);
			await runCommand("/mcp list", "MCP Servers");
			const screen = h.term.screen().join("\n");
			expect(screen).toContain("github");
			expect(screen).not.toContain("inactive");
		} finally {
			setProjectDir(originalProjectDir);
			setAgentDir(originalAgentDir);
		}
	});

	it.each([
		["/mcp help", "MCP Server Management"],
		["/mcp list", "MCP Servers"],
		["/ssh help", "SSH Host Management"],
		["/ssh list", "SSH Hosts"],
	])("`%s` reports outside the transcript and Esc takes it away", async (command, title) => {
		const last = await mountTranscript(40);
		const lastRow = rowOf(h.term.screen(), last);
		const blocks = h.mode.shell.transcript.blocks().length;
		await runCommand(command, title);
		expect(h.mode.shell.transcript.blocks()).toHaveLength(blocks);

		h.term.press("escape");
		await h.term.waitFor(screen => !shows(screen, title));
		expect(rowOf(h.term.screen(), last)).toBe(lastRow);
		const buffer = [...h.term.scrollback(), ...h.term.screen()];
		expect(shows(buffer, title)).toBe(false);
	});
});
