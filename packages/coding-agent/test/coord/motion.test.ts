/**
 * Motions of the coordination room: the room's unit runs in this process
 * behind in-memory tunnels (test/fixtures/coord-room.ts). Instance 100 moves,
 * and is the one the tools speak for; 200, 300 and 400 are other sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import { AsyncJobManager } from "../../src/async/job-manager";
import { Settings } from "../../src/config/settings";
import { bindCoordination, MotionDesk, settledMotions } from "../../src/coord/bind";
import { mutexGuardRefusal } from "../../src/coord/guard";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import { mutexListing } from "../../src/coord/format";
import { motionAnswerRefusal, motionArgvParser, motionTally } from "../../src/coord/motions";
import type { CoordMotion, CoordState } from "../../src/coord/protocol";
import { cfgMotionEnabled, cfgMutexEnabled, type MutexGuardRule } from "../../src/coord/settings";
import { coordWidgetLines, HiddenMotions, hiddenMotions, watchCoordWidget } from "../../src/coord/widget";
import { CoordRoom } from "../../src/daemon/modules/coord";
import type { AgentSession } from "../../src/session/agent-session";
import { BUILTIN_COORD_SLASH_COMMANDS } from "../../src/slash-commands/builtin-coord";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";
import type { ToolSession } from "../../src/tools";
import { MotionTool } from "../../src/tools/motion";
import { MutexTool } from "../../src/tools/mutex";
import { MAX_WIDGET_LINES } from "../../src/ui/dock/widgets";
import { TRUNCATE_LENGTHS } from "../../src/utils/render-utils";
import { LocalCoordRoom } from "../fixtures/coord-room";
import { delivered } from "../fixtures/local-module-daemon";

let room: LocalCoordRoom;
const links: CoordLink[] = [];

/** A session's link; a voter unless told otherwise. */
async function session(pid: number, options: { voter?: boolean; title?: string } = {}): Promise<CoordLink> {
	const link = new CoordLink({ connect: async () => room.as(pid), pid, replyMs: 200 });
	links.push(link);
	link.announce({ title: options.title ?? `session ${pid}`, voter: options.voter !== false });
	await link.ready();
	return link;
}

/** How a promise settled, once it has. */
function watch<T>(promise: Promise<T>): { outcome: "pending" | "resolved" | "rejected"; value?: T; error?: Error } {
	const watched: { outcome: "pending" | "resolved" | "rejected"; value?: T; error?: Error } = { outcome: "pending" };
	promise.then(
		value => {
			watched.outcome = "resolved";
			watched.value = value;
		},
		(error: Error) => {
			watched.outcome = "rejected";
			watched.error = error;
		},
	);
	return watched;
}

beforeEach(() => {
	room = new LocalCoordRoom();
});

afterEach(() => {
	setCoordLinkForTests(undefined);
	hiddenMotions.showAll();
	for (const link of links.splice(0)) link.stop();
});

describe("motions", () => {
	it("asks every other voter and carries once all of them said aye", async () => {
		const mover = await session(100);
		const b = await session(200);
		const c = await session(300);
		// A thread or a headless run that never answers motions.
		await session(400, { voter: false });
		await delivered();

		const motion = await mover.move("Main", "reboot the build host, 5 minutes down");
		expect(motion).toMatchObject({ pid: 100, agent: "Main", voters: [200, 300], ballots: [] });
		const settled = watch(mover.settled(motion.id));

		await b.vote(motion.id, "aye");
		await delivered();
		expect(settled.outcome).toBe("pending");
		const final = await c.vote(motion.id, "aye");
		await delivered();
		expect(final.outcome).toBe("carried");
		expect(settled.value).toMatchObject({ id: motion.id, outcome: "carried" });
	});

	it("stays open on a hold, with its reason, until that session says aye", async () => {
		const mover = await session(100);
		const b = await session(200);
		const motion = await mover.move("Main", "restart the proxy");
		const held = await b.vote(motion.id, "hold", "upload running, about 3 minutes");
		expect(held.outcome).toBeUndefined();
		expect(motionTally(held)).toMatchObject({
			aye: [],
			hold: [{ pid: 200, reason: "upload running, about 3 minutes" }],
			waiting: [],
		});
		expect((await b.vote(motion.id, "aye")).outcome).toBe("carried");
	});

	it("fails on the first nay, whoever has not answered yet", async () => {
		const mover = await session(100);
		const b = await session(200);
		const c = await session(300);
		const motion = await mover.move("Main", "force-push main");
		const failed = await b.vote(motion.id, "nay", "my branch is based on it");
		expect(failed.outcome).toBe("failed");
		expect(motionTally(failed)).toMatchObject({
			nay: [{ pid: 200, reason: "my branch is based on it" }],
			waiting: [300],
		});
		// The motion is settled: a late answer is refused, not counted.
		await expect(c.vote(motion.id, "aye")).rejects.toThrow(/already failed/);
	});

	it("carries at once when nobody else answers motions", async () => {
		const mover = await session(100);
		await session(400, { voter: false });
		await delivered();
		expect(await mover.move("Main", "anything")).toMatchObject({ outcome: "carried", voters: [] });
	});

	it("keeps one open motion per session, and lets only its mover withdraw it", async () => {
		const mover = await session(100);
		const b = await session(200);
		const motion = await mover.move("Main", "first");
		await expect(mover.move("Main", "second")).rejects.toThrow(/#1 is still open/);
		await expect(b.conclude(motion.id, "withdraw")).rejects.toThrow(/not this session's/);
		expect(await mover.conclude(motion.id, "withdraw")).toMatchObject({ outcome: "withdrawn", by: 100 });
		expect((await mover.move("Main", "second")).id).not.toBe(motion.id);
	});

	it("lets an operator of any session carry a motion over a hold", async () => {
		const mover = await session(100);
		const b = await session(200);
		const c = await session(300);
		const motion = await mover.move("Main", "reboot");
		await b.vote(motion.id, "hold", "busy");
		expect(await c.conclude(motion.id, "force")).toMatchObject({ outcome: "forced", by: 300 });
	});

	it("refuses an answer from a session that is not asked, and for a motion it does not know", async () => {
		const mover = await session(100);
		await session(200);
		const late = await session(300, { voter: false });
		const motion = await mover.move("Main", "reboot");
		await delivered();
		await expect(late.vote(motion.id, "aye")).rejects.toThrow(/does not ask this session/);
		await expect(mover.vote(motion.id, "aye")).rejects.toThrow(/does not ask this session/);
		await expect(late.vote("99", "aye")).rejects.toThrow(/no motion #99/);
	});

	it("keeps an open motion and its answers across a daemon re-exec", async () => {
		const mover = await session(100);
		const b = await session(200);
		const c = await session(300);
		const motion = await mover.move("Main", "reboot");
		await b.vote(motion.id, "hold", "busy");
		await room.reexec();
		await delivered();
		for (const link of [mover, b, c]) link.join();
		await mover.ready();
		await c.ready();
		expect(mover.motion(motion.id)).toMatchObject({ voters: [200, 300], ballots: [{ pid: 200, vote: "hold" }] });
		await b.ready();
		await b.vote(motion.id, "aye");
		expect((await c.vote(motion.id, "aye")).outcome).toBe("carried");
	});
});

describe("motion seats and lifetimes", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const GRACE_MS = 30;
	const LINGER_MS = 40;
	const QUIET = { changed() {}, tell() {} };

	function voters(...pids: number[]): CoordRoom {
		const state = new CoordRoom(QUIET, GRACE_MS, undefined, LINGER_MS);
		for (const pid of pids) {
			state.attach(pid);
			state.handle(pid, { t: "hello", voter: true });
		}
		return state;
	}

	const only = (state: CoordRoom): CoordMotion => state.state().motions[0]!;

	it("drops a voter that left for good, and carries on the answers that remain", async () => {
		const state = voters(100, 200, 300);
		state.handle(100, { t: "move", agent: "Main", text: "reboot" });
		state.handle(200, { t: "vote", id: "1", vote: "aye" });
		state.detach(300);
		expect(only(state).outcome).toBeUndefined();
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(only(state)).toMatchObject({ outcome: "carried", voters: [200] });
	});

	it("keeps the seat of a voter that relaunches within the grace period", async () => {
		const state = voters(100, 200);
		state.handle(100, { t: "move", agent: "Main", text: "reboot" });
		state.detach(200);
		state.attach(200);
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(only(state)).toMatchObject({ voters: [200] });
		expect(only(state).outcome).toBeUndefined();
	});

	it("withdraws the motion of a mover that left for good", async () => {
		const state = voters(100, 200);
		state.handle(100, { t: "move", agent: "Main", text: "reboot" });
		state.detach(100);
		expect(state.busy()).toBe(true);
		vi.advanceTimersByTime(GRACE_MS * 2);
		expect(only(state)).toMatchObject({ outcome: "withdrawn", by: 100 });
	});

	it("forgets a settled motion after its linger", async () => {
		const state = voters(100, 200);
		state.handle(100, { t: "move", agent: "Main", text: "reboot" });
		state.handle(200, { t: "vote", id: "1", vote: "nay", reason: "no" });
		expect(only(state).outcome).toBe("failed");
		expect(state.busy()).toBe(false);
		vi.advanceTimersByTime(LINGER_MS * 2);
		expect(state.state().motions).toEqual([]);
	});
});

describe("a mutex that needs a motion", () => {
	it("is held only once the motion for it carried", async () => {
		const mover = await session(100);
		const b = await session(200);
		const mutex = await mover.acquire("server-reboot", "Main", "kernel update, 5 minutes down", true);
		expect(mutex.holder).toMatchObject({ pid: 100, consent: "asked" });
		const granted = watch(mover.granted("server-reboot", "Main"));
		await delivered();
		expect(granted.outcome).toBe("pending");
		const motion = b.state!.motions[0]!;
		expect(motion).toMatchObject({ mutex: "server-reboot", text: "kernel update, 5 minutes down", voters: [200] });

		await b.vote(motion.id, "aye");
		await delivered();
		expect(granted.outcome).toBe("resolved");
		expect(mover.mutex("server-reboot")?.holder.consent).toBe("given");
	});

	it("drops the claim when its motion fails, and asks for the next in line", async () => {
		const mover = await session(100);
		const b = await session(200);
		const c = await session(300);
		await mover.acquire("server-reboot", "Main", "kernel update", true);
		await c.acquire("server-reboot", "Main", "disk swap", true);
		// Only the claim that is first asks.
		expect(b.state!.motions.map(motion => motion.text)).toEqual(["kernel update"]);
		const granted = watch(mover.granted("server-reboot", "Main"));

		await b.vote(b.state!.motions[0]!.id, "nay", "benchmark until 18:00");
		await delivered();
		expect(granted.outcome).toBe("rejected");
		expect(b.mutex("server-reboot")?.holder).toMatchObject({ pid: 300, consent: "asked" });
		expect(b.state!.motions.filter(motion => motion.outcome === undefined)).toMatchObject([
			{ pid: 300, text: "disk swap", voters: [100, 200] },
		]);
	});

	it("asks afresh for a claim made again after its motion failed", async () => {
		const mover = await session(100);
		const b = await session(200);
		await mover.acquire("server-reboot", "Main", "kernel update", true);
		await b.vote("1", "nay", "benchmark until 18:00");
		await delivered();
		expect(mover.mutex("server-reboot")).toBeUndefined();

		// The failed motion is still in the state; the new claim must not be taken for its own.
		const again = await mover.acquire("server-reboot", "Main", "kernel update, after the benchmark", true);
		expect(again.holder).toMatchObject({ consent: "asked", motion: "2" });
		expect(b.motion("1")?.outcome).toBe("failed");
		await b.vote("2", "aye");
		await delivered();
		expect(mover.mutex("server-reboot")?.holder).toMatchObject({ pid: 100, consent: "given" });
		expect(mover.mutex("server-reboot")?.holder.motion).toBeUndefined();
	});

	it("withdraws the motion when the claim is released while it is asked", async () => {
		const mover = await session(100);
		const b = await session(200);
		await mover.acquire("server-reboot", "Main", "kernel update", true);
		await mover.release("server-reboot", "Main");
		await delivered();
		expect(b.state!.motions).toMatchObject([{ outcome: "withdrawn" }]);
		expect(b.state!.mutexes).toEqual([]);
	});

	it("passes a motion guard only for a holder the others agreed to", async () => {
		const mover = await session(100);
		const b = await session(200);
		const rules = [{ mutex: "server-reboot", pattern: "reboot", motion: true }];
		const refusal = () =>
			mutexGuardRefusal({
				rules,
				toolName: "bash",
				args: { command: "ssh box reboot" },
				agent: "Main",
				link: mover,
				registry: { get: () => undefined },
			});
		// Held without asking anyone: not enough for this guard.
		await mover.acquire("server-reboot", "Main");
		expect(await refusal()).toContain("granted by a motion");
		await mover.release("server-reboot", "Main");

		await mover.acquire("server-reboot", "Main", "kernel update", true);
		expect(await refusal()).toContain("needs mutex `server-reboot`");
		await b.vote(b.state!.motions[0]!.id, "aye");
		await delivered();
		expect(await refusal()).toBeUndefined();
	});
});

describe("motion and mutex tools", () => {
	let manager: AsyncJobManager;
	let mover: CoordLink;

	function toolSession(agent: string, settings: Record<string, unknown> = {}): ToolSession {
		return {
			settings: Settings.isolated({ "mutex.enabled": true, "motion.enabled": true, ...settings }),
			getAgentId: () => agent,
			asyncJobManager: manager,
		} as unknown as ToolSession;
	}

	async function motion(
		agent: string,
		params: {
			op: "propose" | "vote" | "withdraw" | "list";
			text?: string;
			id?: string;
			vote?: "aye" | "hold" | "nay";
			reason?: string;
		},
	) {
		const result = await new MotionTool(toolSession(agent)).execute("call", params);
		return {
			text: result.content.map(part => (part.type === "text" ? part.text : "")).join(""),
			details: result.details,
		};
	}

	beforeEach(async () => {
		manager = new AsyncJobManager({});
		mover = await session(100, { title: "deploy run" });
		setCoordLinkForTests(mover);
		links.splice(links.indexOf(mover), 1);
	});

	afterEach(async () => {
		manager.cancelAll();
		await manager.waitForAll();
	});

	it("reports a carried motion through its job, and a failed one as that job's failure with the reasons", async () => {
		const b = await session(200, { title: "bench run" });
		const proposed = await motion("Main", { op: "propose", text: "reboot the build host" });
		// One other session is asked, and a job reports the outcome.
		expect(b.motion(proposed.details?.id ?? "")).toMatchObject({ voters: [200] });
		const carried = proposed.details?.jobId ?? "";
		await b.vote(proposed.details?.id ?? "", "aye");
		await manager.waitForAll();
		expect(manager.getJob(carried)).toMatchObject({ type: "coord", status: "completed" });
		expect(manager.getJob(carried)?.resultText).toContain("Go ahead.");

		const again = await motion("Main", { op: "propose", text: "reboot it again" });
		await b.vote(again.details?.id ?? "", "nay", "benchmark until 18:00");
		await manager.waitForAll();
		const failed = manager.getJob(again.details?.jobId ?? "");
		expect(failed?.status).toBe("failed");
		expect(failed?.errorText).toContain('nay from "bench run" (agent://200): benchmark until 18:00');
		expect(failed?.errorText).toContain("Do not go ahead.");
	});

	it("withdraws the motion when its job is cancelled", async () => {
		const b = await session(200);
		const proposed = await motion("Main", { op: "propose", text: "reboot" });
		manager.cancel(proposed.details?.jobId ?? "");
		await manager.waitForAll();
		await delivered();
		expect(b.motion(proposed.details?.id ?? "")).toMatchObject({ outcome: "withdrawn" });
	});

	it("answers the one motion owed without its id, and wants a reason for hold and nay", async () => {
		const other = await session(200);
		const asked = await other.move("Main", "restart the proxy");
		await delivered();
		await expect(motion("Main", { op: "vote" })).rejects.toThrow(/answer is required/);
		await expect(motion("Main", { op: "vote", vote: "hold" })).rejects.toThrow(/needs `--reason`/);
		const held = await motion("Main", { op: "vote", vote: "hold", reason: "tests running" });
		expect(held.details).toMatchObject({ id: asked.id, vote: "hold" });
		// Lifting the hold needs no id either.
		expect((await motion("Main", { op: "vote", vote: "aye" })).details).toMatchObject({ outcome: "carried" });
	});

	it("leaves proposing and answering to a top-level agent, whatever its id", async () => {
		const subagent = { ...toolSession("Worker"), taskDepth: 1 } as ToolSession;
		await expect(new MotionTool(subagent).execute("call", { op: "propose", text: "reboot" })).rejects.toThrow(
			/Only the main agent/,
		);
		expect((await new MotionTool(subagent).execute("call", { op: "list" })).content).toMatchObject([
			{ text: "No motion is open." },
		]);
		for (const kind of [{ tanFork: true }, { advisor: true }]) {
			const clone = { ...toolSession("Main"), ...kind } as ToolSession;
			await expect(new MotionTool(clone).execute("call", { op: "propose", text: "reboot" })).rejects.toThrow(
				/Only the main agent/,
			);
		}
		// An ACP session's agent is top-level, and has no parent to ask.
		const top = await new MotionTool(toolSession("acp:session-1")).execute("call", {
			op: "propose",
			text: "reboot",
		});
		expect(top.details).toMatchObject({ outcome: "carried" });
	});

	it("withdraws the motion of the calling agent only", async () => {
		const other = await session(200);
		const first = await motion("acp:a", { op: "propose", text: "reboot" });
		const second = await motion("acp:b", { op: "propose", text: "restart the proxy" });
		await expect(motion("acp:b", { op: "withdraw", id: first.details?.id })).rejects.toThrow();
		expect(other.motion(first.details?.id ?? "")?.outcome).toBeUndefined();
		const withdrawn = await motion("acp:a", { op: "withdraw" });
		expect(withdrawn.details).toMatchObject({ id: first.details?.id, outcome: "withdrawn" });
		expect(other.motion(second.details?.id ?? "")?.outcome).toBeUndefined();
	});

	it("asks for consent by itself when a guard of the mutex needs a motion", async () => {
		const b = await session(200, { title: "bench run" });
		const guards = [{ mutex: "server-reboot", pattern: "reboot", motion: true }];
		const mutex = new MutexTool(toolSession("Main", { "mutex.guards": guards }));
		const result = await mutex.execute("call", { op: "acquire", name: "server-reboot", reason: "kernel update" });
		expect(result.details).toMatchObject({ position: 0 });
		const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
		expect(text).toContain("motion #1 asks 1 other session");

		await b.vote("1", "nay", "benchmark until 18:00");
		await manager.waitForAll();
		const job = manager.getJob(result.details?.jobId ?? "");
		expect(job?.status).toBe("failed");
		expect(job?.errorText).toContain("benchmark until 18:00");
		expect(job?.errorText).toContain("`server-reboot` is not yours");
	});
});

describe("mutex guards and the motion command", () => {
	const rules: MutexGuardRule[] = [{ mutex: "server-reboot", pattern: "\\b(reboot|poweroff)\\b" }];

	it("never guards the motion command, alone or chained, and still guards what follows it", async () => {
		const link = await session(100);
		const refuse = (toolName: string, args: unknown, guards = rules) =>
			mutexGuardRefusal({ rules: guards, toolName, args, agent: "Main", link, registry: { get: () => undefined } });
		expect(await refuse("bash", { command: 'motion propose --text "reboot the build host"' })).toBeUndefined();
		expect(await refuse("motion", { op: "propose", text: "reboot" }, [{ ...rules[0]!, tool: "*" }])).toBeUndefined();
		expect(await refuse("bash", { command: 'motion propose --text "reboot"; ssh box reboot' })).toContain(
			"server-reboot",
		);
	});

	it("says how to write a motion command it could not take apart", async () => {
		const link = await session(100);
		const refusal = await mutexGuardRefusal({
			rules,
			toolName: "bash",
			args: { command: 'motion propose --text "reboot $(hostname)"' },
			agent: "Main",
			link,
			registry: { get: () => undefined },
		});
		expect(refusal).toContain("`motion` alone");
	});
});

describe("the answer a session owes", () => {
	const motion: CoordMotion = {
		id: "7",
		pid: 200,
		agent: "Main",
		text: "reboot",
		since: 0,
		voters: [100],
		ballots: [],
	};
	const state = (ballots: CoordMotion["ballots"] = []): CoordState => ({
		mutexes: [],
		instances: [{ pid: 200, title: "deploy run" }],
		motions: [{ ...motion, ballots }],
	});
	const notice = { role: "custom", content: "Motion #7 … `motion vote --id 7 --vote aye` …" };
	const parseArgv = motionArgvParser(
		new MotionTool({ settings: Settings.isolated({ "motion.enabled": true }) } as unknown as ToolSession),
	);
	const call = (overrides: Partial<Parameters<typeof motionAnswerRefusal>[0]> = {}) =>
		motionAnswerRefusal({
			state: state(),
			pid: 100,
			toolName: "bash",
			args: { command: "make test" },
			calls: [{ name: "bash", args: { command: "make test" } }],
			messages: [{ role: "user", content: "go" }, notice],
			parseArgv,
			...overrides,
		});
	const bash = (command: string) => ({ name: "bash", args: { command } });
	const make = bash("make test");
	/** Whether the gate refused the call, run beside `make test` in one assistant message. */
	const refusedBeside = async (other: { name: string; args: unknown }) =>
		(await call({ toolName: other.name, args: other.args, calls: [other, make] })) !== undefined &&
		(await call({ calls: [other, make] })) !== undefined;

	it("refuses another call once the model was shown the motion, and says what to answer", async () => {
		const refusal = await call();
		expect(refusal).toContain("#7");
		expect(refusal).toContain('"deploy run" (agent://200)');
		expect(refusal).toContain("motion vote --id 7");
	});

	it("lets the answer through, alone or beside other calls of the same message", async () => {
		const vote = bash("motion vote --id 7 --vote aye");
		expect(await call({ args: vote.args, calls: [vote] })).toBeUndefined();
		expect(await call({ calls: [make, vote] })).toBeUndefined();
		expect(await call({ toolName: "motion", args: { op: "vote", vote: "aye" } })).toBeUndefined();
		// The one motion owed needs no id; a nay needs its reason.
		expect(await call({ calls: [make, bash("motion vote --vote aye")] })).toBeUndefined();
		expect(
			await call({ calls: [make, bash("motion vote --id 7 --vote hold --reason 'tests run'")] }),
		).toBeUndefined();
	});

	it("is lifted only by a vote that answers the motion owed and stands alone in its command", async () => {
		for (const command of [
			"motion list",
			'motion propose --text "reboot"',
			"motion;echo",
			"motion vote --id 7 --vote aye; make test",
			"motion vote --id 7 --vote aye && make test",
			// No vote value, a reason owed and missing, or a motion that is not owed.
			"motion vote --id 7",
			"motion vote --id 7 --vote nay",
			"motion vote --id 9 --vote aye",
		]) {
			expect(await refusedBeside(bash(command))).toBe(true);
		}
		expect(await refusedBeside({ name: "motion", args: { op: "list" } })).toBe(true);
		// A `;` inside quotes chains nothing.
		const nay = bash('motion vote --id 7 --vote nay --reason "busy; later"');
		expect(await call({ args: nay.args, calls: [nay, make] })).toBeUndefined();
		expect(await call({ calls: [nay, make] })).toBeUndefined();
	});

	it("refuses a vote line it cannot take apart, unless the reason is single-quoted", async () => {
		const risky = bash('motion vote --id 7 --vote nay --reason "stops $(hostname)"');
		const refusal = await call({ args: risky.args, calls: [risky] });
		expect(refusal).toBeDefined();
		const quoted = bash("motion vote --id 7 --vote nay --reason 'stops $(hostname)'");
		expect(await call({ args: quoted.args, calls: [quoted] })).toBeUndefined();
		// What to change is told, beyond what the plain refusal says.
		expect(refusal).not.toBe(await call({ args: bash("motion list").args, calls: [bash("motion list")] }));
	});

	it("counts the vote of several owed motions only when it names one", async () => {
		const two: CoordState = {
			...state(),
			motions: [motion, { ...motion, id: "8" }],
		};
		const withNotices = [{ role: "user", content: "go" }, notice];
		const vote = (command: string) => call({ state: two, messages: withNotices, calls: [make, bash(command)] });
		expect(await vote("motion vote --vote aye")).toBeDefined();
		expect(await vote("motion vote --id 8 --vote aye")).toBeUndefined();
	});

	it("does not hold a motion against a model that has not been shown it", async () => {
		expect(await call({ messages: [{ role: "user", content: "go" }] })).toBeUndefined();
		// A user quoting the command is not the notice.
		expect(await call({ messages: [{ role: "user", content: notice.content }] })).toBeUndefined();
	});

	it("lets every call run once the session answered, or the motion settled", async () => {
		expect(await call({ state: state([{ pid: 100, vote: "hold", reason: "busy", at: 1 }]) })).toBeUndefined();
		const settled: CoordState = { ...state(), motions: [{ ...motion, outcome: "failed" }] };
		expect(await call({ state: settled })).toBeUndefined();
	});
});

describe("what the main agent is sent about motions", () => {
	function desk(link: CoordLink, host: { running?: boolean; jobs?: number; fail?: boolean } = {}) {
		const sent: { from: string; body: string; quiet: boolean }[] = [];
		const created = new MotionDesk(link, {
			mainRunning: () => host.running === true,
			runningJobs: () => host.jobs ?? 0,
			send: async (from, body, quiet) => {
				sent.push({ from, body, quiet: quiet === true });
				return host.fail !== true;
			},
		});
		link.onChange((state, previous) => {
			if (state) created.onState(state, previous);
		});
		return { desk: created, sent, host };
	}

	it("puts a motion to the main agent once, from its mover, and again after a delivery that failed", async () => {
		const voter = await session(100);
		const mover = await session(200, { title: "deploy run" });
		const { sent, host } = desk(voter, { fail: true });
		const motion = await mover.move("Worker", "reboot the build host");
		await delivered();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ from: "200/Worker", quiet: false });
		expect(sent[0]!.body).toContain(`motion vote --id ${motion.id} --vote aye`);
		expect(sent[0]!.body).toContain("reboot the build host");

		host.fail = false;
		await session(300);
		await delivered();
		expect(sent).toHaveLength(2);
		await session(400);
		await delivered();
		expect(sent).toHaveLength(2);
	});

	it("does not follow another session's motion that a restarted room numbered like the mover's", async () => {
		const mover = await session(100);
		const b = await session(200);
		const old = await mover.move("Main", "reboot the build host");
		const settled = watch(mover.settled(old));
		await room.stop();
		// B is back first and moves while the mover is still away, so nobody is asked.
		b.join();
		await b.ready();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10_000);
		const reused = await b.move("Main", "deploy staging");
		clock.mockRestore();
		expect(reused.id).toBe(old.id);
		expect(reused.since).not.toBe(old.since);
		expect(reused.outcome).toBe("carried");
		mover.join();
		await mover.ready();
		await delivered();
		expect(mover.motion(old.id)).toMatchObject({ text: "deploy staging" });
		// The mover's job reports that its motion is gone; it never reports B's.
		expect(settled.outcome).toBe("rejected");
		expect(settled.error?.message).toBe(`Motion #${old.id} is gone.`);
		await expect(mover.conclude(old, "withdraw")).rejects.toThrow(/no motion/);
		await expect(b.vote(old, "aye")).rejects.toThrow(/no motion/);
	});

	it("puts a motion again when a restarted room reuses its id", async () => {
		const voter = await session(100);
		const { desk: created, sent } = desk(voter);
		const open = (since: number): CoordState => ({
			mutexes: [],
			instances: [{ pid: 200, title: "deploy run" }],
			motions: [{ id: "1", pid: 200, agent: "Main", text: "reboot", since, voters: [100], ballots: [] }],
		});
		created.onState(open(10), undefined);
		created.onState(open(10), undefined);
		expect(sent).toHaveLength(1);
		created.onState(open(20), undefined);
		expect(sent).toHaveLength(2);
	});

	it("tells a busy main agent how a motion it was asked ended, and never wakes an idle one for that", async () => {
		const voter = await session(100);
		const mover = await session(200);
		const { sent, host } = desk(voter, { running: false });
		const first = await mover.move("Main", "reboot");
		await delivered();
		await voter.vote(first.id, "aye");
		await delivered();
		expect(sent.filter(message => message.quiet)).toEqual([]);

		host.running = true;
		const second = await mover.move("Main", "reboot");
		await delivered();
		await voter.vote(second.id, "nay", "not now");
		await delivered();
		const third = await mover.move("Main", "reboot");
		await delivered();
		await voter.vote(third.id, "aye");
		await delivered();
		const [failed, carried] = sent.filter(message => message.quiet);
		expect(sent.filter(message => message.quiet)).toHaveLength(2);
		// Each names its motion; a motion that failed reads differently from one that carried.
		expect(failed!.body).toContain(`#${second.id}`);
		expect(carried!.body).toContain(`#${third.id}`);
		const alike = (body: string, id: string) => body.replace(`#${id}`, "#");
		expect(alike(failed!.body, second.id)).not.toBe(alike(carried!.body, third.id));
	});

	it("asks a session that said hold again when it sits idle with nothing running, a few times at most", async () => {
		const voter = await session(100);
		const mover = await session(200);
		const { desk: created, sent, host } = desk(voter, { jobs: 1 });
		const motion = await mover.move("Main", "reboot");
		await delivered();
		await voter.vote(motion.id, "hold", "upload running");
		sent.length = 0;

		// Its background job still runs: the hold stands.
		created.onMainIdle();
		expect(sent).toEqual([]);
		host.jobs = 0;
		created.onMainIdle();
		expect(sent).toHaveLength(1);
		// The turn that asking started ends: asking again right away would loop.
		created.onMainIdle();
		expect(sent).toHaveLength(1);
		for (let turn = 0; turn < 10; turn++) created.onMainIdle();
		expect(sent).toHaveLength(3);
		expect(sent[0]!.body).toContain("#1");
		expect(sent[0]!.body).toContain("upload running");
	});

	it("asks the agent to lift a hold only when the agent gave its latest ballot", async () => {
		const voter = await session(100);
		const mover = await session(200);
		setCoordLinkForTests(voter);
		const { desk: created, sent } = desk(voter);
		const motion = await mover.move("Main", "reboot");
		await delivered();
		sent.length = 0;

		const idle = (turns: number) => {
			for (let turn = 0; turn < turns; turn++) created.onMainIdle();
		};
		const agentVotes = (reason: string) =>
			new MotionTool({
				settings: Settings.isolated({ "motion.enabled": true }),
				getAgentId: () => "Main",
			} as unknown as ToolSession).execute("call", { op: "vote", id: motion.id, vote: "hold", reason });

		await runMotionCommand(`hold #${motion.id} upload running`);
		await delivered();
		idle(4);
		expect(sent).toEqual([]);

		// A hold the agent gave is asked about when it sits idle.
		await agentVotes("build running");
		await delivered();
		idle(1);
		expect(sent).toHaveLength(1);
		expect(sent[0]!.body).toContain("build running");

		// The operator holds after the agent: the asking stops.
		await runMotionCommand(`hold #${motion.id} not yet`);
		await delivered();
		idle(6);
		expect(sent).toHaveLength(1);
	});

	it("names the motions that settled since the last state among those the session was asked", () => {
		const open: CoordMotion = { id: "1", pid: 200, agent: "Main", text: "x", since: 0, voters: [100], ballots: [] };
		const before: CoordState = { mutexes: [], instances: [], motions: [open, { ...open, id: "2", voters: [300] }] };
		const after: CoordState = {
			mutexes: [],
			instances: [],
			motions: [
				{ ...open, outcome: "carried" },
				{ ...open, id: "2", voters: [300], outcome: "carried" },
				{ ...open, id: "3", outcome: "failed" },
			],
		};
		// #2 did not ask this session; #3 was never seen open.
		expect(settledMotions(after, before, 100).map(motion => motion.id)).toEqual(["1"]);
		expect(settledMotions(after, after, 100)).toEqual([]);
	});
});

describe("binding the room to a session", () => {
	/** A session as the binding sees it; `tools` are the names its main agent can run. */
	function boundSession(tools: string[]): AgentSession {
		return {
			isStreaming: false,
			sessionManager: { getSessionName: () => "bound", onSessionNameChanged: () => () => {} },
			registerSessionChangeCallback: () => () => {},
			subscribeRunState: () => () => {},
			getAsyncJobTree: () => undefined,
			runToolRegistryMutation: (mutation: () => Promise<unknown>) => mutation(),
			getEnabledToolNames: () => tools,
			getAgentId: () => "Main",
		} as unknown as AgentSession;
	}

	async function bound(
		settings: Settings,
		tools: string[],
		interactive = true,
		session = boundSession(tools),
	): Promise<{
		announced: () => boolean | undefined;
		hellos: { voter?: boolean; title?: string }[];
		unbind: () => void;
		link: CoordLink;
	}> {
		const link = new CoordLink({ connect: async () => room.as(100), pid: 100, replyMs: 200 });
		links.push(link);
		setCoordLinkForTests(link);
		const hellos: { voter?: boolean; title?: string }[] = [];
		const announce = link.announce.bind(link);
		link.announce = hello => {
			hellos.push(hello);
			announce(hello);
		};
		const unbind = bindCoordination(os.tmpdir(), settings, session, { interactive });
		return { announced: () => hellos.at(-1)?.voter, hellos, unbind, link };
	}

	it("announces a voter only when the main agent can run the motion tool in an interactive session", async () => {
		const withTool = await bound(Settings.isolated({ "motion.enabled": true }), ["bash", "motion"]);
		expect(withTool.announced()).toBe(true);
		withTool.unbind();
		const withoutTool = await bound(Settings.isolated({ "motion.enabled": true }), ["bash"]);
		expect(withoutTool.announced()).toBe(false);
		withoutTool.unbind();
		const headless = await bound(Settings.isolated({ "motion.enabled": true }), ["bash", "motion"], false);
		expect(headless.announced()).toBe(false);
		headless.unbind();
	});

	it("becomes a voter at once when motion.enabled is turned on and the session adds the tool afterwards", async () => {
		const settings = Settings.isolated({ "mutex.enabled": true });
		const tools = ["bash", "mutex"];
		let tail: Promise<unknown> = Promise.resolve();
		// The registry lock of the session: mutations run one after another.
		const session = {
			...boundSession(tools),
			runToolRegistryMutation: <T>(mutation: () => Promise<T>): Promise<T> => {
				const run = tail.then(mutation);
				tail = run.catch(() => {});
				return run;
			},
		} as unknown as AgentSession;
		// As sdk.ts does: the gate listener adds the tool after an await, long after the setting changed.
		cfgMotionEnabled.listen(settings, () => {
			void session.runToolRegistryMutation(async () => {
				await Bun.sleep(5);
				tools.push("motion");
			});
		});
		const { announced, link, unbind } = await bound(settings, tools, true, session);
		expect(announced()).toBe(false);
		cfgMotionEnabled.override(settings, true);
		await Bun.sleep(40);
		expect(announced()).toBe(true);
		expect((await link.ready()).instances.find(instance => instance.pid === 100)?.voter).toBe(true);
		unbind();
	});

	it("stops being a voter when both settings are turned off", async () => {
		const settings = Settings.isolated({ "motion.enabled": true, "mutex.enabled": true });
		const { announced, unbind } = await bound(settings, ["bash", "motion"]);
		expect(announced()).toBe(true);
		cfgMotionEnabled.override(settings, false);
		cfgMutexEnabled.override(settings, false);
		await Bun.sleep(0);
		expect(announced()).toBe(false);
		unbind();
	});
});

describe("motion widget", () => {
	/** Text only: what the widget says, not how it is coloured or spaced. */
	const plain = { fg: (_color: string, text: string) => text };
	const BOTH = { motion: true, mutex: true };
	const motion: CoordMotion = {
		id: "3",
		pid: 200,
		agent: "Main",
		text: "reboot the build host",
		since: 1_000,
		voters: [100, 300, 400, 500, 600, 700],
		ballots: [
			{ pid: 300, vote: "aye", at: 2 },
			{ pid: 400, vote: "aye", at: 2 },
			{ pid: 500, vote: "hold", reason: "upload running", at: 2 },
			{ pid: 600, vote: "nay", reason: "benchmark until 18:00", at: 2 },
		],
	};
	const state: CoordState = {
		mutexes: [],
		instances: [
			{ pid: 200, title: "deploy run" },
			{ pid: 500, title: "uploader" },
			{ pid: 600, title: "bench run" },
		],
		motions: [motion],
	};
	function widget(
		of: CoordState,
		self: number,
		options: { now?: number; hidden?: HiddenMotions; maxLines?: number; show?: typeof BOTH } = {},
	): string[] {
		return coordWidgetLines(of, self, plain, { now: 5_000, show: BOTH, ...options });
	}

	it("leads with the answer this session owes, names each session asked with its answer, then the reasons", () => {
		const lines = widget(state, 100);
		expect(lines[0]).toStartWith("answer owed");
		expect(lines[0]).toContain("motion #3");
		expect(lines[0]).toContain("reboot the build host");
		expect(lines[0]).toContain("deploy run");
		// Each mark sits with the name of the session that gave the answer.
		expect(lines[1]).toMatch(/○\s+this session/);
		expect(lines[1]).toMatch(/✓\s+pid 300/);
		expect(lines[1]).toMatch(/◐\s+uploader/);
		expect(lines[1]).toMatch(/✗\s+bench run/);
		expect(lines[1]).toMatch(/○\s+pid 700/);
		expect(lines[1]).toContain("/motion aye|hold|nay");
		const nay = lines.findIndex(line => /nay.*bench run.*benchmark until 18:00/.test(line));
		const hold = lines.findIndex(line => /hold.*uploader.*upload running/.test(line));
		expect(nay).toBeGreaterThan(1);
		expect(hold).toBeGreaterThan(nay);
		expect(lines).toHaveLength(4);
		// Answered here: the lead says the motion is open, and nobody is told to answer.
		const answered = widget(state, 300);
		expect(answered[0]).toStartWith("open");
		expect(answered[1]).not.toContain("/motion aye");
	});

	it("counts the answers, and names who is missing, once more sessions were asked than fit on a line", () => {
		const crowd: CoordMotion = {
			...motion,
			voters: Array.from({ length: 30 }, (_, index) => index + 1),
			ballots: [{ pid: 1, vote: "aye", at: 2 }],
		};
		const lines = widget({ ...state, motions: [crowd] }, 100);
		expect(lines[1]).toMatch(/✓\s*1 aye/);
		expect(lines[1]).toMatch(/◐\s*0 hold/);
		expect(lines[1]).toMatch(/✗\s*0 nay/);
		expect(lines[1]).toMatch(/○\s*29 no answer/);
		expect(lines[2]).toMatch(/no answer yet.*pid 2.*pid 3/);
	});

	it("shows a settled motion for half a minute, then drops it", () => {
		const settled: CoordState = { ...state, motions: [{ ...motion, outcome: "forced", by: 600, settledAt: 10_000 }] };
		expect(widget(settled, 100, { now: 20_000 })[0]).toMatch(/forced by bench run/);
		expect(widget(settled, 100, { now: 41_000 })).toEqual([]);
	});

	it("leaves a hidden motion off until it settles, or until the operator shows it again", () => {
		const hidden = new HiddenMotions();
		const other: CoordMotion = { ...motion, id: "4", text: "restart the proxy" };
		const both: CoordState = { ...state, motions: [motion, other] };
		hidden.hide([motion]);
		const lines = widget(both, 100, { hidden });
		expect(lines.join("\n")).not.toContain("reboot the build host");
		expect(lines[0]).toContain("restart the proxy");
		// A new answer is not a reason to come back; the outcome is.
		const answered: CoordMotion = { ...motion, ballots: [...motion.ballots, { pid: 700, vote: "aye", at: 3 }] };
		expect(widget({ ...state, motions: [answered] }, 100, { hidden })).toEqual([]);
		const failed: CoordState = { ...state, motions: [{ ...motion, outcome: "failed", settledAt: 6_000 }] };
		expect(widget(failed, 100, { now: 7_000, hidden })[0]).toContain("failed");

		// Settling forgot #3: hiding #4 leaves one hidden motion to bring back.
		hidden.hide([other]);
		expect(widget(both, 100, { hidden }).join("\n")).not.toContain("restart the proxy");
		expect(hidden.showAll()).toBe(1);
		expect(widget(both, 100, { hidden }).join("\n")).toContain("restart the proxy");
	});

	it("does not hide a later motion that reuses the id of a hidden one", () => {
		const hidden = new HiddenMotions();
		hidden.hide([motion]);
		// A daemon that started over numbers its motions from 1 again.
		const reused: CoordState = { ...state, motions: [{ ...motion, since: 90_000, text: "drain the queue" }] };
		expect(widget(reused, 100, { now: 95_000, hidden })[0]).toContain("drain the queue");
	});

	it("draws each block only when its own setting is on", () => {
		const held: CoordState = {
			...state,
			mutexes: [{ name: "gpu", holder: { pid: 100, agent: "Main", since: 1_000 }, waiters: [] }],
		};
		const text = (show: typeof BOTH) => widget(held, 100, { show }).join("\n");
		expect(text({ motion: true, mutex: false })).toContain("reboot the build host");
		expect(text({ motion: true, mutex: false })).not.toContain("gpu");
		expect(text({ motion: false, mutex: true })).toContain("gpu");
		expect(text({ motion: false, mutex: true })).not.toContain("reboot the build host");
		expect(text({ motion: false, mutex: false })).toBe("");
	});

	describe("within the dock's line cap", () => {
		const second: CoordMotion = { ...motion, id: "4", text: "restart the proxy", since: 1_500 };
		const crowded: CoordState = {
			...state,
			mutexes: [
				{ name: "gpu", holder: { pid: 100, agent: "Main", since: 1_000 }, waiters: [] },
				{ name: "disk", holder: { pid: 200, agent: "Main", since: 1_000 }, waiters: [] },
			],
			// Two open motions, each with a hold and a nay: five lines apiece when nothing is cut.
			motions: [
				{ ...motion, ballots: [...motion.ballots, { pid: 700, vote: "hold", reason: "deploying", at: 3 }] },
				{ ...second, ballots: [...motion.ballots, { pid: 700, vote: "hold", reason: "deploying", at: 3 }] },
			],
		};

		it("keeps the lines of a mutex this session holds, and says what it cut", () => {
			const lines = widget(crowded, 100);
			expect(lines.length).toBeLessThanOrEqual(MAX_WIDGET_LINES);
			expect(lines.some(line => line.includes("mutex gpu"))).toBe(true);
			expect(lines.some(line => line.includes("motion #3"))).toBe(true);
			expect(lines.some(line => line.includes("motion #4"))).toBe(true);
			expect(lines.at(-1)).toMatch(/more.*\/motion/);
		});

		it("keeps an owed motion and this session's mutex over a settled motion", () => {
			const settled: CoordMotion = { ...second, outcome: "carried", settledAt: 4_000 };
			const owed: CoordState = { ...crowded, motions: [settled, crowded.motions[0]!] };
			const lines = widget(owed, 100, { maxLines: 4 });
			expect(lines).toHaveLength(4);
			expect(lines.some(line => line.includes("mutex gpu"))).toBe(true);
			expect(lines[0]).toStartWith("answer owed");
			expect(lines.join("\n")).not.toContain("restart the proxy");
			expect(lines.at(-1)).toMatch(/more.*\/motion/);
		});

		it("gives each mutex of this session a line however many others there are", () => {
			const mine = ["a", "b", "c", "d", "e", "f"].map(name => ({
				name: `mine-${name}`,
				holder: { pid: 100, agent: "Main", since: 1_000 },
				waiters: [],
			}));
			const lines = widget({ ...crowded, mutexes: mine }, 100);
			for (const held of mine) expect(lines.some(line => line.includes(held.name))).toBe(true);
			expect(lines.length).toBeLessThanOrEqual(MAX_WIDGET_LINES);
		});
	});

	describe("bounding what a stranger wrote", () => {
		it("cuts a reason on a character boundary, never inside an emoji", () => {
			const reason = "🙂".repeat(100);
			const emoji: CoordState = {
				...state,
				motions: [{ ...motion, ballots: [{ pid: 600, vote: "nay", reason, at: 2 }] }],
			};
			const line = widget(emoji, 100).find(
				candidate => candidate.includes("bench run") && candidate.includes("🙂"),
			)!;
			expect(line).toBeDefined();
			expect(line.isWellFormed()).toBe(true);
			expect(line).toEndWith("…");
			expect(Bun.stringWidth(line)).toBeLessThanOrEqual(TRUNCATE_LENGTHS.TITLE + TRUNCATE_LENGTHS.CONTENT + 20);
			expect(line).not.toContain("🙂".repeat(TRUNCATE_LENGTHS.CONTENT));
		});

		it("cuts a session title wherever it is named", () => {
			const title = "x".repeat(300);
			const titled: CoordState = {
				...state,
				instances: [
					{ pid: 200, title },
					{ pid: 600, title },
				],
				mutexes: [
					{
						name: "gpu",
						holder: { pid: 200, agent: "Main", since: 1_000 },
						waiters: [{ pid: 600, agent: "Main", since: 1_200 }],
					},
				],
			};
			const text = widget(titled, 100).join("\n");
			expect(text).toContain("xxxx");
			expect(text).not.toContain("x".repeat(TRUNCATE_LENGTHS.TITLE + 1));
			expect(mutexListing(titled, { pid: 100, agent: "Main" })).not.toContain(
				"x".repeat(TRUNCATE_LENGTHS.TITLE + 1),
			);
		});
	});
});

describe("the widget follows the settings", () => {
	const plain = { fg: (_color: string, text: string) => text };

	/** A host that keeps what the widget last drew. */
	function host() {
		const drawn = { lines: undefined as readonly string[] | undefined };
		return {
			drawn,
			setHookWidget: (_key: string, content: readonly string[] | undefined) => {
				drawn.lines = content;
			},
		};
	}

	it("appears when motion.enabled is turned on mid-session, and goes when it is turned off", async () => {
		const mover = await session(100);
		const self = await session(200);
		await mover.move("Main", "reboot the build host");
		await delivered();
		const settings = Settings.isolated();
		const screen = host();
		const unwatch = watchCoordWidget(screen, settings, self, () => plain);
		try {
			expect(screen.drawn.lines).toBeUndefined();
			cfgMotionEnabled.set(settings, true);
			await delivered();
			expect(screen.drawn.lines?.join("\n")).toContain("reboot the build host");
			cfgMotionEnabled.override(settings, false);
			await delivered();
			expect(screen.drawn.lines).toBeUndefined();
		} finally {
			unwatch();
		}
	});

	it("shows the mutex lines alone while only mutex.enabled is on, and the motion lines once both are", async () => {
		const mover = await session(100);
		const self = await session(200);
		await mover.move("Main", "reboot the build host");
		await mover.acquire("gpu", "Main");
		await delivered();
		const settings = Settings.isolated();
		cfgMutexEnabled.set(settings, true);
		const screen = host();
		const unwatch = watchCoordWidget(screen, settings, self, () => plain);
		try {
			expect(screen.drawn.lines?.join("\n")).toContain("gpu");
			expect(screen.drawn.lines?.join("\n")).not.toContain("reboot the build host");
			cfgMotionEnabled.set(settings, true);
			await delivered();
			expect(screen.drawn.lines?.join("\n")).toContain("reboot the build host");
			expect(screen.drawn.lines?.join("\n")).toContain("gpu");
			cfgMutexEnabled.override(settings, false);
			await delivered();
			expect(screen.drawn.lines?.join("\n")).not.toContain("gpu");
		} finally {
			unwatch();
		}
	});
});

/** Runs `/motion <args>` as the operator would and returns what it said. */
async function runMotionCommand(args: string): Promise<string> {
	let said = "";
	const runtime = {
		settings: Settings.isolated({ "motion.enabled": true }),
		output: (text: string) => {
			said = text;
		},
	} as unknown as SlashCommandRuntime;
	const command = BUILTIN_COORD_SLASH_COMMANDS.find(spec => spec.name === "motion")!;
	await command.handle!({ name: "motion", args, text: `/motion ${args}` }, runtime);
	return said;
}

describe("/motion hide and show", () => {
	it("hides the named motion, or every one shown, and brings them back", async () => {
		const mover = await session(100);
		const self = await session(200);
		setCoordLinkForTests(self);
		const reboot = await mover.move("Main", "reboot the build host");
		const proxy = await (await session(300)).move("Main", "restart the proxy");
		await delivered();
		const shown = () =>
			coordWidgetLines(
				self.state,
				self.pid,
				{ fg: (_color, text) => text },
				{ show: { motion: true, mutex: true } },
			).join("\n");

		expect(await runMotionCommand(`hide #${proxy.id}`)).toContain(`#${proxy.id}`);
		expect(shown()).not.toContain("restart the proxy");
		expect(shown()).toContain("reboot the build host");
		expect(await runMotionCommand("hide")).toContain(`#${reboot.id}`);
		expect(shown()).toBe("");
		expect(hiddenMotions.hide((await self.ready()).motions)).toEqual([]);
		// The listing still has both.
		const listing = await runMotionCommand("");
		expect(listing).toContain("restart the proxy");
		expect(listing).toContain("reboot the build host");

		await runMotionCommand("show");
		expect(shown()).toContain("restart the proxy");
		expect(shown()).toContain("reboot the build host");
		expect(hiddenMotions.showAll()).toBe(0);
	});

	it("takes an id only as #<digits>: a number that starts a reason stays in the reason", async () => {
		const mover = await session(100);
		const self = await session(200);
		setCoordLinkForTests(self);
		const motion = await mover.move("Main", "restart the proxy");
		await delivered();

		await runMotionCommand("hold 5 minutes left");
		expect(motionTally((await mover.ready()).motions[0]!).hold).toMatchObject([
			{ pid: 200, reason: "5 minutes left" },
		]);
		await runMotionCommand(`nay #${motion.id} 7 jobs still running`);
		expect(motionTally((await mover.ready()).motions[0]!).nay).toMatchObject([
			{ pid: 200, reason: "7 jobs still running" },
		]);
	});

	it("refuses text after the id of hide, force and withdraw instead of reading it as another id", async () => {
		const mover = await session(100);
		const self = await session(200);
		setCoordLinkForTests(self);
		const motion = await mover.move("Main", "restart the proxy");
		await delivered();

		for (const verb of ["hide", "force", "withdraw"]) {
			expect(await runMotionCommand(`${verb} ${motion.id}`)).toStartWith("Usage: /motion");
		}
		expect((await mover.ready()).motions[0]!.outcome).toBeUndefined();
	});
});
