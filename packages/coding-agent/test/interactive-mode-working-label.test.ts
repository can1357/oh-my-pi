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
});
