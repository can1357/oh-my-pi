import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { snapshotJobs } from "../src/async/job-control";
import { AsyncJobManager } from "../src/async/job-manager";
import { resetSettingsForTest, Settings, settings } from "../src/config/settings";
import type { SingleResult, TaskToolDetails } from "../src/task/task-details";
import { cfgTaskShowResolvedModelBadge } from "../src/task/settings";
import type { ToolSession } from "../src/tools";
import type { EvalToolDetails } from "../src/tools/details/eval";
import type { CoordinationDetails, JobSnapshot } from "../src/tools/details/wait";
import { thinkingLevelGlyph } from "../src/ui/tools/agent-common";
import { toolText } from "./helpers/tool-text";

const symbol = (key: string): string => currentTheme().symbols.symbol(key);
const thinking = (level: string): string => thinkingLevelGlyph(symbol, level);
const advisorIcon = (): string => symbol("icon.advisor");

/** A wait card listing `jobs`, expanded (model badges live on its job-tree rows). */
function waitText(jobs: readonly unknown[], options: { width?: number; live?: boolean } = {}): string {
	const details = { op: "wait", jobs } as unknown as CoordinationDetails;
	return toolText({
		name: "wait",
		args: {},
		result: { content: [{ type: "text", text: "Listed background jobs" }], details },
		partial: options.live === true,
		expanded: true,
		width: options.width ?? 160,
	});
}

/** The row of the job whose id or label contains `needle`. */
function rowWith(text: string, needle: string): string {
	const row = text.split("\n").find(line => line.includes(needle));
	if (row === undefined) throw new Error(`no row with ${needle} in:\n${text}`);
	return row;
}

type Job = Partial<Record<keyof JobSnapshot, unknown>>;
const architect = {
	id: "Architect",
	label: "Architect",
	type: "task",
	status: "completed",
	durationMs: 1_234,
	resultText: "done",
} satisfies Job;
const high = {
	resolvedModel: "p/model:high",
	resolvedModelIdentity: "p/model",
	resolvedThinkingLevel: ThinkingLevel.High,
	advisor: true,
};

function badgeOn(enabled: boolean): void {
	cfgTaskShowResolvedModelBadge.override(settings, enabled);
}

describe("resolved model badges", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		cfgTaskShowResolvedModelBadge.clearOverride(settings);
	});

	describe("wait card job rows", () => {
		it("keeps a literal thinking suffix in a completed task's identity with a separate thinking glyph", () => {
			badgeOn(true);
			const identity = "p/model:high";
			const text = waitText([
				{
					...architect,
					...high,
					resolvedModel: `${identity}:high`,
					resolvedModelIdentity: identity,
					advisor: false,
				},
			]);

			expect(text).toContain(`${thinking("high")} ${identity} Architect`);
			expect(text.split(identity).length - 1).toBe(1);
			expect(text).not.toContain(`${identity}:high`);
			expect(text).not.toContain(advisorIcon());
		});

		it("fits a long model badge around the agent name and duration at 60 columns", () => {
			badgeOn(true);
			const identity = "provider/a-very-long-model-name-with-a-distinctive-tail";
			const text = waitText(
				[
					{
						...architect,
						...high,
						status: "running",
						resolvedModel: `${identity}:high`,
						resolvedModelIdentity: identity,
					},
				],
				{ width: 60, live: true },
			);
			const row = rowWith(text, "Architect");

			expect(row).toContain(`${advisorIcon()} Architect`);
			expect(row).toContain(thinking("high"));
			expect(row).toContain("…");
			expect(row.trimEnd()).toEndWith("1.2s");
			for (const line of text.split("\n")) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		});

		it("draws a running job snapshot's model and advisor and keeps them once it settles", async () => {
			badgeOn(true);
			const identity = "p/runtime:max";
			const reported = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<string>();
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			const id = manager.register(
				"task",
				"Architect",
				async ({ reportProgress }) => {
					await reportProgress("running", {
						progress: [
							{
								id: "Architect",
								resolvedModel: `${identity}:max`,
								resolvedModelIdentity: identity,
								resolvedThinkingLevel: ThinkingLevel.Max,
								advisor: true,
							},
						],
					});
					reported.resolve();
					return finish.promise;
				},
				{ id: "Architect" },
			);
			await reported.promise;
			const session = { asyncJobManager: manager } as unknown as ToolSession;
			const prefix = `${thinking("max")} ${identity} ${advisorIcon()} Architect`;
			try {
				const live = waitText(snapshotJobs(session, manager.getAllJobs()), { live: true });
				expect(live).toContain(prefix);
				expect(live.split(identity).length - 1).toBe(1);
				expect(live).not.toContain(`${identity}:max`);

				finish.resolve("finished architecture review");
				await manager.getJob(id)?.promise;
				expect(waitText(snapshotJobs(session, manager.getAllJobs()))).toContain(prefix);
			} finally {
				finish.resolve("done");
				await manager.getJob(id)?.promise;
			}
		});

		it("falls back to the carried selector when a run never streamed a model identity", async () => {
			badgeOn(true);
			const manager = new AsyncJobManager({ onJobComplete: () => {} });
			// A restored subagent, wake turn, or resumed delivery settles without
			// `progress[]`; only the job's own carrier names its model.
			const id = manager.register(
				"task",
				"Restored",
				async () => ({ text: "done", model: { selector: "p/runtime:max", fallback: false } }),
				{ id: "Restored" },
			);
			await manager.getJob(id)?.promise;

			const session = { asyncJobManager: manager } as unknown as ToolSession;
			const snapshot = snapshotJobs(session, manager.getAllJobs())[0];
			// The identity is "provider/id, with no thinking suffix"; the carried
			// selector carries the suffix, so it must not be reported as the
			// identity — consumers fall back to the selector instead (#16135 review).
			expect(snapshot?.resolvedModel).toBe("p/runtime:max");
			expect(snapshot?.resolvedModelIdentity).toBeUndefined();

			const text = waitText([snapshot!]);
			expect(text).toContain("p/runtime:max");
		});

		it("shows a legacy selector as given without inferring a thinking glyph", () => {
			badgeOn(true);
			const text = waitText([{ ...architect, resolvedModel: "p/model:high" }]);

			expect(text).toContain("p/model:high Architect");
			expect(text).not.toContain(thinking("high"));
		});

		it.each(["disabled setting", "bash job"] as const)("omits model badges for a %s", scenario => {
			const bash = scenario === "bash job";
			badgeOn(bash);
			const text = waitText([{ ...architect, ...high, type: bash ? "bash" : "task" }]);
			expect(text).toContain("Architect");
			expect(text).not.toContain("p/model");
			expect(text).not.toContain(thinking("high"));
			expect(text).not.toContain(advisorIcon());
		});

		it("draws model-bearing task jobs without a badge before settings load", async () => {
			resetSettingsForTest();
			try {
				const text = waitText([{ ...architect, ...high, status: "failed" }]);
				expect(text).toContain("Architect");
				expect(text).not.toContain("p/model");
				expect(text).not.toContain(advisorIcon());
			} finally {
				await Settings.init({ inMemory: true });
			}
		});

		it("keeps long ids, the type badge and the duration within the width with badges on or off", () => {
			for (const enabled of [true, false]) {
				badgeOn(enabled);
				for (const width of [40, 120]) {
					const id = `LongWorker${"界".repeat(40)}`;
					const text = waitText([{ ...architect, ...high, id, label: id, status: "failed", durationMs: 1000 }], {
						width,
					});
					const row = rowWith(text, "LongWorker");
					expect(row.trimEnd()).toEndWith(formatDuration(1000));
					expect(row).toContain("task");
					for (const line of text.split("\n")) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
				}
			}
		});

		it("draws no badge from missing or malformed model metadata", () => {
			badgeOn(true);
			const models = [undefined, 9_001, { selector: "not-a-renderable-selector" }];
			const jobs = models.map((resolvedModel, i) => ({
				...architect,
				id: `Worker${i}`,
				label: `Worker${i}`,
				resolvedModel,
			}));
			const text = waitText(jobs);
			for (const { label } of jobs) expect(text).toContain(label);
			expect(text).not.toContain("9001");
			expect(text).not.toContain("[object Object]");
			expect(text).not.toContain("not-a-renderable-selector");
		});
	});

	describe("task card agent rows", () => {
		function result(overrides: Partial<SingleResult>): SingleResult {
			return {
				index: 0,
				id: "Architect",
				agent: "task",
				agentSource: "bundled",
				task: "Design the cache",
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1_234,
				tokens: 0,
				requests: 1,
				...overrides,
			};
		}

		function taskText(results: SingleResult[]): string {
			const details: TaskToolDetails = { projectAgentsDir: null, results, totalDurationMs: 1_234 };
			return toolText({
				name: "task",
				args: { tasks: results.map(entry => ({ id: entry.id, assignment: entry.task })) },
				result: { content: [{ type: "text", text: "done" }], details },
				width: 160,
			});
		}

		it("leads a settled agent's name with its thinking glyph, model and advisor while the setting is on", () => {
			const settled = result(high);
			badgeOn(true);
			expect(rowWith(taskText([settled]), "Architect")).toContain(
				`${thinking("high")} p/model ${advisorIcon()} Architect`,
			);

			badgeOn(false);
			const off = taskText([settled]);
			expect(off).toContain("Architect");
			expect(off).not.toContain("p/model");
			expect(off).not.toContain(advisorIcon());
		});
	});

	describe("eval agent rows", () => {
		function evalText(): string {
			const details: EvalToolDetails = {
				cells: [
					{
						index: 0,
						code: "await agent('Scout')",
						language: "js",
						output: "",
						status: "complete",
						durationMs: 1_000,
						statusEvents: [
							{
								op: "agent",
								id: "Scout",
								status: "completed",
								resolvedModelIdentity: "p/scout",
								resolvedThinkingLevel: ThinkingLevel.Low,
								advisor: true,
								durationMs: 1_000,
							},
						],
					},
				],
			};
			return toolText({
				name: "eval",
				args: { cells: [{ code: "await agent('Scout')", language: "js" }] },
				result: { content: [{ type: "text", text: "" }], details },
				width: 160,
			});
		}

		it("leads an agent() row with its resolved model only while the setting is on", () => {
			badgeOn(true);
			// The agent rows hang under the cell box.
			expect(rowWith(evalText(), symbol("tree.last"))).toContain(
				`${thinking("low")} p/scout ${advisorIcon()} Scout`,
			);

			badgeOn(false);
			const off = evalText();
			expect(off).toContain("Scout");
			expect(off).not.toContain("p/scout");
		});
	});
});
