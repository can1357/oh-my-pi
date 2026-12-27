/**
 * A live (function) working label — the background-job wait row — is re-read on every tick and
 * kept to one terminal row. While the run is paused on outside work, the row keeps naming the wait
 * whatever else takes it down: the paused prompt's own submission returning, an error, or a
 * maintenance step such as `/wt`. A gap the run did not yield in gets no wait label.
 */
import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { Extension, ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EventController } from "../src/modes/controllers/event-controller";
import { AgentRegistry } from "../src/registry/agent-registry";
import { emptyMirrorState, RemoteAgentSession, SessionHostClient } from "../src/thread/remote-agent-session";
import { cfgCompactionEnabled, cfgCompactionThresholdTokens } from "../src/session/context-settings";
import { cfgDisplayWorkingTime } from "../src/modes/settings";
import { executeBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";
import { StatusHud } from "../src/ui/dock";
import { renderRows } from "./helpers/mode-terminal";
import { assistantMessage } from "./helpers/tcodingagen17";
import { useModeHarness } from "./helpers/tcodingagen19";

describe("InteractiveMode live working label", () => {
	let jobs: AsyncJobManager;
	let jobGate: PromiseWithResolvers<string>;
	let mock: MockModel;
	/** The session's extensions; the runner reads them live. */
	let extensions: Extension[];
	const h = useModeHarness({
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
		agent: { getApiKey: () => "test-key", streamFn: (...args) => mock.stream(...args) },
		session: ({ dir, sessionManager, modelRegistry }) => {
			mock = createMockModel({ responses: [{ content: ["job started"], stopReason: "stop" }] });
			jobs = new AsyncJobManager({});
			jobGate = Promise.withResolvers<string>();
			extensions = [];
			return {
				settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
				asyncJobManager: jobs,
				extensionRunner: new ExtensionRunner(
					extensions,
					new ExtensionRuntime(),
					dir,
					sessionManager,
					modelRegistry,
				),
			};
		},
	});
	afterEach(async () => {
		setSystemTime();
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
		await runOnJob(true);
		const waiting = [expect.stringMatching(/Waiting for \S+ 1$/)];
		expect(statusRows()).toEqual(waiting);

		h.mode.showError("Unknown /skills subcommand: bogus");
		expect(statusRows()).toEqual(waiting);

		h.mode.showWorking("maintenance", { label: "Creating worktree on wt/test…", startedAt: Date.now() });
		expect(statusRows()).toEqual([expect.stringContaining("Creating worktree on wt/test…")]);
		h.mode.clearWorking("maintenance");
		expect(statusRows()).toEqual(waiting);
	});

	const shownTimes = () => {
		const row = h.mode.hud.status.row.peek();
		return row?.kind === "working" ? [row.spec.startedAt, row.spec.runStartedAt] : undefined;
	};

	it("names no wait when a row comes down in a gap the run did not yield in", async () => {
		await runOnJob(false);
		h.mode.showWorking("compaction", { label: "Auto context-full maintenance…", startedAt: Date.now() });

		h.mode.clearWorking("compaction");
		expect(statusRows()).toEqual([]);
	});

	it("times the viewed subagent, a collab guest's host, and follows display.workingTime live", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const start = Date.now() - 3_600_000;
		const times = () => {
			h.mode.ensureWorkingRow();
			return shownTimes();
		};
		const run: Record<PropertyKey, unknown> = { runStartedAt: start, lastPromptAt: start + 600_000 };
		const worker = new Proxy(h.session, {
			get(session, key) {
				if (key in run) return run[key];
				const value: unknown = Reflect.get(session, key, session);
				return typeof value === "function" ? value.bind(session) : value;
			},
		});
		const view = spyOn(h.mode, "viewSession", "get").mockReturnValue(worker);
		expect(times()).toEqual([start + 600_000, start]);
		cfgDisplayWorkingTime.set(h.session.settings, "run");
		// Setting changes arrive on a microtask.
		await Bun.sleep(0);
		expect(shownTimes()).toEqual([start, undefined]);
		cfgDisplayWorkingTime.set(h.session.settings, "both");
		view.mockRestore();

		const state = { runStartedAt: start + 1_000_000, lastPromptAt: start + 2_000_000 };
		const guest = spyOn(h.mode, "collabGuest", "get").mockReturnValue({ state } as typeof h.mode.collabGuest);
		expect(times()).toEqual([start + 2_000_000, start + 1_000_000]);
		// Without `userWaits` above the host is an older one; a newer one says when it waits.
		guest.mockReturnValue({
			state: { ...state, userWaits: { ms: 0, since: start + 2_500_000 } },
		} as typeof h.mode.collabGuest);
		expect(times()).toEqual([start + 2_500_000, start + 1_000_000]);
		expect(statusRows().join()).toContain("Waiting for you");
		// The wait covers a retry or compaction row; its times follow the setting like the turn's.
		for (const kind of ["retry", "compaction"] as const) {
			h.mode.showWorking(kind, { label: "A step of the run", startedAt: start });
			for (const [origin, runStartedAt] of [
				["prompt", undefined],
				["both", start + 1_000_000],
			] as const) {
				cfgDisplayWorkingTime.set(h.session.settings, origin);
				await Bun.sleep(0);
				expect(shownTimes()).toEqual([start + 2_500_000, runStartedAt]);
			}
			h.mode.clearWorking(kind);
		}
		guest.mockRestore();
	});

	it.each([
		["/guided-goal ship the release", "streams"],
		["/guided-goal ship the release", "waits on a job"],
		["/ratchet speed up the parser", "streams"],
		["/ratchet speed up the parser", "waits on a job"],
	])("restarts the time when a run takes %s typed while it %s", async (command, state) => {
		await h.mode.init({ suppressWelcomeIntro: true });
		// What `/ratchet` asks of the session before it sends its kickoff.
		const enabled = h.session.getEnabledToolNames();
		spyOn(h.session, "getEnabledToolNames").mockReturnValue([...enabled, "eval", "task"]);
		spyOn(h.session, "getEvalPreludes").mockReturnValue([{ name: "ratchet", documentation: "hillclimb" }] as never);
		const start = Date.now();
		const typedAt = start + 2 * 3_600_000;
		setSystemTime(start);
		const type = async () => {
			setSystemTime(typedAt);
			await executeBuiltinSlashCommand(command, { ctx: h.mode });
		};
		const taken = Promise.withResolvers<void>();
		h.session.subscribe(event => {
			if (event.type === "message_start" && event.message.role === "user") taken.resolve();
		});
		mock = createMockModel({
			responses: [
				async () => {
					await taken.promise;
					if (state === "streams") await type();
					return { content: ["job started"] };
				},
				{ content: ["on it"] },
			],
		});
		// The job keeps the run open after each answer.
		jobs.register("bash", "sleep 150", async () => await jobGate.promise);
		await h.session.prompt("start the long job");
		await h.session.waitForIdle();
		if (state !== "streams") {
			expect(shownTimes()).toEqual([start, undefined]);
			await type();
			await h.session.waitForIdle();
		}
		await h.mode.eventController.runSerialized(async () => {});

		expect(mock.calls).toHaveLength(2);
		expect(shownTimes()).toEqual([typedAt, start]);
	});

	it.each(["as its event arrives", "while the focus replay draws it"] as const)(
		"restarts a viewed worker subagent's time on a prompt taken after the run started: %s",
		async when => {
			await h.mode.init({ suppressWelcomeIntro: true });
			const start = Date.now() - 3_600_000;
			const { sessionStats, effectiveExtensionRoots, hasPendingWake, ...mirrored } = emptyMirrorState();
			const remote = new RemoteAgentSession({
				key: "w1:1",
				home: "w1" as RemoteAgentSession["home"],
				agentId: "W1",
				host: new SessionHostClient({ notify() {}, call: async () => undefined } as never),
				state: {
					...mirrored,
					pendingWake: hasPendingWake,
					ownSessionStats: sessionStats,
					extensionRoots: effectiveExtensionRoots,
					isStreaming: true,
					runStartedAt: start,
				},
				messages: [],
			});
			const registry = AgentRegistry.global();
			registry.register({ id: "W1", displayName: "W1", kind: "sub", session: remote, status: "running" });
			const message = {
				role: "user" as const,
				content: "from the parent",
				attribution: "agent" as const,
				timestamp: start + 600_000,
			};
			/** The worker takes a prompt: what its publisher sends, in its order. */
			const takePrompt = () => {
				remote.applyPatch({ lastPromptAt: start + 600_000 });
				remote.applyEvent({ type: "message_start", message }, undefined);
			};
			try {
				if (when === "while the focus replay draws it") {
					const replay = h.mode.renderInitialMessages.bind(h.mode);
					spyOn(h.mode, "renderInitialMessages").mockImplementationOnce(async options => {
						expect(shownTimes()).toEqual([start, undefined]);
						takePrompt();
						const timestamp = new Date(message.timestamp).toISOString();
						remote.applyEntries({
							kind: "append",
							entries: [{ type: "message", id: "prompt", parentId: null, timestamp, message }],
						});
						remote.applyViewPatch({ leafId: "prompt" });
						await replay(options);
					});
					await h.mode.focusAgentSession("W1");
				} else {
					await h.mode.focusAgentSession("W1");
					expect(shownTimes()).toEqual([start, undefined]);
					takePrompt();
				}
				await h.mode.eventController.runSerialized(async () => {});
				expect(h.mode.viewSession).toBe(remote);
				expect(shownTimes()).toEqual([start + 600_000, start]);
			} finally {
				await h.mode.unfocusSession();
				registry.unregister("W1");
			}
		},
	);

	it("shows a wait for the user as it begins, keeps it over new work labels, and goes on where it stopped", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const start = Date.now();
		setSystemTime(start);
		const seen: unknown[] = [];
		const row = () => [statusRows().join(), shownTimes()];
		mock = createMockModel({
			responses: [
				async () => {
					await h.mode.eventController.runSerialized(async () => {});
					h.mode.setWorkingMessage("Listing files");
					setSystemTime(start + 60_000);
					const answer = Promise.withResolvers<void>();
					const settled = h.session.waitForUser(() => answer.promise);
					h.mode.setWorkingMessage("Reading notes");
					seen.push(row());
					setSystemTime(start + 660_000);
					answer.resolve();
					await settled;
					seen.push(row());
					return { content: ["ok"] };
				},
			],
		});
		await h.session.prompt("go");
		await h.session.waitForIdle();
		expect(seen).toEqual([
			[expect.stringContaining("Waiting for you"), [start + 60_000, undefined]],
			[expect.stringContaining("Reading notes"), [start + 600_000, undefined]],
		]);
	});

	it("shows a wait for the user over the compaction row, and that row again after the answer", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const start = Date.now();
		setSystemTime(start);
		const seen: unknown[] = [];
		const row = () => [statusRows().join(), shownTimes()];
		const ask = Promise.withResolvers<void>();
		const askFirst: ExtensionFactory = pi =>
			pi.on("session_before_compact", async () => {
				if (seen.length > 0) return { cancel: true };
				// The app shows the compaction's row first.
				await Bun.sleep(5);
				setSystemTime(start + 60_000);
				seen.push(row());
				const settled = h.session.waitForUser(() => ask.promise);
				seen.push(row());
				// A guest hears of an answer and the next question in one update.
				const waits = spyOn(h.session, "userWaits", "get");
				waits.mockReturnValue({ ms: 240_000, since: start + 300_000 });
				h.mode.ensureWorkingRow();
				seen.push(row());
				waits.mockRestore();
				setSystemTime(start + 660_000);
				ask.resolve();
				await settled;
				seen.push(row());
				return { cancel: true };
			});
		extensions.push(
			await loadExtensionFromFactory(askFirst, h.dir, new EventBus(), new ExtensionRuntime(), "ask-first"),
		);
		mock = createMockModel({
			responses: [
				{ content: ["read"] },
				() => {
					// From here on, so the run is open when it compacts.
					cfgCompactionEnabled.override(h.session.settings, true);
					cfgCompactionThresholdTokens.override(h.session.settings, 1000);
					return { content: [{ type: "toolCall", name: "none", arguments: {} }], stopReason: "toolUse" };
				},
				{ content: ["ok"] },
			],
		});
		await h.session.prompt("an earlier question ".repeat(10_000));
		await h.session.waitForIdle();
		await h.session.prompt("go");
		await h.session.waitForIdle();
		expect(seen).toEqual([
			[expect.stringContaining("Handing off…"), [start, undefined]],
			[expect.stringContaining("Waiting for you"), [start + 60_000, undefined]],
			[expect.stringContaining("Waiting for you"), [start + 300_000, undefined]],
			[expect.stringContaining("Handing off…"), [start, undefined]],
		]);
	});

	it("shows the wait of a viewed worker subagent opened before or during the view", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const start = Date.now() - 3_600_000;
		const { sessionStats, effectiveExtensionRoots, hasPendingWake, ...mirrored } = emptyMirrorState();
		const remote = new RemoteAgentSession({
			key: "w2:1",
			home: "w2" as RemoteAgentSession["home"],
			agentId: "W2",
			host: new SessionHostClient({ notify() {}, call: async () => undefined } as never),
			state: {
				...mirrored,
				pendingWake: hasPendingWake,
				ownSessionStats: sessionStats,
				extensionRoots: effectiveExtensionRoots,
				isStreaming: true,
				runStartedAt: start,
				lastPromptAt: start,
				userWaits: { ms: 0, since: start + 60_000 },
			},
			messages: [],
		});
		const registry = AgentRegistry.global();
		registry.register({ id: "W2", displayName: "W2", kind: "sub", session: remote, status: "running" });
		try {
			await h.mode.focusAgentSession("W2");
			expect(statusRows().join()).toContain("Waiting for you");
			expect(shownTimes()).toEqual([start + 60_000, undefined]);
			remote.applyPatch({ userWaits: { ms: 600_000 } });
			expect(statusRows().join()).not.toContain("Waiting for you");
			expect(shownTimes()).toEqual([start + 600_000, undefined]);
			remote.applyPatch({ userWaits: { ms: 600_000, since: start + 1_200_000 } });
			expect(shownTimes()).toEqual([start + 1_200_000, undefined]);
			await h.mode.unfocusSession();
			// Main is idle: the worker's wait does not follow the view back.
			remote.applyPatch({ userWaits: { ms: 900_000, since: start + 1_800_000 } });
			expect(statusRows()).toEqual([]);
		} finally {
			await h.mode.unfocusSession();
			registry.unregister("W2");
		}
	});

	/** Drive a loop whose parallel calls start and finish; returns the row reader. */
	async function finishedParallelTools(...intents: string[]) {
		h.mode.isInitialized = true;
		const ec = h.mode.eventController;
		const ids = intents.map((_, index) => `call_${index}`);
		const calls = ids.map(id => ({
			type: "toolCall" as const,
			id,
			name: "bash",
			arguments: { command: "date -u" },
		}));
		await ec.handleEvent({ type: "agent_start" });
		const streamed = assistantMessage(calls, { stopReason: "toolUse" });
		await ec.handleEvent({ type: "message_start", message: streamed });
		await ec.syncAssistantMessage(streamed);
		await ec.handleEvent({ type: "message_end", message: streamed });
		for (const [index, id] of ids.entries()) {
			await ec.handleEvent({
				type: "tool_execution_start",
				toolCallId: id,
				toolName: "bash",
				args: {},
				intent: intents[index],
			});
		}
		for (const id of ids) {
			await ec.handleEvent({
				type: "tool_execution_end",
				toolCallId: id,
				toolName: "bash",
				result: { content: [{ type: "text", text: "done" }], details: undefined },
				isError: false,
			});
		}
		return { ec, row: () => statusRows().join("\n") };
	}

	async function finalReply(ec: EventController) {
		const reply = assistantMessage([{ type: "text", text: "Here is the answer." }], { stopReason: "stop" });
		await ec.handleEvent({ type: "message_start", message: reply });
		await ec.handleEvent({ type: "message_end", message: reply });
	}

	it("drops a finished tool's intent once a reply without tool calls ends, then names the advisor wait", async () => {
		const { ec, row } = await finishedParallelTools("Inspecting pagination controls", "Reading pager styles");
		// Both reads finished; the row keeps the newest one's intent while the model works.
		expect(row()).toContain("Reading pager styles");

		await finalReply(ec);
		expect(row()).toContain("Working");
		expect(row()).not.toContain("Inspecting pagination controls");
		expect(row()).not.toContain("Reading pager styles");

		await ec.handleEvent({ type: "advisor_catchup_start", advisors: ["verifier"] });
		expect(row()).toContain("Waiting for review by advisor verifier");
		await ec.handleEvent({ type: "advisor_catchup_end" });
		expect(row()).toContain("Working");
		expect(row()).not.toContain("Waiting for review");
	});

	it("names a mid-run advisor wait, then the last work again; a continuation's next intent takes over", async () => {
		const { ec, row } = await finishedParallelTools("Timing first command");
		await ec.handleEvent({ type: "advisor_catchup_start", advisors: [] });
		expect(row()).toContain("Waiting for advisor review");
		await ec.handleEvent({ type: "advisor_catchup_end" });
		expect(row()).toContain("Timing first command");

		await ec.handleEvent({ type: "turn_start" });
		await ec.handleEvent({
			type: "tool_execution_start",
			toolCallId: "next",
			toolName: "bash",
			args: {},
			intent: "Timing next command",
		});
		expect(row()).toContain("Timing next command");
	});

	it("restores the advisor wait label after a maintenance row comes down", async () => {
		const { ec, row } = await finishedParallelTools("Timing first command");
		await ec.handleEvent({ type: "advisor_catchup_start", advisors: ["verifier", "security"] });
		h.mode.showWorking("maintenance", { label: "Creating worktree on wt/test…", startedAt: Date.now() });
		expect(row()).toContain("Creating worktree on wt/test…");

		h.mode.clearWorking("maintenance");
		expect(row()).toContain("Waiting for review by 2 advisors: verifier, security");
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
