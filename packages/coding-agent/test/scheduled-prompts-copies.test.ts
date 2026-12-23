/**
 * Contract: a pending `/schedule` prompt is sent once and never lost when its session is copied from
 * outside (`--fork`, `/tan`, a move between machines) or opened by a second process.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	readScheduledPrompts,
	SCHEDULED_PROMPTS_CUSTOM_TYPE,
	type ScheduledPrompt,
	type ScheduledPromptsEntryData,
} from "@oh-my-pi/pi-coding-agent/session/scheduled-prompts";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	forkIfMovedAway,
	markSessionMoved,
	packSession,
	unpackSession,
} from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { createTestSession, disposeTestSessions, type TestSession } from "./helpers/t-agent-session-7";
import { makeAssistantMessage } from "./session-manager/helpers";

const HOUR = 3_600_000;
const SESSION_MANAGER_MODULE = path.join(import.meta.dir, "../src/session/session-manager.ts");

const dirs = useTempAgentDir("omp-scheduled-prompts-copies-");

function scheduled(id: number, text: string, dueAt = Date.now() + HOUR): ScheduledPrompt {
	return { id, text, dueAt, createdAt: Date.now() };
}

function snapshot(manager: SessionManager, nextId: number, prompts: ScheduledPrompt[]): void {
	manager.appendCustomEntry(SCHEDULED_PROMPTS_CUSTOM_TYPE, { nextId, prompts } satisfies ScheduledPromptsEntryData);
}

function open(file: string): Promise<SessionManager> {
	return SessionManager.open(file, undefined, undefined, { suppressBreadcrumb: true });
}

/** Open `file`, make one `write` and close it. */
async function writeOnce(file: string, write: (manager: SessionManager) => void): Promise<void> {
	const manager = await open(file);
	write(manager);
	await manager.close();
}

/** A closed one-turn session holding `prompts`; returns its file. */
async function sessionWith(nextId: number, prompts: ScheduledPrompt[]): Promise<string> {
	const manager = SessionManager.create(dirs.cwd);
	manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
	manager.appendMessage(makeAssistantMessage());
	snapshot(manager, nextId, prompts);
	await manager.close();
	return manager.getSessionFile()!;
}

async function pendingIn(file: string): Promise<{ nextId: number; texts: string[] }> {
	const { nextId, prompts } = readScheduledPrompts((await open(file)).getEntries());
	return { nextId, texts: prompts.map(prompt => prompt.text) };
}

async function messagesIn(file: string) {
	return (await open(file)).buildSessionContext().messages;
}

describe("a fork of a session with a pending prompt", () => {
	it("leaves the prompt with the source and keeps the messages", async () => {
		const source = await sessionWith(4, [scheduled(3, "later")]);
		const sourceBytes = fs.readFileSync(source, "utf8");

		const fork = await SessionManager.forkFrom(source, dirs.cwd);
		await fork.close();

		const copy = fork.getSessionFile()!;
		expect(await pendingIn(copy)).toEqual({ nextId: 4, texts: [] });
		expect(await messagesIn(copy)).toEqual(await messagesIn(source));
		expect(await pendingIn(source)).toEqual({ nextId: 4, texts: ["later"] });
		expect(fs.readFileSync(source, "utf8")).toBe(sourceBytes);
	});

	it("holds no prompt after /tan pairs the source's interrupted tool call", async () => {
		const source = await sessionWith(4, [scheduled(3, "later")]);
		await writeOnce(source, manager => {
			manager.appendMessage({
				...makeAssistantMessage(),
				content: [{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } }],
				stopReason: "toolUse",
			});
		});

		const fork = await SessionManager.forkFrom(source, dirs.cwd, undefined, undefined, {
			trigger: "tan",
			resetInheritedCost: true,
			repairInterruptedTail: true,
		});
		await fork.close();

		const copy = fork.getSessionFile()!;
		expect(await pendingIn(copy)).toEqual({ nextId: 4, texts: [] });
		expect((await messagesIn(copy)).map(message => message.role)).toEqual([
			"user",
			"assistant",
			"assistant",
			"toolResult",
		]);
		expect(await pendingIn(source)).toEqual({ nextId: 4, texts: ["later"] });
	});

	it("holds no prompt when resuming a session that moved to another machine, and says how many stayed", async () => {
		const source = await sessionWith(3, [scheduled(1, "later"), scheduled(2, "even later")]);
		await markSessionMoved(source, "cloud");

		const fork = await forkIfMovedAway(await open(source));
		await fork.close();

		expect(fork.getSessionFile()).not.toBe(source);
		expect(await pendingIn(fork.getSessionFile()!)).toEqual({ nextId: 3, texts: [] });
		const notice = fork.getEntries().at(-1);
		expect(notice?.type === "custom_message" && notice.content).toContain("2 pending scheduled prompts");
	});
});

describe("unpacking over a diverged local copy", () => {
	/**
	 * Pack a session holding "both" (#1) and "cancelled here" (#2), let `local` change the copy left
	 * behind, schedule "cloud only" (#3) on the other machine, and unpack that back here.
	 */
	async function roundTrip(local: (file: string, both: ScheduledPrompt) => Promise<void>) {
		const both = scheduled(1, "both");
		const cancelled = scheduled(2, "cancelled here");
		const file = await sessionWith(3, [both, cancelled]);
		await packSession(file, path.join(dirs.dir, "out.tar"));
		await local(file, both);

		const cloudCwd = path.join(dirs.dir, "cloud", "project");
		fs.mkdirSync(cloudCwd, { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		const cloud = await unpackSession(path.join(dirs.dir, "out.tar"), { cwd: cloudCwd });
		await writeOnce(cloud.sessionFile, manager => {
			// Same id as the prompt the laptop schedules after the copies diverged.
			const cloudOnly = { ...scheduled(3, "cloud only"), createdAt: both.createdAt + HOUR };
			snapshot(manager, 4, [both, cancelled, cloudOnly]);
		});
		await packSession(cloud.sessionFile, path.join(dirs.dir, "back.tar"));
		setAgentDir(dirs.dir);

		const result = await unpackSession(path.join(dirs.dir, "back.tar"), { cwd: dirs.cwd });
		expect(result.mode).toBe("forked");
		return { local: await pendingIn(file), fork: await pendingIn(result.sessionFile) };
	}

	function goOnLocally(file: string, both: ScheduledPrompt): Promise<void> {
		return writeOnce(file, manager => {
			manager.appendMessage({ role: "user", content: "laptop work", timestamp: Date.now() });
			snapshot(manager, 4, [both, scheduled(3, "laptop only")]);
		});
	}

	it("gives the fork only the prompts the local copy never held", async () => {
		expect(await roundTrip(goOnLocally)).toEqual({
			local: { nextId: 4, texts: ["both", "laptop only"] },
			fork: { nextId: 4, texts: ["cloud only"] },
		});
	});

	it("gives the fork every prompt when the local copy moved away", async () => {
		const { fork } = await roundTrip(async (file, both) => {
			await goOnLocally(file, both);
			await markSessionMoved(file, "cloud");
		});
		expect(fork).toEqual({ nextId: 4, texts: ["both", "cancelled here", "cloud only"] });
	});
});

/**
 * Resumes the session in argv, owns it from its first write and never sends a scheduled prompt, as a
 * print or RPC process does. `settle` records its prompts as sent or cancelled; `close` ends it.
 */
const HOLDER_SCRIPT = `import { SessionManager } from ${JSON.stringify(SESSION_MANAGER_MODULE)};
const manager = await SessionManager.open(process.argv.at(-1), undefined, undefined, { suppressBreadcrumb: true });
manager.appendMessage({ role: "user", content: "holder turn", timestamp: Date.now() });
await manager.flush();
process.on("message", async command => {
	if (command === "close") {
		await manager.close();
		process.exit(0);
	}
	manager.appendCustomEntry(${JSON.stringify(SCHEDULED_PROMPTS_CUSTOM_TYPE)}, { nextId: 2, prompts: [] });
	await manager.flush();
	process.send("settled");
});
process.send("ready");`;

describe("a session opened while another process has it open", () => {
	let daemon: IsolatedDaemon;
	beforeAll(async () => {
		daemon = await IsolatedDaemon.running();
	});
	afterAll(() => daemon.dispose());

	const holders: Bun.Subprocess[] = [];
	afterEach(async () => {
		await disposeTestSessions();
		for (const holder of holders.splice(0)) {
			holder.kill("SIGKILL");
			await holder.exited;
		}
	});

	/** Another process that has `file` open. */
	async function holdElsewhere(file: string): Promise<{ settle(): Promise<void>; close(): Promise<void> }> {
		let reply = Promise.withResolvers<void>();
		// The live `process.env`, so the holder meets this process's session-owner leases.
		const child = Bun.spawn([process.execPath, "-e", HOLDER_SCRIPT, file], {
			stderr: "pipe",
			env: process.env,
			ipc: () => reply.resolve(),
		});
		holders.push(child);
		void child.exited.then(async () =>
			reply.reject(new Error(`The holder exited early: ${await new Response(child.stderr).text()}`)),
		);
		await reply.promise;
		return {
			settle() {
				reply = Promise.withResolvers();
				child.send("settle");
				return reply.promise;
			},
			async close() {
				child.send("close");
				await child.exited;
			},
		};
	}

	/** Start the scheduler. `settled` waits until `left` prompts remain and no turn runs, then reports what was sent. */
	function startScheduler({ session }: TestSession) {
		let notices = 0;
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "schedule") notices++;
		});
		session.scheduledPrompts.start();
		return {
			noticed: () => notices,
			async settled(left: number): Promise<string[]> {
				await waitFor(() => session.scheduledPrompts.prompts.length === left, `${left} prompts to remain`);
				await session.waitForIdle();
				return session.messages
					.flatMap(message => {
						if (message.role !== "user") return [];
						const { content } = message;
						if (typeof content === "string") return content;
						return content.map(part => ("text" in part ? part.text : "")).join("");
					})
					.filter(text => text.startsWith("send "));
			},
		};
	}

	it("sends its own prompt at once and the inherited one only after the other process closed without sending it", async () => {
		const file = await sessionWith(2, [scheduled(1, "send inherited", Date.now() - 1)]);
		const holder = await holdElsewhere(file);
		const test = createTestSession({
			sessionManager: await open(file),
			responses: [{ content: ["ok"] }, { content: ["ok"] }],
		});
		// Scheduling it is the write that moves the session to its own file.
		test.session.scheduledPrompts.add("send own", Date.now() - 1);
		const sibling = test.sessionManager.getSessionFile()!;
		expect(sibling).not.toBe(file);

		const scheduler = startScheduler(test);
		expect(await scheduler.settled(1)).toEqual(["send own"]);
		await test.sessionManager.flush();
		expect((await pendingIn(sibling)).texts).toEqual(["send inherited"]);

		await holder.close();
		expect(await scheduler.settled(0)).toEqual(["send own", "send inherited"]);
		expect(scheduler.noticed()).toBe(1);
	}, 30_000);

	it("drops an inherited prompt the other process settled while it still has the session open", async () => {
		const file = await sessionWith(2, [scheduled(1, "send inherited", Date.now() - 1)]);
		const holder = await holdElsewhere(file);
		const test = createTestSession({ sessionManager: await open(file) });
		test.sessionManager.appendMessage({ role: "user", content: "moves off", timestamp: Date.now() });
		expect(test.sessionManager.getSessionFile()).not.toBe(file);
		await holder.settle();

		const scheduler = startScheduler(test);
		expect(await scheduler.settled(0)).toEqual([]);
		expect(test.mock.calls).toHaveLength(0);
	}, 30_000);

	it("sends the prompt of a session whose header says it continues itself", async () => {
		const file = await sessionWith(2, [scheduled(1, "send inherited", Date.now() - 1)]);
		const lines = fs.readFileSync(file, "utf8").split("\n");
		const index = lines.findIndex(line => line.includes('"type":"session"'));
		const header = JSON.parse(lines[index]);
		lines[index] = JSON.stringify({ ...header, continuationOf: header.id });
		fs.writeFileSync(file, lines.join("\n"));
		const test = createTestSession({ sessionManager: await open(file), responses: [{ content: ["ok"] }] });

		expect(await startScheduler(test).settled(0)).toEqual(["send inherited"]);
	});

	it("sends the inherited prompt while the lease service cannot tell whether another process is there", async () => {
		const file = await sessionWith(2, [scheduled(1, "send inherited", Date.now() - 1)]);
		class UnansweredProbe extends FileSessionStorage {
			override claimSession(...args: Parameters<FileSessionStorage["claimSession"]>): (() => void) | null {
				// Refused for the original file only: the first write moves the session off it.
				return args[1] === file ? null : super.claimSession(...args);
			}
			override isSessionOwnedElsewhere(_sessionPath: string, whenUnknown = true): boolean {
				return whenUnknown;
			}
		}
		const sessionManager = await SessionManager.open(file, undefined, new UnansweredProbe(), {
			suppressBreadcrumb: true,
		});
		const test = createTestSession({ sessionManager, responses: [{ content: ["ok"] }] });
		sessionManager.appendMessage({ role: "user", content: "moves off", timestamp: Date.now() });
		expect(sessionManager.getSessionFile()).not.toBe(file);

		expect(await startScheduler(test).settled(0)).toEqual(["send inherited"]);
	});
});
