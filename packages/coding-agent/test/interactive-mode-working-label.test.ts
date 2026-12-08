/**
 * A live (function) working label — the background-job wait row — is re-read on every tick and
 * kept to one terminal row. While the run is paused on outside work, the row keeps naming the wait
 * whatever else takes it down: the paused prompt's own submission returning, an error, or a
 * maintenance step such as `/wt`. A gap the run did not yield in gets no wait label.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { StatusHud } from "../src/ui/dock";
import { renderRows } from "./helpers/mode-terminal";
import { assistantMessage } from "./helpers/tcodingagen17";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode live working label", () => {
	let jobs: AsyncJobManager;
	let jobGate: PromiseWithResolvers<string>;
	let mock: MockModel;
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => mock.stream(...args) },
		session: () => {
			mock = createMockModel({ responses: [{ content: ["job started"], stopReason: "stop" }] });
			jobs = new AsyncJobManager({});
			jobGate = Promise.withResolvers<string>();
			return {
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
				asyncJobManager: jobs,
			};
		},
	});
	afterEach(async () => {
		jobGate.resolve("done");
		jobs.cancelAll();
		await jobs.dispose();
	});

	const statusRows = (columns = 120) =>
		renderRows(() => StatusHud({ model: h.mode.hud.status }), columns)
			.map(line => line.trimEnd())
			.filter(line => line.length > 0);

	/** Run a prompt that starts a background job and finish its submission; the run then waits on the job. */
	async function runOnJob(showPause: boolean): Promise<string> {
		const jobId = jobs.register("bash", "sleep 150", async () => await jobGate.promise);
		const input = h.mode.startPendingSubmission({ text: "start the long job" });
		await h.session.prompt(input.text);
		await h.session.waitForIdle();
		expect(h.mode.eventController.isAwaitingAsyncWork()).toBe(true);
		// The run's yielded `agent_pause`.
		if (showPause) h.mode.eventController.showAsyncWait();
		h.mode.finishPendingSubmission(input);
		return jobId;
	}

	it("keeps a long live label on one row", () => {
		const ids = ["bg_1", "bg_2", "bg_3", "bg_4", "bg_5", "bg_6"];
		h.mode.ensureWorkingRow();
		h.mode.setWorkingMessage(() => `Waiting for ${ids.length} background jobs: ${ids.join(", ")}`);

		const rows = statusRows(40);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain("Waiting for 6 background jobs");
		expect(Bun.stringWidth(rows[0] ?? "")).toBeLessThanOrEqual(40);
	});

	it("keeps naming the wait after its submission returns, an error, and a maintenance step", async () => {
		const jobId = await runOnJob(true);
		const waiting = [expect.stringContaining(`Waiting for background job ${jobId}`)];
		expect(statusRows()).toEqual(waiting);

		h.mode.showError("Unknown /skills subcommand: bogus");
		expect(statusRows()).toEqual(waiting);

		h.mode.showWorking("maintenance", { label: "Creating worktree on wt/test…", startedAt: Date.now() });
		expect(statusRows()).toEqual([expect.stringContaining("Creating worktree on wt/test…")]);
		h.mode.clearWorking("maintenance");
		expect(statusRows()).toEqual(waiting);
	});

	it("names no wait when a row comes down in a gap the run did not yield in", async () => {
		await runOnJob(false);
		h.mode.showWorking("compaction", { label: "Auto context-full maintenance…", startedAt: Date.now() });

		h.mode.clearWorking("compaction");
		expect(statusRows()).toEqual([]);
	});

	it("hands a finished tool's row to the latest still-running one even after an ID change, then keeps the last intent", async () => {
		h.mode.isInitialized = true;
		const ec = h.mode.eventController;
		const row = () => statusRows().join("\n");
		const call = (id: string) => ({ type: "toolCall" as const, id, name: "bash", arguments: { command: "date -u" } });
		const start = (id: string, intent: string) =>
			ec.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "bash", args: {}, intent });
		const finish = (id: string) =>
			ec.handleEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "bash",
				result: { content: [{ type: "text", text: "done" }], details: undefined },
				isError: false,
			});
		await ec.handleEvent({ type: "agent_start" });
		const streamed = assistantMessage([call("provisional"), call("second"), call("third")], {
			stopReason: "toolUse",
		});
		await ec.handleEvent({ type: "message_start", message: streamed });
		await ec.syncAssistantMessage(streamed);
		await start("provisional", "Timing first command");
		await start("second", "Timing second command");
		await start("third", "Timing third command");
		// The provider fills the first call's real id after it started.
		await ec.handleEvent({
			type: "message_end",
			message: { ...streamed, content: [call("final"), call("second"), call("third")] },
		});
		expect(row()).toContain("Timing third command");

		await finish("third");
		expect(row()).toContain("Timing second command");
		await finish("second");
		expect(row()).toContain("Timing first command");
		await finish("final");
		expect(row()).toContain("Timing first command");
		// The next model request keeps naming the last work until a new intent arrives.
		await ec.handleEvent({ type: "turn_start" });
		expect(row()).toContain("Timing first command");
	});
});
