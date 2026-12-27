/** @jsxImportSource @oh-my-pi/pi-tui */
/** The time beside `Working…`: which messages restart it, and what the row shows for it. */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { type WorkingRun, WorkingRows, type WorkingTimeOrigin } from "../src/modes/interactive/working";
import { AgentRegistry } from "../src/registry/agent-registry";
import type { UserWaitOptions } from "../src/extensibility/extensions/user-wait";
import type { AgentSession } from "../src/session/agent-session";
import { LIVE_DELEGATION_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "../src/session/messages";
import { StatusHud, StatusHudModel } from "../src/ui/dock";
import { Shell } from "../src/ui/shell/shell";
import { useSessionHarness } from "./helpers/agent-session-8";
import { nativeShell } from "./helpers/native-shell";

const START = 1_700_000_000_000;
const MINUTE = 60_000;

beforeEach(() => {
	setSystemTime(START);
});
afterEach(() => {
	setSystemTime();
});

describe("the last prompt a run took", () => {
	const harness = useSessionHarness();

	/** A session whose model calls run `calls` in order, each before it answers. */
	function sessionWith(calls: (() => void | Promise<void>)[], config: { agentKind?: "sub"; jobs?: AsyncJobManager }) {
		return harness.create({
			mock: {
				handler: async () => {
					// The session takes the prompt's events first.
					await Bun.sleep(1);
					await calls.shift()?.();
					return { content: ["ok"] };
				},
			},
			settings: { "todo.enabled": false },
			config: {
				agentId: config.agentKind ? "Worker" : "Main",
				agentKind: config.agentKind,
				agentRegistry: new AgentRegistry(),
				asyncJobManager: config.jobs,
			},
		}).session;
	}

	it("restarts when a queued prompt is taken, not when it is queued", async () => {
		const seen: (number | undefined)[] = [];
		const session = sessionWith(
			[
				async () => {
					setSystemTime(START + 5 * MINUTE);
					await session.followUp("and then this");
					seen.push(session.lastPromptAt);
					setSystemTime(START + 9 * MINUTE);
				},
				() => {
					seen.push(session.lastPromptAt);
					expect(session.runStartedAt).toBe(START);
				},
			],
			{},
		);
		await session.prompt("first");
		await session.waitForRunEnd();

		expect(seen).toEqual([START, START + 9 * MINUTE]);
		expect(session.lastPromptAt).toBeUndefined();
	});

	it("does not restart when the run takes a queued directive the user did not type", async () => {
		const seen: (number | undefined)[] = [];
		const session = sessionWith(
			[
				async () => {
					setSystemTime(START + 5 * MINUTE);
					// As an approved plan is queued behind a running turn.
					await session.followUp("execute the plan", undefined, { synthetic: true });
				},
				() => void seen.push(session.lastPromptAt),
			],
			{},
		);
		await session.prompt("first");
		await session.waitForRunEnd();

		expect(seen).toEqual([START]);
	});

	it("restarts when the run takes a request spoken in a /live call", async () => {
		const seen: (number | undefined)[] = [];
		const session = sessionWith(
			[
				async () => {
					setSystemTime(START + 60 * MINUTE);
					// As the live controller sends it, attributed to the agent.
					await session.sendCustomMessage(
						{
							customType: LIVE_DELEGATION_MESSAGE_TYPE,
							content: "check the last release too",
							display: true,
							attribution: "agent",
						},
						{ triggerTurn: true },
					);
				},
				() => void seen.push(session.runStartedAt, session.lastPromptAt),
			],
			{},
		);
		await session.prompt("first");
		await session.waitForRunEnd();

		expect(seen).toEqual([START, START + 60 * MINUTE]);
	});

	it("does not restart when a job's result resumes the run", async () => {
		const jobs = new AsyncJobManager({});
		const gate = Promise.withResolvers<string>();
		const seen: (number | undefined)[] = [];
		const session = sessionWith([() => {}, () => void seen.push(session.lastPromptAt)], { jobs });
		jobs.register("bash", "run the gate", () => gate.promise, { ownerId: "Main" });
		await session.prompt("start the gate");
		await session.waitForIdle();

		setSystemTime(START + 20 * MINUTE);
		gate.resolve("green");
		await jobs.waitForOwnerJobs("Main", { excludeSuppressed: true });
		await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
		await session.waitForRunEnd();

		expect(seen).toEqual([START]);
	});

	it("counts a subagent's assignment, not a notice steered into it", async () => {
		const seen: (number | undefined)[] = [];
		const session = sessionWith(
			[
				async () => {
					setSystemTime(START + 5 * MINUTE);
					await session.sendUserMessage("budget notice", { deliverAs: "steer", attribution: "agent" });
				},
				() => void seen.push(session.lastPromptAt),
			],
			{ agentKind: "sub" },
		);
		await session.prompt("your assignment", { attribution: "agent" });
		await session.waitForRunEnd();

		expect(seen).toEqual([START]);
	});

	describe("a parent's message", () => {
		const fromParent = (kind: Partial<IrcMessage>): IrcMessage => ({
			id: "m1",
			from: "Main",
			to: "Worker",
			body: "from the parent",
			ts: Date.now(),
			...kind,
		});
		const kinds = [
			["an instruction", {}, true],
			["a progress note", { progress: true }, false],
			["a relayed result", { wakeRelay: true }, false],
		] as const;
		const subagent = (calls: (() => void | Promise<void>)[]) => {
			AgentRegistry.resetGlobalForTests();
			AgentRegistry.global().register({
				id: "Worker",
				displayName: "task",
				kind: "sub",
				parentId: "Main",
				session: null,
			});
			return sessionWith(calls, { agentKind: "sub" });
		};
		afterEach(() => AgentRegistry.resetGlobalForTests());

		it.each(kinds)("%s steered into a running subagent restarts its time: %p %p", async (_, kind, restarts) => {
			const seen: (number | undefined)[] = [];
			const session = subagent([
				async () => {
					setSystemTime(START + 5 * MINUTE);
					await session.deliverIrcMessage(fromParent(kind));
				},
				() => void seen.push(session.lastPromptAt),
			]);
			await session.prompt("your assignment", { attribution: "agent" });
			await session.waitForRunEnd();

			expect(seen).toEqual([restarts ? START + 5 * MINUTE : START]);
		});

		it.each(kinds)("%s waking an idle subagent starts its time: %p %p", async (_, kind, starts) => {
			const woken = Promise.withResolvers<number | undefined>();
			const session = subagent([() => woken.resolve(session.lastPromptAt)]);
			await session.deliverIrcMessage(fromParent(kind));

			expect(await woken.promise).toBe(starts ? START : undefined);
			await session.waitForRunEnd();
		});
	});
});

describe("waits for the user's answer", () => {
	const harness = useSessionHarness();

	/** Runs `steps` during the model calls of one prompt, in order. */
	async function duringRun(...steps: ((session: AgentSession) => void | Promise<void>)[]): Promise<AgentSession> {
		const { session } = harness.create({
			mock: {
				handler: async () => {
					await Bun.sleep(1);
					await steps.shift()?.(session);
					return { content: ["ok"] };
				},
			},
			settings: { "todo.enabled": false },
		});
		await session.prompt("first").catch(() => undefined);
		await session.waitForRunEnd();
		return session;
	}
	/** A question on screen; the returned function answers it. */
	function open(session: AgentSession, options?: UserWaitOptions) {
		const answer = Promise.withResolvers<void>();
		const settled = session.waitForUser(() => answer.promise, options);
		return () => {
			answer.resolve();
			return settled;
		};
	}
	const at = (minutes: number) => setSystemTime(START + minutes * MINUTE);

	it("adds up, with dialogs open together counted once and a timed one like the rest", async () => {
		const seen: unknown[] = [];
		const session = await duringRun(async session => {
			at(1);
			const first = open(session);
			at(3);
			const second = open(session, { timed: true });
			at(4);
			await first();
			seen.push(session.userWaits);
			at(6);
			await second();
			seen.push(session.userWaits);
			at(10);
			const third = open(session);
			at(12);
			await third();
			seen.push(session.userWaits);
		});
		expect(seen).toEqual([{ ms: 0, since: START + MINUTE }, { ms: 5 * MINUTE }, { ms: 7 * MINUTE }]);
		expect(session.userWaits).toBeUndefined();
	});

	it("is no wait when the user opened the dialog himself, or no run was open", async () => {
		const session = await duringRun(async session => {
			const answer = open(session, { userOpened: "command" });
			expect(session.userWaits).toBeUndefined();
			await answer();
		});
		const answer = open(session);
		expect(session.userWaits).toBeUndefined();
		await answer();
		expect.assertions(2);
	});

	it("starts over with the next prompt, from which a question still open waits on", async () => {
		const answers: (() => Promise<void>)[] = [];
		await duringRun(
			async session => {
				at(1);
				answers.push(open(session));
				at(2);
				await session.followUp("and then this");
			},
			async session => {
				expect(session.lastPromptAt).toBe(START + 2 * MINUTE);
				expect(session.userWaits).toEqual({ ms: 0, since: START + 2 * MINUTE });
				at(5);
				await answers[0]!();
				expect(session.userWaits).toEqual({ ms: 3 * MINUTE });
				// Not a prompt of the user's: the wait stays.
				await session.followUp("carry on", undefined, { synthetic: true });
			},
			async session => {
				expect(session.userWaits).toEqual({ ms: 3 * MINUTE });
				at(6);
				await session.followUp("one more");
			},
			session => {
				expect(session.lastPromptAt).toBe(START + 6 * MINUTE);
				expect(session.userWaits).toBeUndefined();
			},
		);
		expect.assertions(6);
	});

	it.each([
		["an interrupt", (session: AgentSession) => session.abort({ reason: USER_INTERRUPT_LABEL })],
		["a session switch", (session: AgentSession) => session.newSession()],
	])("leaves nothing behind after %s with a question open", async (_how, end) => {
		let answer = async () => {};
		let ended: Promise<unknown> | undefined;
		const session = await duringRun(async session => {
			answer = open(session);
			at(1);
			ended = end(session);
			await Promise.race([ended, Bun.sleep(1)]);
			expect(session.userWaits?.since).toBeUndefined();
		});
		await ended;
		expect(session.userWaits).toBeUndefined();
		await answer();
		expect(session.userWaits).toBeUndefined();
		expect.assertions(3);
	});

	it("leaves no wait to the prompt an interrupt delivers with a question open", async () => {
		let answer = async () => {};
		let aborted: Promise<void> | undefined;
		const seen: unknown[] = [];
		const session = await duringRun(
			async session => {
				answer = open(session);
				await session.followUp("go on");
				aborted = session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
			},
			session => {
				seen.push(session.userWaits);
			},
		);
		await aborted;
		await session.waitForIdle();
		expect(seen).toEqual([undefined]);
		await answer();
	});

	it("leaves nothing behind when the run ends with a question open", async () => {
		let answer = async () => {};
		const session = await duringRun(session => {
			answer = open(session);
		});
		expect(session.userWaits).toBeUndefined();
		await answer();
		expect(session.userWaits).toBeUndefined();
	});
});

describe("the working row's time", () => {
	/** The row of a view whose run and setting the test changes, and the times it shows. */
	function rowOf(run: WorkingRun, origin: WorkingTimeOrigin) {
		const view = { run, origin };
		const status = new StatusHudModel();
		const rows = new WorkingRows({
			status,
			interruptKey: () => "escape",
			accentTitle: () => undefined,
			shimmer: () => "classic",
			trailer: () => undefined,
			run: () => view.run,
			timeOrigin: () => view.origin,
			retryHintWanted: () => false,
			retryKey: () => "f5",
		});
		const spec = () => {
			rows.ensureTurn();
			const row = status.row.peek();
			if (row?.kind !== "working") throw new Error("no working row");
			return row.spec;
		};
		const times = () => {
			const { startedAt, runStartedAt } = spec();
			return { startedAt, runStartedAt };
		};
		return { view, status, rows, spec, times };
	}
	const old = { runStartedAt: START - 143 * MINUTE, lastPromptAt: START - 4 * MINUTE };

	it.each([
		["prompt", { startedAt: old.lastPromptAt, runStartedAt: undefined }],
		["run", { startedAt: old.runStartedAt, runStartedAt: undefined }],
		["both", { startedAt: old.lastPromptAt, runStartedAt: old.runStartedAt }],
	] as const)("display.workingTime %s", (origin, shown) => {
		expect(rowOf(old, origin).times()).toEqual(shown);
	});

	it("shows one time while the run is as old as its prompt, and the run's when no prompt started it", () => {
		const { view, times } = rowOf({ runStartedAt: START - 5, lastPromptAt: START }, "both");
		expect(times()).toEqual({ startedAt: START, runStartedAt: undefined });
		view.run = { runStartedAt: START - MINUTE * 3 };
		expect(times()).toEqual({ startedAt: START - MINUTE * 3, runStartedAt: undefined });
	});

	it("shows the row again only when its times moved, as a prompt or another view moves them", () => {
		const { view, spec, times } = rowOf(old, "both");
		const first = spec();
		expect(spec()).toBe(first);
		view.run = { ...old, lastPromptAt: START };
		expect(times()).toEqual({ startedAt: START, runStartedAt: old.runStartedAt });
		view.run = { runStartedAt: START - MINUTE, lastPromptAt: START - MINUTE };
		expect(times()).toEqual({ startedAt: START - MINUTE, runStartedAt: undefined });
	});

	it.each([
		["prompt", undefined, old.lastPromptAt],
		["run", old.runStartedAt, old.runStartedAt],
		["both", old.runStartedAt, old.lastPromptAt],
	] as const)("shows a wait for the user with its own time under display.workingTime %s", (origin, run, counted) => {
		const { view, spec, times } = rowOf({ ...old, userWaits: { ms: MINUTE, since: START } }, origin);
		expect(times()).toEqual({ startedAt: START, runStartedAt: run });
		expect(spec().label).toBe("Waiting for you");
		// Answered after ten minutes: the prompt's time goes on without both waits, the run's keeps them.
		view.run = { ...old, userWaits: { ms: 11 * MINUTE } };
		const { startedAt, runStartedAt } = times();
		expect(startedAt).toBe(origin === "run" ? counted : counted + 11 * MINUTE);
		expect(runStartedAt).toBe(origin === "both" ? run : undefined);
		expect(spec().label).toBeFunction();
	});

	it("does not add the run's time because of a wait alone", () => {
		const fresh = { runStartedAt: START, lastPromptAt: START };
		const { view, times } = rowOf({ ...fresh, userWaits: { ms: 0, since: START + MINUTE } }, "both");
		expect(times()).toEqual({ startedAt: START + MINUTE, runStartedAt: undefined });
		view.run = { ...fresh, userWaits: { ms: 60 * MINUTE } };
		expect(times()).toEqual({ startedAt: START + 60 * MINUTE, runStartedAt: undefined });
	});

	it("sends Tern the ages once, and a restart at the same age again", async () => {
		const { view, status, rows } = rowOf({ runStartedAt: START, lastPromptAt: START }, "both");
		rows.ensureTurn();
		await using ui = await nativeShell(new Shell(), { features: ["styles"] });
		ui.shell.dock.slot("status").set(() => <StatusHud model={status} />);
		const first = ui.node("elapsed", `elapsed:${START}`);
		const label = ui.node("shimmer", "label").id;
		expect(first.p).toMatchObject({ age: 0 });

		setSystemTime(START + 5 * MINUTE);
		view.run = { runStartedAt: START, lastPromptAt: START + 5 * MINUTE };
		rows.ensureTurn();
		const second = ui.node("elapsed", `elapsed:${START + 5 * MINUTE}`);
		expect(second.p).toMatchObject({ age: 0 });
		expect(second.id).not.toBe(first.id);
		// Only the time is replaced: a new row would fade the spinner and label out and in.
		expect(ui.node("shimmer", "label").id).toBe(label);
		expect(ui.node("elapsed", "run-elapsed").p).toMatchObject({ age: 5 * MINUTE });
		// Tern draws a separator as a line and hides its text: a word there would leave two unnamed times.
		interface Drawn {
			readonly k: string;
			readonly p?: { readonly role?: string; readonly text?: string; readonly spans?: readonly { t: string }[] };
			readonly c?: readonly Drawn[];
		}
		const flat = (node: Drawn): Drawn[] => [node, ...(node.c ?? []).flatMap(flat)];
		const row = flat(ui.tree(ui.node("col", "status").id) as Drawn).find(node => node.p?.role === "omp.working")!;
		const texts = flat(row).filter(node => node.k === "text");
		const shown = (node: Drawn) => node.p?.text ?? node.p?.spans?.map(span => span.t).join("");
		expect(texts.filter(node => node.p?.role === "omp.working.sep").map(shown)).toEqual(["·", "·"]);
		// Unwrapped: a narrow phone would stack its letters.
		expect(texts.find(node => shown(node) === "run")?.p).toEqual(expect.objectContaining({ wrap: "none" }));
		expect(ui.node("el", "run").p).toMatchObject({ class: "omp-working-run" });
		// A phone lays the row's own children on a grid with room for one time.
		expect(row.c?.filter(node => node.k === "elapsed")).toHaveLength(1);
	});
});
