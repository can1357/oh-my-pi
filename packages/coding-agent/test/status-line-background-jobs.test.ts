/**
 * The status line's background-job badge: running jobs beside the running
 * subagents, a task job counted as its agent, each count named by its icon
 * or, without one, in words.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AsyncJobType } from "@oh-my-pi/pi-coding-agent/async";
import { loadThemeJsonSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme } from "@oh-my-pi/pi-tui/theme/theme";
import { ensureTheme } from "../src/ui/theme/service";
import { disposeStatusLines, statusFacts, statusLine, statusSession, statusText } from "./helpers/session-status-line";
import { bar, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
});

describe("status-line background-job badge", () => {
	it.each<{ name: string; jobs: AsyncJobType[]; subagents: string[]; expected: { subagents: number; jobs: number } }>([
		{
			name: "counts non-task jobs without duplicating running task subagents",
			jobs: ["task", "bash", "eval"],
			subagents: ["task-0"],
			expected: { subagents: 1, jobs: 2 },
		},
		{
			name: "counts a queued task job as its agent before that is registered",
			jobs: ["task"],
			subagents: [],
			expected: { subagents: 1, jobs: 0 },
		},
	])("$name", ({ jobs, subagents, expected }) => {
		const running = jobs.map((type, index) => ({
			id: `${type}-${index}`,
			type,
			status: "running",
			label: `${type} ${index}`,
			startTime: index,
			agentId: type === "task" ? `${type}-${index}` : undefined,
		}));
		const line = statusLine(statusSession({ getAsyncJobSnapshot: () => ({ running }) }), {
			preset: "custom",
			leftSegments: [],
			rightSegments: [],
		});
		line.setRunningSubagents(subagents);
		expect(line.facts()).toMatchObject(expected);
	});

	it.each<{ name: string; overrides: Record<string, string>; subagents: number; jobs: number; expected: string }>([
		{ name: "draws both icons", overrides: {}, subagents: 3, jobs: 6, expected: "AG 3 · bg 6" },
		{
			name: "names both kinds when the theme blanks both icons",
			overrides: { "icon.agents": "", "icon.job": "" },
			subagents: 3,
			jobs: 6,
			expected: "3 agents · 6 jobs",
		},
		{
			name: "names only the kind whose icon the theme blanks",
			overrides: { "icon.job": "" },
			subagents: 2,
			jobs: 1,
			expected: "AG 2 · 1 job",
		},
	])("$name", ({ overrides, subagents, jobs, expected }) => {
		ensureTheme();
		const restore = currentTheme();
		setCurrentTheme(
			createTheme({
				...loadThemeJsonSync("dark"),
				symbols: { preset: "ascii", overrides: { "sep.dot": " · ", ...overrides } },
			}),
		);
		try {
			expect(statusText(bar([]), statusFacts({ subagents, jobs })).trim()).toBe(expected);
		} finally {
			setCurrentTheme(restore);
		}
	});
});
