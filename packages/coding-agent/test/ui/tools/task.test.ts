import { expect, test } from "bun:test";
import * as os from "node:os";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import "../../../src/ui/styles/tools/task";
import type { TaskToolDetails } from "../../../src/task/task-details";
import type { WorkerResult } from "../../../src/worker-result";
import { findNode } from "../../../src/ui/node-tree";
import { taskPresenter } from "../../../src/ui/tools/task";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

/**
 * A TASK result saved by the abort and synthetic paths carries details without
 * a `results` array; resuming a session holding one crashed the transcript.
 * The card shows the cancellation text cleaned, with the home path shortened.
 */
test("a saved task result without results paints the cancellation text", () => {
	const home = os.homedir();
	const call = new ToolCall({ id: "call_task_saved", name: "task", args: { i: "saved task" } });
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [
				{
					type: "text",
					text: `Tool was not executed: ${home}/.omp/settings.json is unreadable\t(raw)`,
				},
			],
			details: {},
			isError: true,
		},
		false,
	);
	const rendered = plainToolRows(call, corpusEnvironment("dark")).join("\n");
	expect(rendered).toContain("Tool was not executed");
	expect(rendered).toContain("~/.omp/settings.json");
	expect(rendered).not.toContain(home);
	expect(rendered).not.toContain("\t");
});

/**
 * Native task cards draw `agent` nodes, not terminal rows: a settled worker's
 * report status must reach them too, or a `blocked` report reads as plain done.
 */
test("native agent nodes carry the worker report apart from the run status", () => {
	const state = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };
	const base = {
		index: 0,
		agent: "task",
		agentSource: "bundled" as const,
		task: "check",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 1,
		tokens: 1,
		cost: 0,
		durationMs: 1,
	};
	const details: TaskToolDetails = {
		projectAgentsDir: null,
		totalDurationMs: 1,
		results: [
			{
				index: 0,
				id: "Settled",
				agent: "task",
				agentSource: "bundled",
				task: "check",
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 1,
				requests: 1,
				workerResult: { mode: "status", report: { status: "blocked", summary: "no access" } as WorkerResult },
			},
			{
				index: 1,
				id: "Plain",
				agent: "task",
				agentSource: "bundled",
				task: "check",
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 1,
				requests: 1,
			},
		],
		progress: [
			{ ...base, id: "Background", status: "completed", workerResultStatus: "needs_parent" },
			{ ...base, id: "Live", status: "running", workerResultStatus: "blocked" },
		],
	};
	createRoot(dispose => {
		const view = taskPresenter.result!({ content: [{ type: "text", text: "" }], details }, state, { tasks: [] });
		const badges = (name: string) =>
			(
				(
					resolveChildren(view?.body)()
						.map(root =>
							findNode(root, node => node.kind === "agent" && (node.props() as { name?: string }).name === name),
						)
						.find(Boolean)
						?.props() as { badges?: { text: string; tone?: string }[] } | undefined
				)?.badges ?? []
			).filter(badge => badge.text.startsWith("report"));
		expect(badges("Settled")).toEqual([{ text: "report: blocked", tone: "warning" }]);
		expect(badges("Plain")).toEqual([]);
		expect(badges("Background")).toEqual([{ text: "report: needs_parent", tone: "warning" }]);
		expect(badges("Live")).toEqual([]);
		dispose();
	});
});
