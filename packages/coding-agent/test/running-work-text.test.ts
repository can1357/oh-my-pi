/**
 * Running agents and jobs in text: each kind's icon and count where a row draws them, words where
 * something reads them.
 */
import { describe, expect, it } from "bun:test";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { ThemeSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { describeAwaitedWork, describeRunningWork } from "../src/modes/view-model/overlays/running-subagent-badge";

const ascii = loadThemeSync("dark", { symbolPreset: "ascii" }).symbols;

describe("describeRunningWork", () => {
	it.each([
		["only agents", { agents: 3, jobs: 0 }, "AG 3", "3 agents"],
		["only jobs", { agents: 0, jobs: 6 }, "bg 6", "6 jobs"],
		["both", { agents: 3, jobs: 6 }, "AG 3, bg 6", "3 agents and 6 jobs"],
		["one of each", { agents: 1, jobs: 1 }, "AG 1, bg 1", "1 agent and 1 job"],
		["neither", { agents: 0, jobs: 0 }, undefined, undefined],
	])("%s: the theme's symbols, or words without them", (_name, work, shown, words) => {
		expect(describeRunningWork(work, ascii)).toBe(shown);
		expect(describeRunningWork(work)).toBe(words);
	});

	it.each(["unicode", "nerd"] as const)("draws the %s set's own icons", symbolPreset => {
		const { symbols } = loadThemeSync("dark", { symbolPreset });
		const [agent, job] = [symbols.symbol("icon.agents"), symbols.symbol("icon.job")];
		expect(new Set([agent, job, "AG", "bg", ""]).size).toBe(5);
		expect(describeRunningWork({ agents: 2, jobs: 1 }, symbols)).toBe(`${agent} 2, ${job} 1`);
	});

	it("names a kind whose icon the theme blanks", () => {
		const symbols = new ThemeSymbols({ preset: "ascii", overrides: { "icon.job": "" } });
		expect(describeRunningWork({ agents: 2, jobs: 1 }, symbols)).toBe("AG 2, 1 job");
	});
});

describe("describeAwaitedWork", () => {
	it("counts what the run waits for by icon and the rest in words", () => {
		const jobs = { running: [{ id: "bg_1" }, { id: "server" }], recent: [] };
		expect(describeAwaitedWork({ jobs: ["bg_1"], agents: ["Scout"] }, ["Scout"], jobs, ascii)).toEqual({
			shown: "AG 1, bg 1 · 1 more running",
			words: "1 agent and 1 job · 1 more running",
			drawn: [{ icon: "users" }, "1, ", { icon: "job" }, "1 · 1 more running"],
		});
		expect(describeAwaitedWork({ jobs: [], agents: [] }, [], jobs, ascii)).toBeUndefined();
	});
});
