/** Time spent (`time_spent`): the time omp worked in a session, added up over its runs and omp restarts. */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { AsyncJobManager } from "../../src/async/job-manager";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { UserWaitOptions } from "../../src/extensibility/extensions/user-wait";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionAdvisors } from "../../src/session/session-advisors";
import { SessionManager } from "../../src/session/session-manager";
import { useSessionHarness } from "../helpers/agent-session-8";
import { assistantMessage } from "../helpers/tcodingagen17";
import { disposeStatusLines, lineText, statusLine } from "../helpers/session-status-line";
import { useInMemorySettings } from "../helpers/ucodingagen13";

useInMemorySettings();

const START = 1_700_000_000_000;
const MINUTE = 60_000;

let dir: TempDir;
let elapsed = 0;
let wallOffset = 0;

/** Lets `minutes` pass on both clocks. */
function pass(minutes: number): void {
	elapsed += minutes * MINUTE;
	setSystemTime(START + wallOffset + elapsed);
}

/** Sets the system time `minutes` off; no time passes. */
function setClockOff(minutes: number): void {
	wallOffset = minutes * MINUTE;
	setSystemTime(START + wallOffset + elapsed);
}

beforeEach(() => {
	dir = TempDir.createSync("omp-active-time-");
	elapsed = 0;
	wallOffset = 0;
	setSystemTime(START);
	spyOn(performance, "now").mockImplementation(() => elapsed);
});

describe("time spent", () => {
	const harness = useSessionHarness();
	type Step = (session: AgentSession) => void | Promise<void>;
	const steps: Step[] = [];

	afterEach(() => {
		steps.length = 0;
		disposeStatusLines();
		setSystemTime();
		dir.removeSync();
	});

	const create = () => SessionManager.create(dir.path(), dir.path());
	const reopen = (file: string) => SessionManager.open(file, dir.path());

	/** A session as an omp process runs it, with its status line; each model call runs the next step. */
	function start(sessionManager: SessionManager, jobs?: AsyncJobManager) {
		const { session } = harness.create({
			sessionManager,
			mock: {
				handler: async () => {
					await Bun.sleep(1);
					await steps.shift()?.(session);
					return { content: ["ok"] };
				},
			},
			settings: { "todo.enabled": false },
			config: {
				agentId: "Main",
				agentRegistry: new AgentRegistry(),
				asyncJobManager: jobs,
				allowSessionModelFallback: true,
			},
		});
		const line = statusLine(session, { preset: "custom", leftSegments: ["time_spent"], rightSegments: [] });
		// As the event controller does.
		session.subscribe(event => {
			if (event.type === "agent_start") line.markActivityStart();
			if (event.type === "agent_end") line.markActivityEnd();
		});
		const minutes = () => {
			line.refresh();
			return line.facts().activeMs / MINUTE;
		};
		const run = async (...work: Step[]) => {
			steps.push(...work);
			await session.prompt("go");
			await session.waitForRunEnd();
		};
		return { session, line, minutes, run, file: sessionManager.getSessionFile()! };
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

	it("goes on from its total after omp restarts, without the time between runs or while omp was closed", async () => {
		const first = start(create());
		await first.run(() => pass(5));
		pass(30);
		await first.run(() => pass(2));
		await first.session.dispose();
		pass(600);

		const second = start(await reopen(first.file));
		expect(second.minutes()).toBe(7);
		await second.run(() => pass(4));
		expect(second.minutes()).toBe(11);
		expect(lineText(second.line)).not.toContain("≥");
	});

	it("leaves out every wait for the user once, also those before a queued prompt of the same run", async () => {
		const omp = start(create());
		await omp.run(
			async session => {
				pass(1);
				const first = open(session);
				const second = open(session, { timed: true });
				pass(10);
				expect(omp.minutes()).toBe(1);
				await first();
				await second();
				pass(1);
				const own = open(session, { userOpened: "command" });
				pass(1);
				await own();
				await session.followUp("and then this");
			},
			async session => {
				pass(1);
				const answer = open(session);
				pass(20);
				await answer();
				pass(1);
			},
		);
		expect(omp.minutes()).toBe(5);
		await omp.session.dispose();
		expect(start(await reopen(omp.file)).minutes()).toBe(5);
	});

	it("leaves out the whole wait for a question that a new prompt does not end", async () => {
		const omp = start(create());
		let answer = async () => {};
		await omp.run(
			async session => {
				pass(1);
				answer = open(session);
				pass(10);
				await session.followUp("and then this");
			},
			async session => {
				expect(session.userWaits).toEqual({ ms: 0, since: START + 11 * MINUTE });
				pass(20);
				expect(omp.minutes()).toBe(1);
				const second = open(session);
				pass(5);
				await answer();
				pass(5);
				await second();
				pass(2);
			},
		);
		expect(omp.minutes()).toBe(3);
		await omp.session.dispose();
		expect(start(await reopen(omp.file)).minutes()).toBe(3);
	});

	it.each(["ends by itself", "is stopped with Esc"])("leaves out a wait still open when the run %s", async how => {
		const omp = start(create());
		let answer = async () => {};
		await omp.run(async session => {
			pass(4);
			answer = open(session);
			pass(10);
			if (how === "is stopped with Esc") void session.abort();
		});
		pass(30);
		expect(omp.minutes()).toBe(4);
		// The late answer starts nothing, and the next run counts as usual.
		await answer();
		pass(30);
		expect(omp.minutes()).toBe(4);
		await omp.run(() => pass(2));
		expect(omp.minutes()).toBe(6);
		await omp.session.dispose();
		expect(start(await reopen(omp.file)).minutes()).toBe(6);
	});

	it("counts and saves the wait for a background job, which ends without a message", async () => {
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		const omp = start(create(), jobs);
		const done = Promise.withResolvers<string>();
		let id = "";
		steps.push(() => {
			id = jobs.register("bash", "build", () => done.promise, { ownerId: "Main" });
			pass(1);
		});
		await omp.session.prompt("go");
		pass(8);
		jobs.acknowledgeDeliveries([id]);
		done.resolve("built");
		await omp.session.waitForRunEnd();
		const leaf = omp.session.sessionManager.getLeafId();
		await omp.session.sessionManager.flush();

		const saved = await reopen(omp.file);
		expect(saved.getLeafId()).toBe(leaf);
		expect(start(saved).minutes()).toBe(9);
		await jobs.dispose();
	});

	it("keeps the time up to the last saved entry when omp is killed mid-run", async () => {
		const omp = start(create());
		let killed: SessionManager | undefined;
		await omp.run(
			async session => {
				pass(5);
				await session.followUp("more");
			},
			async () => {
				pass(3);
				killed = await reopen(omp.file);
			},
		);
		expect(start(killed!).minutes()).toBe(5);
	});

	it("follows the session: a switch and back, /new, /clear, a compaction, a /tree move, a moved file", async () => {
		const omp = start(create());
		const { session } = omp;
		await omp.run(() => pass(6));
		const firstReply = session.sessionManager.getLeafId()!;
		await omp.run(() => pass(2));

		session.sessionManager.appendCompaction("summary", undefined, firstReply, 100, {});
		expect(omp.minutes()).toBe(8);
		await session.navigateTree(firstReply);
		expect(omp.minutes()).toBe(8);
		await session.resetSessionContext();
		expect(omp.minutes()).toBe(8);

		await session.newSession();
		expect(omp.minutes()).toBe(0);
		await omp.run(() => pass(1));
		const other = session.sessionFile!;
		await session.switchSession(omp.file);
		expect(omp.minutes()).toBe(8);
		await omp.run(() => pass(1));
		await session.switchSession(other);
		expect(omp.minutes()).toBe(1);

		await session.switchSession(omp.file);
		await session.sessionManager.moveTo(dir.path(), path.join(dir.path(), "elsewhere"));
		expect(session.sessionFile).not.toBe(omp.file);
		expect(omp.minutes()).toBe(9);
		await session.dispose();
		expect(start(await reopen(session.sessionFile!)).minutes()).toBe(9);
	});

	it("starts over in a fork and in a session branched into a new file, also after a restart", async () => {
		const omp = start(create());
		const { session } = omp;
		await omp.run(() => pass(6));
		const reply = session.sessionManager.getLeafId()!;
		await omp.run(() => pass(2));

		await session.fork();
		expect(omp.minutes()).toBe(0);
		await omp.run(() => pass(3));
		const forked = session.sessionFile!;
		session.sessionManager.createBranchedSession(reply, { trigger: "rewind" });
		expect(omp.minutes()).toBe(0);
		await omp.run(() => pass(1));
		const branched = session.sessionFile!;
		await session.dispose();

		expect(start(await reopen(forked)).minutes()).toBe(3);
		expect(start(await reopen(branched)).minutes()).toBe(1);
		expect(start(await reopen(omp.file)).minutes()).toBe(8);
		expect(start(await SessionManager.forkFrom(forked, dir.path(), dir.path())).minutes()).toBe(0);
	});

	it("moves the count to a fork made while the run waits for a background job", async () => {
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		const omp = start(create(), jobs);
		const { session } = omp;
		const done = Promise.withResolvers<string>();
		let id = "";
		steps.push(() => {
			id = jobs.register("bash", "build", () => done.promise, { ownerId: "Main" });
			pass(1);
		});
		await session.prompt("go");
		pass(4);
		// The fork's setup takes time as well, which is the parent's.
		const flush = session.sessionManager.flush.bind(session.sessionManager);
		spyOn(session.sessionManager, "flush").mockImplementationOnce(async () => {
			await flush();
			pass(3);
		});
		const drain = SessionAdvisors.prototype.drainAndDetachRecorders;
		spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
			this: SessionAdvisors,
		) {
			await drain.call(this);
			pass(7);
		});
		await session.fork();
		expect(omp.minutes()).toBe(0);
		pass(2);
		expect(omp.minutes()).toBe(2);
		jobs.acknowledgeDeliveries([id]);
		done.resolve("built");
		await session.waitForRunEnd();
		const forked = session.sessionFile!;
		await session.dispose();
		expect(start(await reopen(forked)).minutes()).toBe(2);
		expect(start(await reopen(omp.file)).minutes()).toBe(15);
		await jobs.dispose();
	});

	it.each([
		["opens the other session", false],
		["fails", true],
	])("keeps the time of a switch's setup in the session that is left when the switch %s", async (_what, fails) => {
		const other = create();
		other.appendMessage({ role: "user", content: "hi", timestamp: 0 });
		other.appendMessage(assistantMessage("hello"));
		await other.close();
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		const omp = start(create(), jobs);
		const { session } = omp;
		const done = Promise.withResolvers<string>();
		let id = "";
		steps.push(() => {
			id = jobs.register("bash", "build", () => done.promise, { ownerId: "Main" });
			pass(1);
		});
		await session.prompt("go");
		pass(4);
		const drain = SessionAdvisors.prototype.drainAndDetachRecorders;
		spyOn(SessionAdvisors.prototype, "drainAndDetachRecorders").mockImplementationOnce(async function (
			this: SessionAdvisors,
		) {
			await drain.call(this);
			pass(7);
		});
		if (fails) {
			spyOn(session.sessionManager, "setSessionFile").mockRejectedValueOnce(new Error("unreadable"));
			await expect(session.switchSession(other.getSessionFile()!)).rejects.toThrow("unreadable");
			expect(omp.minutes()).toBe(12);
			pass(2);
			expect(omp.minutes()).toBe(14);
			jobs.acknowledgeDeliveries([id]);
			done.resolve("built");
			await session.waitForRunEnd();
		} else {
			await session.switchSession(other.getSessionFile()!);
			expect(session.sessionManager.getActiveTime()).toMatchObject({ ms: 0 });
			done.resolve("built");
		}
		await session.dispose();
		const saved = await reopen(omp.file);
		expect(saved.getActiveTime().ms / MINUTE).toBe(fails ? 14 : 12);
		await saved.close();
		await jobs.dispose();
	});

	it.each<[string, { fails?: true; nested?: true }]>([
		["commits", {}],
		["fails after the old run ended", { fails: true }],
		["first refuses a switch started inside it", { nested: true }],
	])(
		"counts nothing in the opened session for a question answered while the switch changes directory, when it %s",
		async (_what, { fails, nested }) => {
			const store = async (name: string) => {
				const cwd = path.join(dir.path(), name);
				await fs.mkdir(cwd);
				const stored = start(SessionManager.create(cwd, dir.path()));
				await stored.run(() => pass(1));
				await stored.session.dispose();
				return stored.file;
			};
			const target = await store("target");
			const refused = await store("refused");
			const saved = await Bun.file(target).text();

			const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
			const omp = start(create(), jobs);
			const { session } = omp;
			const done = Promise.withResolvers<string>();
			steps.push(() => {
				jobs.register("bash", "build", () => done.promise, { ownerId: "Main" });
				pass(1);
			});
			await session.prompt("go");
			pass(4);
			let asked = false;
			const onCwdChange = async () => {
				// A failed switch changes the directory back.
				if (asked) return true;
				asked = true;
				if (nested) expect(await session.switchSession(refused, { onCwdChange: async () => false })).toBe(false);
				const answer = open(session);
				pass(3);
				await answer();
				pass(5);
				return true;
			};
			if (fails) {
				spyOn(SessionAdvisors.prototype, "resetSessionState").mockImplementationOnce(() => {
					throw new Error("no advisors");
				});
				await expect(session.switchSession(target, { onCwdChange })).rejects.toThrow("no advisors");
				expect(await Bun.file(target).text()).toBe(saved);
				expect(omp.minutes()).toBe(5);
			} else {
				expect(await session.switchSession(target, { onCwdChange })).toBe(true);
				expect(omp.minutes()).toBe(1);
				await omp.run(() => pass(2));
				expect(omp.minutes()).toBe(3);
			}
			expect(asked).toBe(true);
			done.resolve("built");
			await session.dispose();
			expect(start(await reopen(target)).minutes()).toBe(fails ? 1 : 3);
			expect(start(await reopen(omp.file)).minutes()).toBe(5);
			await jobs.dispose();
		},
	);

	it("goes on in the copy a transferred session continues in", async () => {
		const omp = start(create());
		await omp.run(() => pass(6));
		await omp.session.dispose();
		const copy = await SessionManager.forkFrom(omp.file, dir.path(), dir.path(), undefined, { trigger: "transfer" });
		expect(start(copy).minutes()).toBe(6);
	});

	it("gives each of two writers of one session its own time, never the sum", async () => {
		const omp = start(create());
		await omp.run(() => pass(6));
		await omp.session.sessionManager.flush();

		const second = start(await reopen(omp.file));
		await second.run(() => pass(3));
		await omp.run(() => pass(1));
		expect(second.minutes()).toBe(9);
		expect(omp.minutes()).toBe(7);
		await omp.session.dispose();
		expect(start(await reopen(omp.file)).minutes()).toBe(9);
	});

	it("starts a fork at zero when another writer saved more time in the parent", async () => {
		const omp = start(create());
		await omp.run(() => pass(6));
		await omp.session.sessionManager.flush();
		const second = start(await reopen(omp.file));
		await second.run(() => pass(3));
		await second.session.sessionManager.flush();

		// A full rewrite finds the other writer's reply in the file and keeps it.
		await omp.session.sessionManager.rewriteEntries();
		await omp.session.fork();
		expect(omp.minutes()).toBe(0);
		await omp.run(() => pass(2));
		expect(omp.minutes()).toBe(2);
		const forked = omp.session.sessionFile!;
		await omp.session.dispose();
		expect(start(await reopen(forked)).minutes()).toBe(2);
	});

	it("shows a lower bound for a session with replies from before the time was saved", async () => {
		const omp = start(create());
		await omp.run(() => pass(6));
		await omp.session.dispose();
		const older = (await Bun.file(omp.file).text()).replace(/,"activeMs":\d+/g, "");
		await Bun.write(omp.file, older);

		const resumed = start(await reopen(omp.file));
		expect(lineText(resumed.line)).not.toMatch(/\d/);
		await resumed.run(() => pass(4));
		resumed.line.refresh();
		expect(lineText(resumed.line)).toContain("≥ 4m");
		// A fork's own time is known.
		await resumed.session.fork();
		await resumed.run(() => pass(2));
		resumed.line.refresh();
		expect(lineText(resumed.line)).toContain("2m");
		expect(lineText(resumed.line)).not.toContain("≥");
	});

	it("knows the time of a session opened from a /btw answer in a session from before the time was saved", async () => {
		const omp = start(create());
		await omp.run(() => pass(6));
		await omp.session.dispose();
		await Bun.write(omp.file, (await Bun.file(omp.file).text()).replace(/,"activeMs":\d+/g, ""));

		const { session, line, run } = start(await reopen(omp.file));
		const { sessionManager } = session;
		await session.branchFromBtw(
			"why?",
			{ ...assistantMessage("because"), timestamp: START },
			sessionManager.getLeafId()!,
			sessionManager.getSessionId(),
		);
		expect(session.sessionFile).not.toBe(omp.file);
		await run(() => pass(4));
		line.refresh();
		expect(lineText(line)).toContain("4m");
		expect(lineText(line)).not.toContain("≥");
		const branched = session.sessionFile!;
		await session.dispose();

		const resumed = start(await reopen(branched));
		expect(resumed.minutes()).toBe(4);
		expect(lineText(resumed.line)).not.toContain("≥");
	});

	it("claims no time for a session imported from another agent", async () => {
		const imported = SessionManager.inMemory(dir.path());
		const timestamp = new Date(START).toISOString();
		// As the stores of other agents' sessions do.
		imported.ingestReplicatedEntry({
			type: "message",
			id: "ask",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hi", timestamp: START },
		});
		imported.ingestReplicatedEntry({
			type: "message",
			id: "reply",
			parentId: "ask",
			timestamp,
			message: { ...assistantMessage("hello"), timestamp: START },
		});
		const omp = start(await imported.persistCopy({ sessionDir: dir.path() }));
		await omp.run(() => pass(2));
		omp.line.refresh();
		expect(lineText(omp.line)).toContain("≥ 2m");
	});

	it("measures time passed when the system clock is set back or forward mid-run", async () => {
		const omp = start(create());
		await omp.run(() => {
			pass(5);
			setClockOff(-60);
			expect(omp.minutes()).toBe(5);
			pass(1);
			setClockOff(600);
			pass(1);
			expect(omp.minutes()).toBe(7);
		});
		expect(omp.minutes()).toBe(7);
		await omp.session.dispose();
		expect(start(await reopen(omp.file)).minutes()).toBe(7);
	});
});
