/**
 * Status-line settings and the live state the bar shows beside them: how a
 * preset and the user's options combine, the facts the app pushes (badges,
 * tree cost, modes, extension statuses), and that git is only probed while
 * git integration is on and a git-backed segment is visible.
 */
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGitEnabled } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { STATUS_LINE_PRESETS } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/presets";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import { effectiveStatusSettings } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	cfgGitEnabled.clearOverride(Settings.instance);
	vi.restoreAllMocks();
});

function makeLine(settings: Partial<StatusLineSettings>) {
	const model = { id: "test-model", name: "Test Model", provider: "test", contextWindow: 100_000, input: ["text"] };
	return statusLine(
		statusSession({
			model,
			state: { messages: [], model },
			sessionManager: { getSessionName: () => "Cache Session" },
		}),
		settings,
	);
}

describe("effective status-line settings", () => {
	it("preserves preset option siblings while user segment options win", () => {
		const effective = effectiveStatusSettings({
			preset: "default",
			segmentOptions: { path: { maxLength: 7 }, git: { showUntracked: false } },
		});
		expect(effective.segmentOptions.path).toEqual({ abbreviate: true, maxLength: 7, stripWorkPrefix: true });
		expect(effective.segmentOptions.git).toMatchObject({
			showBranch: true,
			showStaged: true,
			showUnstaged: true,
			showUntracked: false,
		});
	});

	it("uses custom segment arrays only for the custom preset, falling back to its defaults when unset", () => {
		expect(effectiveStatusSettings({ preset: "default", leftSegments: ["session_name"] }).leftSegments).toEqual(
			STATUS_LINE_PRESETS.default.leftSegments,
		);
		expect(effectiveStatusSettings({ preset: "custom", leftSegments: [], rightSegments: [] })).toMatchObject({
			leftSegments: [],
			rightSegments: [],
		});
		expect(effectiveStatusSettings({ preset: "custom" })).toMatchObject({
			leftSegments: STATUS_LINE_PRESETS.custom.leftSegments,
			rightSegments: STATUS_LINE_PRESETS.custom.rightSegments,
		});
		const text = lineText(makeLine({ preset: "custom", sessionAccent: false }), 120);
		expect(text).toContain("Test Model");
		expect(text).toContain("Cache Session");
	});

	it("does not mutate shared preset segment options", () => {
		const before = structuredClone(STATUS_LINE_PRESETS.default.segmentOptions);
		const line = makeLine({ preset: "default", sessionAccent: false, segmentOptions: { path: { maxLength: 3 } } });
		lineText(line, 12);
		lineText(line, 200);
		expect(STATUS_LINE_PRESETS.default.segmentOptions).toEqual(before);
	});
});

describe("status-line live state", () => {
	it("reads the session tree only while the active preset shows its position", () => {
		cfgGitEnabled.override(Settings.instance, false);
		const getTreePosition = vi.fn(() => ({ ahead: 2 }));
		const session = statusSession({ sessionManager: { getTreePosition } });
		const line = statusLine(session, { preset: "minimal", leftSegments: [], rightSegments: ["tree"] });
		lineText(line);
		expect(getTreePosition).not.toHaveBeenCalled();

		line.previewSettings({ preset: "custom", leftSegments: [], rightSegments: ["tree"] });
		expect(lineText(line)).toContain("2 ahead");

		getTreePosition.mockClear();
		line.setSession(session, "child");
		expect(lineText(line)).not.toContain("2 ahead");
		expect(getTreePosition).not.toHaveBeenCalled();

		line.setSession(session);
		line.previewSettings({ preset: "custom", leftSegments: ["tree"], rightSegments: [] });
		expect(lineText(line)).toContain("2 ahead");
	});

	it("reports running-subagent changes by count, ignoring reordered ids", () => {
		const line = makeLine({ preset: "custom", leftSegments: [], rightSegments: [] });
		expect(line.setRunningSubagents([])).toBe(false);
		expect(line.setRunningSubagents(["sub-1", "sub-2"])).toBe(true);
		expect(line.facts().subagents).toBe(2);
		expect(line.setRunningSubagents(["sub-2", "sub-1"])).toBe(false);
		expect(line.setRunningSubagents(["sub-2"])).toBe(true);
		expect(line.facts().subagents).toBe(1);
	});

	it.each([
		{ segment: "cost", modes: { subagentTreeCost: 0.5 }, text: "(+0.50)" },
		{ segment: "mode", modes: { plan: true }, text: "Plan" },
		{ segment: "mode", modes: { plan: true, planOrchestrate: true }, text: "Plan · orchestrate" },
	] as const)("shows $text in the $segment segment as soon as its mode is set", ({ segment, modes, text }) => {
		const line = makeLine({ preset: "custom", leftSegments: [segment], rightSegments: [] });
		expect(lineText(line)).not.toContain(text);
		line.setModes(modes);
		expect(lineText(line)).toContain(text);
	});

	it("lists extension statuses in key order without their hyperlinks, and drops cleared ones", () => {
		const line = makeLine({
			preset: "custom",
			leftSegments: ["pi", "status", "model"],
			rightSegments: [],
			separator: "powerline-thin",
			showHookStatus: false,
			sessionAccent: false,
			segmentOptions: { model: { showThinkingLevel: false } },
		});
		line.setHookStatus("z-tests", "Tests passing");
		line.setHookStatus("a-indexer", "\x1b]8;;https://example.com\x07Indexer ready\x1b]8;;\x07");

		expect(line.facts().hooks.map(hook => Bun.stripANSI(hook))).toEqual(["Indexer ready", "Tests passing"]);
		const text = lineText(line, 120);
		expect(text).not.toContain("https://example.com");
		expect(text.indexOf("Indexer ready")).toBeGreaterThanOrEqual(0);
		expect(text.indexOf("Indexer ready")).toBeLessThan(text.indexOf("Tests passing"));
		expect(text.indexOf("Tests passing")).toBeLessThan(text.indexOf("Test Model"));

		line.setHookStatus("a-indexer", undefined);
		line.setHookStatus("z-tests", undefined);
		const cleared = lineText(line, 120);
		expect(cleared).not.toContain("Indexer ready");
		expect(cleared).not.toContain("Tests passing");
	});

	it.each([
		{ name: "git integration is disabled", gitEnabled: false, leftSegments: ["git", "pr"] },
		{ name: "no git-backed segment is visible", gitEnabled: true, leftSegments: ["pi"] },
	] as const)("skips git probes when $name", async ({ gitEnabled, leftSegments }) => {
		const repoSpy = spyOn(vcs, "repo");
		const displaySpy = spyOn(vcs, "repoForDisplay");
		if (!gitEnabled) cfgGitEnabled.override(Settings.instance, false);
		lineText(makeLine({ preset: "custom", leftSegments: [...leftSegments], rightSegments: ["session_name"] }));
		await flushStatus();
		expect(repoSpy).not.toHaveBeenCalled();
		expect(displaySpy).not.toHaveBeenCalled();
	});
});
