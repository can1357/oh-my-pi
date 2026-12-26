import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-costs";
import { ADVISOR_TRANSCRIPT_FILENAME } from "@oh-my-pi/pi-coding-agent/advisor/transcript-names";
import { archiveGrep, readTranscript } from "@oh-my-pi/pi-coding-agent/archive/activity";
import { listRecentSessions, readSessionPaths } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { copySessionArtifacts, SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	backgroundSessionWritesSettled,
	FileSessionStorage,
	setBackgroundSessionWrites,
	settleBackgroundSessionWritesIn,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import type { SessionTitleUpdate } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import {
	recordToolApprovalRequested,
	recordToolApprovalResolved,
} from "@oh-my-pi/pi-coding-agent/session/tool-approval-records";
import { ContextNotesTool } from "@oh-my-pi/pi-coding-agent/tools/context-notes";
import { Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { AgentActivityIndex } from "../../src/activity";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type HeldSessionWrites, holdSessionWrites } from "../helpers/held-session-write";

setDefaultTimeout(30_000);

let daemon: IsolatedDaemon;
beforeAll(async () => {
	daemon = await IsolatedDaemon.running();
});
afterAll(() => daemon.dispose());

let temp: TempDir;
let manager: SessionManager;
let held: HeldSessionWrites | undefined;
beforeEach(async () => {
	temp = TempDir.createSync("omp-background-writes-");
	manager = SessionManager.create(temp.path(), temp.path(), new FileSessionStorage());
	await manager.ensureOnDisk();
	manager.appendCustomEntry("probe", "saved");
});
afterEach(async () => {
	held?.release();
	held = undefined;
	setBackgroundSessionWrites(false);
	await manager.close();
	temp.removeSync();
});

/** The lines of `file`, in order; every one must parse. */
function linesIn(file: string) {
	return fs
		.readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line));
}

/** The probe entries in `file`, in file order. */
function probesIn(file: string): unknown[] {
	return linesIn(file)
		.filter(entry => entry.type === "custom" && entry.customType === "probe")
		.map(entry => entry.data);
}

const probe = (name: string): string => manager.appendCustomEntry("probe", name);

describe.skipIf(process.platform === "win32")("session writes in the background", () => {
	it("returns while the disk is busy and saves the entries in order", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		probe("first");
		probe("second");
		const saves = manager.pendingSaves();
		expect(saves).toBeDefined();
		expect(probesIn(file)).toEqual(["saved"]);
		held.release();
		await saves;
		expect(probesIn(file)).toEqual(["saved", "first", "second"]);
		expect(manager.pendingSaves()).toBeUndefined();
	});

	describe("beside a title change", () => {
		class TitleStorage extends FileSessionStorage {
			/** Runs before a title slot update, which waits for it. */
			before: (() => Promise<void>) | undefined;
			/** Runs right after one, which does not wait for it. */
			after: (() => Promise<void>) | undefined;
			override async updateSessionTitle(filePath: string, update: SessionTitleUpdate): Promise<void> {
				await this.before?.();
				await super.updateSessionTitle(filePath, update);
				void this.after?.();
			}
		}
		const openWithTitleStorage = async (): Promise<TitleStorage> => {
			await manager.close();
			const storage = new TitleStorage();
			manager = SessionManager.create(temp.path(), temp.path(), storage);
			await manager.ensureOnDisk();
			held = holdSessionWrites(temp.path());
			return storage;
		};
		/** Whether `wait` is open once every promise that could settle has. */
		const isPending = (wait: Promise<void>) =>
			Promise.race([wait.then(() => false), setImmediate().then(() => true)]);

		it("waits for the title after the queued line is saved", async () => {
			const storage = await openWithTitleStorage();
			const file = manager.getSessionFile()!;
			const reached = Promise.withResolvers<void>();
			const title = Promise.withResolvers<void>();
			storage.before = () => {
				reached.resolve();
				return title.promise;
			};
			const rename = manager.setSessionName("Renamed", "user");
			await reached.promise;
			probe("during the rename");
			const saves = manager.pendingSaves()!;
			held!.release();
			await backgroundSessionWritesSettled(file);
			const saved = probesIn(file);
			const pending = await isPending(saves);
			title.resolve();
			await Promise.all([saves, rename]);
			expect(saved).toEqual(["during the rename"]);
			expect(pending).toBe(true);
		});

		// The title counts as pending for a few microtasks after it was saved.
		it("waits for a line queued just as the title is saved", async () => {
			const storage = await openWithTitleStorage();
			const early: number[] = [];
			for (let ticks = 0; ticks < 20; ticks++) {
				const recorded = Promise.withResolvers<{ saves: Promise<void> }>();
				storage.after = async () => {
					for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
					probe(`tick ${ticks}`);
					recorded.resolve({ saves: manager.pendingSaves()! });
				};
				await manager.setSessionName(`Title ${ticks}`, "user");
				const { saves } = await recorded.promise;
				if (!(await isPending(saves))) early.push(ticks);
			}
			expect(early).toEqual([]);
		});
	});

	/** Another session with one probe entry in its file. */
	const otherSession = async (): Promise<string> => {
		const other = SessionManager.create(temp.path(), temp.path(), new FileSessionStorage());
		other.appendMessage(createAssistantMessage("other"));
		await other.close();
		return other.getSessionFile()!;
	};
	const actions: Record<string, () => unknown> = {
		"a blocking flush": () => manager.flushSync(),
		"a flush": () => manager.flush(),
		"a full rewrite": () => manager.rewriteEntries(),
		"a rename": () => manager.setSessionName("Renamed", "user"),
		"a fork": () => manager.fork(),
		"a branch into a new file": () => manager.createBranchedSession(manager.getLeafId()!),
		"a move": () => manager.moveTo(fs.mkdtempSync(path.join(temp.path(), "moved-")), temp.path()),
		"a move to another directory": () =>
			manager.moveTo(temp.path(), fs.mkdtempSync(path.join(temp.path(), "sessions-"))),
		"a new session": () => manager.newSession(),
		"a resume": async () => manager.setSessionFile(await otherSession()),
		"a close": () => manager.close(),
		"a seal and close": () => {
			manager.seal();
			return manager.close();
		},
		"a second reader": async () => (await SessionManager.open(manager.getSessionFile()!, temp.path())).close(),
		"turning background writes off": () => setBackgroundSessionWrites(false),
	};
	for (const [name, act] of Object.entries(actions)) {
		it(`keeps queued entries, once and in order, across ${name}`, async () => {
			const before = manager.getSessionFile()!;
			held = holdSessionWrites(temp.path());
			probe("first");
			probe("second");
			// The held write is another file's, so only the lines of this session have to be done.
			if (name === "turning background writes off") held.release();
			await act();
			const file = fs.existsSync(before) ? before : manager.getSessionFile()!;
			expect(probesIn(file)).toEqual(["saved", "first", "second"]);
		});
	}

	for (const name of ["a fork", "a new session", "a resume"]) {
		it(`keeps an entry recorded while ${name} is under way in one of the two files, once`, async () => {
			const before = manager.getSessionFile()!;
			setBackgroundSessionWrites(true);
			const acted = actions[name]!();
			probe("meanwhile");
			await setImmediate();
			await acted;
			await manager.flush();
			const all = [...probesIn(before), ...(name === "a fork" ? [] : probesIn(manager.getSessionFile()!))];
			expect(all).toEqual(["saved", "meanwhile"]);
		});
	}

	it("writes an entry of a second manager of the session behind the ones already queued", async () => {
		const file = manager.getSessionFile()!;
		// What a command still running keeps when the user switches to another session.
		const detached = manager.cloneCurrentSession();
		held = holdSessionWrites(temp.path());
		probe("first");
		probe("second");
		detached.appendCustomEntry("probe", "detached");
		await detached.close();
		expect(probesIn(file)).toEqual(["saved", "first", "second", "detached"]);
	});

	const readers: Record<string, (file: string) => Promise<unknown>> = {
		"the tree of a fork family": async file => (await readSessionPaths([file]))[0]?.steps.at(-1)?.reply,
		"a session listing": async file => (await listRecentSessions({ files: [file], limit: 1 }))[0]?.lastReply,
	};
	for (const [name, read] of Object.entries(readers)) {
		it(`shows a queued reply in ${name}`, async () => {
			manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
			manager.appendMessage(createAssistantMessage("older"));
			held = holdSessionWrites(temp.path());
			manager.appendMessage(createAssistantMessage("newest"));
			expect(await read(manager.getSessionFile()!)).toBe("newest");
		});
	}

	it("waits for a queued reply in the activity list without blocking", async () => {
		manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
		held = holdSessionWrites(temp.path());
		manager.appendMessage(createAssistantMessage("newest"));
		const activity = new AgentActivityIndex();
		const synced = activity.sync("Main", manager.getSessionFile()!);
		await setImmediate();
		// A blocking wait would have written the line on this thread by now.
		expect(manager.pendingSaves()).toBeDefined();
		held.release();
		await synced;
		expect(activity.query({ search: "newest" })[0]?.summary).toBe("newest");
	});

	it("saves the records of parallel approvals without writing on the thread that reads keys", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		const { writeSync } = fs;
		const writtenHere: string[] = [];
		vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string | Uint8Array, ...rest: number[]) => {
			writtenHere.push(typeof data === "string" ? data : Buffer.from(data).toString());
			return (writeSync as (...args: unknown[]) => number)(fd, data, ...rest);
		}) as typeof fs.writeSync);
		try {
			probe("history");
			const request = (toolCallId: string) =>
				recordToolApprovalRequested(manager, { toolCallId, toolName: "bash", approvalMode: "always-ask" });
			let recorded = false;
			const requests = Promise.all([request("one"), request("two")]).then(() => {
				recorded = true;
			});
			await setImmediate();
			expect(recorded).toBe(false);
			expect(probesIn(file)).toEqual(["saved"]);
			held.release();
			await requests;
			const approvals = () =>
				linesIn(file)
					.filter(entry => entry.customType?.startsWith("tool_approval_"))
					.map(entry => `${entry.customType} ${entry.data.toolCallId}`);
			expect(probesIn(file)).toEqual(["saved", "history"]);
			expect(approvals()).toEqual(["tool_approval_requested one", "tool_approval_requested two"]);
			await recordToolApprovalResolved(manager, {
				toolCallId: "one",
				toolName: "bash",
				approved: true,
				by: "local",
			});
			expect(approvals().at(-1)).toBe("tool_approval_resolved one");
			expect(writtenHere.filter(text => text.includes('"type":"custom"'))).toEqual([]);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("saves context notes without writing on the thread that reads keys", async () => {
		const tool = new ContextNotesTool({
			cwd: temp.path(),
			hasUI: false,
			settings: Settings.isolated({ "compaction.experimentalContextManagement": true }),
			getSessionFile: () => manager.getSessionFile() ?? null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => null,
			sessionManager: manager,
		});
		held = holdSessionWrites(temp.path());
		probe("history");
		const saved = tool.execute("save", { text: "note" });
		await setImmediate();
		expect(probesIn(manager.getSessionFile()!)).toEqual(["saved"]);
		held.release();
		await saved;
		expect(linesIn(manager.getSessionFile()!).at(-1).data).toEqual({ version: 1, text: "note" });
	});

	it("saves an approval record made while an atomic batch is published before the prompt opens", async () => {
		const batch = manager.appendEntriesAtomically(() => probe("batch"));
		const { promise: publishing, resolve } = Promise.withResolvers<void>();
		const { writeLinesAtomic } = FileSessionStorage.prototype;
		vi.spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockImplementation(async function (
			this: FileSessionStorage,
			...args
		) {
			resolve();
			await setImmediate();
			return writeLinesAtomic.apply(this, args);
		});
		try {
			await publishing;
			await recordToolApprovalRequested(manager, {
				toolCallId: "one",
				toolName: "bash",
				approvalMode: "always-ask",
			});
			expect(linesIn(manager.getSessionFile()!).at(-1).customType).toBe("tool_approval_requested");
			await batch;
		} finally {
			vi.restoreAllMocks();
		}
	});

	describe("through a symlink to the session directory", () => {
		let linked: string;
		beforeEach(() => {
			const alias = path.join(temp.path(), "alias");
			fs.symlinkSync(temp.path(), alias);
			linked = path.join(alias, path.basename(manager.getSessionFile()!));
		});

		it("reads the queued entries", async () => {
			held = holdSessionWrites(temp.path());
			probe("first");
			expect(await new FileSessionStorage().readText(linked)).toContain('"first"');
		});

		it("does not bring a deleted session back for a line that was still queued", async () => {
			const file = manager.getSessionFile()!;
			held = holdSessionWrites(temp.path());
			probe("first");
			await new FileSessionStorage().deleteSessionWithArtifacts(linked);
			held.release();
			await held.finished;
			await manager.pendingSaves();
			expect(fs.existsSync(file)).toBe(false);
		});

		it("writes an entry of a writer opened there behind the queued ones", async () => {
			const file = manager.getSessionFile()!;
			held = holdSessionWrites(temp.path());
			probe("first");
			const writer = new FileSessionStorage().openWriter(linked);
			writer.appendSync!(`${JSON.stringify({ type: "custom", customType: "probe", data: "linked" })}\n`);
			await writer.close();
			expect(probesIn(file)).toEqual(["saved", "first", "linked"]);
		});

		it("waits for a queued reply in the activity list without blocking", async () => {
			manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
			held = holdSessionWrites(temp.path());
			manager.appendMessage(createAssistantMessage("newest"));
			const activity = new AgentActivityIndex();
			const synced = activity.sync("Main", linked);
			await setImmediate();
			expect(manager.pendingSaves()).toBeDefined();
			held.release();
			await synced;
			expect(activity.query({ search: "newest" })[0]?.summary).toBe("newest");
		});
	});

	/** The transcript of an advisor of `manager`'s session, and a way to add replies to it. */
	const openAdvisor = async () => {
		const artifacts = manager.getSessionFile()!.slice(0, -".jsonl".length);
		const advisor = await SessionManager.open(
			path.join(artifacts, ADVISOR_TRANSCRIPT_FILENAME),
			undefined,
			undefined,
			{
				initialCwd: temp.path(),
				suppressBreadcrumb: true,
			},
		);
		const bill = (total: number) => {
			const reply = createAssistantMessage("advice");
			reply.usage.cost.total = total;
			advisor.appendMessage(reply);
		};
		return { advisor, artifacts, bill };
	};

	const archiveViews: Record<string, (file: string) => Promise<(string | null)[]>> = {
		"one transcript": async file =>
			(await readTranscript(file, { limit: 10 })).records.map(({ text }) => text ?? null),
		"the subagents of a project": async () => {
			const scope = { cwd: temp.path(), window: undefined, limit: 10, subagents: true };
			return (await archiveGrep("newest", {}, { sources: ["assistant"] }, scope)).records.map(({ text }) => text);
		},
	};
	for (const [name, read] of Object.entries(archiveViews)) {
		it(`waits for a queued reply when the archive reads ${name}, without blocking`, async () => {
			const agentDir = getAgentDir();
			setAgentDir(path.join(temp.path(), "agent"));
			const parent = SessionManager.create(temp.path());
			let subagent: SessionManager | undefined;
			try {
				await parent.ensureOnDisk();
				const file = path.join(parent.getSessionFile()!.slice(0, -".jsonl".length), "Sub.jsonl");
				subagent = await SessionManager.open(file, undefined, undefined, {
					initialCwd: temp.path(),
					suppressBreadcrumb: true,
				});
				subagent.appendMessage({ role: "user", content: "question", timestamp: 1 });
				subagent.appendMessage(createAssistantMessage("older"));
				await subagent.flush();
				held = holdSessionWrites(temp.path());
				subagent.appendMessage(createAssistantMessage("newest"));
				const reading = read(file);
				// Real time, as the scanner runs on a native thread: a read that does not wait answers within it.
				await Promise.race([reading, Bun.sleep(250)]);
				expect(subagent.pendingSaves()).toBeDefined();
				held.release();
				expect(await reading).toContain("newest");
			} finally {
				held?.release();
				await subagent?.close();
				await parent.close();
				setAgentDir(agentDir);
			}
		});
	}

	it("counts and copies the queued lines of an advisor's transcript", async () => {
		const file = manager.getSessionFile()!;
		const { advisor, bill } = await openAdvisor();
		try {
			bill(0.25);
			held = holdSessionWrites(temp.path());
			bill(0.5);
			const copy = path.join(temp.path(), "copy.jsonl");
			await copySessionArtifacts(file, copy);
			expect((await loadAdvisorTranscriptCosts(copy)).get("")).toBe(0.75);
			bill(1);
			expect((await loadAdvisorTranscriptCosts(file)).get("")).toBe(1.75);
		} finally {
			await advisor.close();
		}
	});

	describe("of an advisor whose transcript was moved while it stayed open", () => {
		let advisor: SessionManager;
		let moved: string;
		beforeEach(async () => {
			const opened = await openAdvisor();
			advisor = opened.advisor;
			opened.bill(0.25);
			await manager.moveTo(temp.path(), path.join(temp.path(), "elsewhere"));
			moved = path.join(manager.getSessionFile()!.slice(0, -".jsonl".length), ADVISOR_TRANSCRIPT_FILENAME);
			held = holdSessionWrites(temp.path());
		});
		afterEach(() => advisor.close());

		it("copies the queued lines", async () => {
			advisor.appendCustomEntry("probe", "queued");
			const copy = path.join(temp.path(), "copy.jsonl");
			await copySessionArtifacts(manager.getSessionFile()!, copy);
			expect(probesIn(path.join(temp.path(), "copy", ADVISOR_TRANSCRIPT_FILENAME))).toEqual(["queued"]);
		});

		it("reads the queued lines", async () => {
			advisor.appendCustomEntry("probe", "queued");
			expect(await new FileSessionStorage().readText(moved)).toContain('"queued"');
		});

		it("writes a line behind the queued ones of a writer opened after the move", async () => {
			const later = new FileSessionStorage().openWriter(moved, { managed: true });
			try {
				const line = `${JSON.stringify({ type: "custom", customType: "probe", data: "first" })}\n`;
				expect(later.appendQueued!(line, () => {})).toBe(true);
				advisor.appendCustomEntry("probe", "second");
				// The advisor's own path names nothing any more, so its line is finished for any directory.
				settleBackgroundSessionWritesIn(path.join(temp.path(), "unrelated"));
				expect(probesIn(moved)).toEqual(["first", "second"]);
				expect(later.appendQueued!(line.replace("first", "third"), () => {})).toBe(true);
				advisor.flushSync();
				expect(probesIn(moved)).toEqual(["first", "second", "third"]);
			} finally {
				held?.release();
				await later.close();
			}
		});
	});

	/** Move the session to `sessionDir` while a line of its advisor is queued; the advisor's cost there afterwards. */
	const advisorCostAfterMove = async (sessionDir: string) => {
		const { advisor, bill } = await openAdvisor();
		try {
			bill(0.25);
			held = holdSessionWrites(temp.path());
			bill(0.5);
			await manager.moveTo(temp.path(), sessionDir);
			held.release();
			await advisor.pendingSaves();
			return (await loadAdvisorTranscriptCosts(manager.getSessionFile()!)).get("");
		} finally {
			await advisor.close();
		}
	};

	it("moves a queued advisor line into an artifacts directory that already exists", async () => {
		const sessionDir = path.join(temp.path(), "existing");
		const artifacts = manager.getSessionFile()!.slice(0, -".jsonl".length);
		// Taken on both sides, so the old directory stays and the advisor's writer still finds it.
		for (const dir of [artifacts, path.join(sessionDir, path.basename(artifacts))]) {
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "notes.md"), dir);
		}
		expect(await advisorCostAfterMove(sessionDir)).toBe(0.75);
	});

	const otherDevice = "/dev/shm";
	const hasOtherDevice = fs.existsSync(otherDevice) && fs.statSync(otherDevice).dev !== fs.statSync(os.tmpdir()).dev;
	it.skipIf(!hasOtherDevice)("moves a queued advisor line to another device", async () => {
		const sessionDir = fs.mkdtempSync(path.join(otherDevice, "omp-queued-writes-"));
		try {
			expect(await advisorCostAfterMove(sessionDir)).toBe(0.75);
		} finally {
			await manager.close();
			fs.rmSync(sessionDir, { recursive: true, force: true });
		}
	});

	it("renames a session file with the lines still queued", async () => {
		const file = manager.getSessionFile()!;
		const renamed = path.join(temp.path(), "renamed.jsonl");
		held = holdSessionWrites(temp.path());
		probe("first");
		await new FileSessionStorage().rename(file, renamed);
		held.release();
		await manager.pendingSaves();
		expect(probesIn(renamed)).toEqual(["saved", "first"]);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("does not bring an unlinked session file back for a line that was still queued", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		probe("first");
		await new FileSessionStorage().unlink(file);
		held.release();
		await manager.pendingSaves();
		expect(fs.existsSync(file)).toBe(false);
	});

	it("does not bring a deleted session back for a line that was still queued", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		probe("first");
		await new FileSessionStorage().deleteSessionWithArtifacts(file);
		held.release();
		await manager.pendingSaves();
		expect(fs.existsSync(file)).toBe(false);
	});

	it("writes the next entry of a branch behind the queued ones", async () => {
		const root = probe("root");
		held = holdSessionWrites(temp.path());
		probe("abandoned");
		manager.branch(root);
		probe("kept");
		held.release();
		await manager.flush();
		expect(probesIn(manager.getSessionFile()!)).toEqual(["saved", "root", "abandoned", "kept"]);
	});

	it("saves the whole history again when the file was deleted before the write", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		probe("first");
		probe("second");
		fs.rmSync(file);
		held.release();
		await manager.pendingSaves();
		expect(probesIn(file)).toEqual(["saved", "first", "second"]);
	});

	const failures: Record<string, (file: string) => void> = {
		"the file was deleted": file => fs.rmSync(file),
		"the first write failed": () => {
			vi.spyOn(fs, "writeSync").mockImplementationOnce(() => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			});
		},
	};
	for (const [name, fail] of Object.entries(failures)) {
		it(`writes a rename once when ${name} before the queued entries were saved`, async () => {
			const file = manager.getSessionFile()!;
			held = holdSessionWrites(temp.path());
			probe("first");
			probe("second");
			fail(file);
			try {
				await manager.setSessionName("Renamed", "user");
			} finally {
				vi.restoreAllMocks();
			}
			expect(probesIn(file)).toEqual(["saved", "first", "second"]);
			expect(linesIn(file).filter(entry => entry.type === "title_change")).toHaveLength(1);
		});
	}

	it("writes the first message of a draft session once when its file was deleted before the write", async () => {
		await manager.close();
		manager = SessionManager.create(temp.path(), temp.path(), new FileSessionStorage());
		manager.appendModelChange("anthropic/first");
		await manager.saveDraft("unsent");
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		manager.appendModelChange("anthropic/second");
		fs.rmSync(file);
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		await manager.flush();
		expect(
			linesIn(file)
				.map(entry => entry.type)
				.filter(type => type === "model_change" || type === "message"),
		).toEqual(["model_change", "model_change", "message"]);
	});

	it("rejects a full rewrite when the queued entries and the rewrite itself cannot be saved", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		probe("first");
		probe("second");
		const full = () => {
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		};
		vi.spyOn(fs, "writeSync").mockImplementation(full);
		vi.spyOn(fs, "writeFileSync").mockImplementation(full);
		vi.spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockImplementation(async () => full());
		try {
			await expect(manager.rewriteEntries()).rejects.toThrow("ENOSPC");
		} finally {
			vi.restoreAllMocks();
		}
		expect(probesIn(file)).toEqual(["saved"]);
		// The next entry tries again and saves them all.
		probe("third");
		await manager.flush();
		expect(probesIn(file)).toEqual(["saved", "first", "second", "third"]);
	});

	it("appends to the file that replaced the open one", async () => {
		const file = manager.getSessionFile()!;
		held = holdSessionWrites(temp.path());
		probe("first");
		fs.copyFileSync(file, `${file}.new`);
		fs.renameSync(`${file}.new`, file);
		held.release();
		await manager.pendingSaves();
		expect(probesIn(file)).toEqual(["saved", "first"]);
	});

	it("reports a failed write once and saves every entry when the disk is back", async () => {
		const file = manager.getSessionFile()!;
		const errors: string[] = [];
		manager.onPersistenceError(error => errors.push(error.message));
		setBackgroundSessionWrites(true);
		fs.renameSync(file, `${file}.aside`);
		fs.mkdirSync(file);
		probe("first");
		probe("second");
		await manager.pendingSaves();
		expect(errors).toHaveLength(1);
		expect(errors[0]).toContain("EISDIR");
		fs.rmdirSync(file);
		fs.renameSync(`${file}.aside`, file);
		probe("third");
		await manager.flush();
		// The file was replaced from outside meanwhile, so the history moved to one of its own.
		expect(probesIn(manager.getSessionFile()!)).toEqual(["saved", "first", "second", "third"]);
	});

	it("cuts a partial write back, so the file stays readable", async () => {
		const file = manager.getSessionFile()!;
		await manager.close();
		// A file size limit lets the kernel take the start of the line and refuse the rest.
		const child = Bun.spawnSync(
			[
				"bash",
				"-c",
				'trap "" XFSZ; ulimit -f 64; exec "$@"',
				"bash",
				process.execPath,
				path.join(import.meta.dir, "../fixtures/session-partial-write-child.ts"),
				file,
			],
			{ env: process.env },
		);
		expect(child.stdout.toString()).toContain("EFBIG");
		expect(probesIn(file)).toEqual(["saved"]);
	});

	it("stay in the background until the last of two shells stops", async () => {
		const start = async () => {
			const shell = new Shell();
			const driver = memoryTerminal({ columns: 80, rows: 24 }).options;
			await shell.start({ theme: currentTheme, native: false, driver });
			return shell;
		};
		const [first, second] = [await start(), await start()];
		try {
			await first.stop();
			probe("one shell left");
			expect(manager.pendingSaves()).toBeDefined();
		} finally {
			await second.stop();
		}
		probe("no shell left");
		expect(manager.pendingSaves()).toBeUndefined();
		expect(probesIn(manager.getSessionFile()!)).toEqual(["saved", "one shell left", "no shell left"]);
	});

	describe("in a process that ends during a slow write", () => {
		let child: Bun.Subprocess;
		// One that outlived its test would run on, the hanging one at full speed.
		afterEach(() => child.kill("SIGKILL"));
		async function endWith(
			end: (child: Bun.Subprocess, release: () => void) => void,
			reported: () => void = () => {},
		): Promise<unknown[]> {
			const file = manager.getSessionFile()!;
			await manager.close();
			const queued = Promise.withResolvers<void>();
			child = Bun.spawn(
				[
					process.execPath,
					path.join(import.meta.dir, "../fixtures/session-background-writes-child.ts"),
					temp.path(),
					file,
				],
				{
					env: process.env,
					stdout: "ignore",
					stderr: "ignore",
					ipc: message => (message === "queued" ? queued.resolve() : reported()),
				},
			);
			void child.exited.then(code => queued.reject(new Error(`The child ended early: ${code}`)));
			await queued.promise;
			const pipe = fs.openSync(path.join(temp.path(), "held.jsonl"), fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
			let ended = false;
			try {
				end(child, () => {
					// A child that did not wait for the write is gone by now, and so is the pipe.
					if (!ended) fs.readSync(pipe, Buffer.alloc(1 << 20));
				});
				await child.exited;
			} finally {
				ended = true;
				fs.closeSync(pipe);
			}
			return probesIn(file);
		}
		const all = ["saved", "first", "second", "third"];

		it("loses the queued entries, and only those, to SIGKILL", async () => {
			expect(await endWith(child => child.kill("SIGKILL"))).toEqual(["saved"]);
		});

		it("writes an entry added by a later exit listener before its append returns", async () => {
			await endWith((child, release) => {
				child.send("append-on-exit");
				setTimeout(release, 300);
			});
			const atExit = path.join(temp.path(), "at-exit.jsonl");
			expect(fs.existsSync(atExit)).toBe(true);
			expect(probesIn(atExit)).toEqual([...all, "on exit"]);
		});

		it("is ended at once by SIGQUIT while its main thread hangs, and loses only the queued entries", async () => {
			const probes = await endWith(
				child => child.send("hang"),
				() => child.kill("SIGQUIT"),
			);
			expect(child.signalCode).toBe("SIGQUIT");
			expect(probes).toEqual(["saved"]);
		});

		const ends: Record<string, (child: Bun.Subprocess) => void> = {
			SIGTERM: child => child.kill("SIGTERM"),
			SIGINT: child => child.kill("SIGINT"),
			SIGHUP: child => child.kill("SIGHUP"),
			"an uncaught error": child => child.send("throw"),
			"a normal quit": child => child.send("quit"),
			"a hard exit": child => child.send("hard-exit"),
		};
		for (const [name, end] of Object.entries(ends)) {
			it(`saves everything on ${name}`, async () => {
				expect(
					await endWith((child, release) => {
						end(child);
						// Real time: the child must meet its end while the write is still held, and reports nothing then.
						setTimeout(release, 300);
					}),
				).toEqual(all);
				expect(child.signalCode).toBeNull();
			});
		}
	});
});
