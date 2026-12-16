import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { FileEntry, SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { resolveResumableSession } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { applyMoveControl } from "@oh-my-pi/pi-coding-agent/session/live-project-move";
import { Agent, agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stripOuterDoubleQuotes } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { getConfigRootDir, setAgentDir, spillFileName } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "./helpers";

async function headerOf(file: string): Promise<SessionHeader | undefined> {
	return (await loadEntriesFromFile(file)).find((e): e is SessionHeader => e.type === "session");
}

/** Where spill `id` lives under a session's artifacts dir: its `local://` root. */
function spillPath(artifactsDir: string, id: string): string {
	return path.join(artifactsDir, "local", spillFileName(id));
}

const artifactsOf = (session: SessionManager) => session.getSessionFile()!.slice(0, -".jsonl".length);
const fsError = (code: string, message: string) => Object.assign(new Error(message), { code });
const hasAssistant = (entries: FileEntry[]) =>
	entries.some(e => e.type === "message" && e.message.role === "assistant");
const hasUserMessage = (entries: FileEntry[], content: string) =>
	entries.some(e => e.type === "message" && e.message.role === "user" && e.message.content === content);

/** Run `body` with spies installed, restoring them even when it throws. */
async function withSpies(spies: { mockRestore(): void }[], body: () => unknown): Promise<void> {
	try {
		await body();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

/** Make `rename(from)` throw whatever `errorFor` returns for that source path. */
function failRename(errorFor: (from: string) => Error | undefined) {
	const rename = fs.promises.rename.bind(fs.promises);
	return spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
		const error = errorFor(path.resolve(from.toString()));
		if (error) throw error;
		return rename(from, to);
	});
}

/** Run `hook` with each listed directory right after it is listed. The relocation lists with `withFileTypes: true`. */
function onListing(hook: (target: string) => Promise<void>) {
	const readdir = fs.promises.readdir.bind(fs.promises);
	const listing = async (target: fs.PathLike, options: { withFileTypes: true }) => {
		const entries = await readdir(target, options);
		await hook(path.resolve(target.toString()));
		return entries;
	};
	return spyOn(fs.promises, "readdir").mockImplementation(listing as typeof fs.promises.readdir);
}

describe("stripOuterDoubleQuotes", () => {
	it.each([
		['"C:\\Users\\test"', "C:\\Users\\test"],
		['"mismatched', '"mismatched'],
		["'foo'", "'foo'"],
		['"', '"'],
		['""', ""],
	])("%s → %s", (input, expected) => {
		expect(stripOuterDoubleQuotes(input)).toBe(expected);
	});
});

describe("SessionManager.moveTo", () => {
	let testAgentDir: string;
	let cwdA: string;
	let cwdB: string;
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(async () => {
		testAgentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-move-test-"));
		setAgentDir(testAgentDir);
		cwdA = path.join(testAgentDir, "cwd-a");
		cwdB = path.join(testAgentDir, "cwd-b");
		fs.mkdirSync(cwdA, { recursive: true });
		fs.mkdirSync(cwdB, { recursive: true });
	});

	afterEach(async () => {
		// Title changes open history.db under testAgentDir; Windows cannot delete an open file.
		closeSessionIndex();
		setAgentDir(originalAgentDir || path.join(getConfigRootDir(), "agent"));
		if (!originalAgentDir) delete process.env.PI_CODING_AGENT_DIR;
		await fsp.rm(testAgentDir, { recursive: true, force: true });
	});

	/** A cwdA session holding a flushed user + assistant turn. */
	async function persistedSession(): Promise<SessionManager> {
		const session = SessionManager.create(cwdA);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		return session;
	}

	/** A materialized session under a custom dir, plus its file. */
	async function customSession() {
		const session = SessionManager.create(cwdA, path.join(testAgentDir, "custom"));
		await session.ensureOnDisk();
		const oldFile = session.getSessionFile()!;
		return { session, oldFile, oldArtifacts: oldFile.slice(0, -".jsonl".length) };
	}

	it("refuses a partly cooperative batch without treating the missing raw writer as paused", async () => {
		const journal = await persistedSession();
		const token = crypto.randomUUID();
		try {
			await expect(
				applyMoveControl({ phase: "freeze", token, ids: [journal.getSessionId(), "raw-writer"] }),
			).rejects.toThrow("raw-writer");
			await applyMoveControl({ phase: "thaw", token });
			journal.appendMessage({ role: "user", content: "still at source", timestamp: 3 });
			await journal.flush();
			expect(await fsp.readFile(journal.getSessionFile()!, "utf8")).toContain("still at source");
		} finally {
			await journal.close();
		}
	});

	it("keeps a user's pause on rollback and reopens the original journal without losing a turn", async () => {
		const session = await persistedSession();
		const file = session.getSessionFile()!;
		const token = crypto.randomUUID();
		agentPauseGate.pause();
		try {
			await applyMoveControl({ phase: "freeze", token, ids: [session.getSessionId()] });
			expect(() => session.appendMessage({ role: "user", content: "blocked", timestamp: 2 })).toThrow("frozen");
			await applyMoveControl({ phase: "thaw", token });
			expect(agentPauseGate.paused).toBe(true);
			session.appendMessage({ role: "user", content: "after rollback", timestamp: 3 });
			await session.flush();
			const text = await fsp.readFile(file, "utf8");
			expect(text).toContain("after rollback");
			expect(text).not.toContain("blocked");
		} finally {
			await applyMoveControl({ phase: "thaw", token });
			agentPauseGate.resume();
			await session.close();
		}
	});

	it("parks non-loop input and delivers it to the same turn after the moved runtime thaws", async () => {
		const journal = SessionManager.create(cwdA);
		const id = journal.getSessionId();
		const bucket = journal.getSessionDir();
		const newBucket = path.join(testAgentDir, "parked-bucket");
		const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const auth = await AuthStorage.create(":memory:");
		auth.keys.setRuntime("anthropic", "test-key");
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			getApiKey: () => "test-key",
			streamFn: createMockModel({ responses: [{ content: ["first reply"] }, { content: ["second reply"] }] }).stream,
			convertToLlm,
		});
		const jobs = new AsyncJobManager({});
		const session = new AgentSession({
			agent,
			sessionManager: journal,
			ownedAsyncJobManager: jobs,
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
			modelRegistry: new ModelRegistry(auth),
		});
		const parked = Promise.withResolvers<void>();
		const stop = agent.onPauseChange(value => {
			if (value) parked.resolve();
		});
		const token = crypto.randomUUID();
		agentPauseGate.pause();
		try {
			const turn = session.prompt("first turn");
			await parked.promise;
			const complete = Promise.withResolvers<string>();
			const job = jobs.register("bash", "filesystem work", () => complete.promise);
			try {
				await expect(applyMoveControl({ phase: "freeze", token, ids: [id] })).rejects.toThrow("active");
			} finally {
				await applyMoveControl({ phase: "thaw", token });
				complete.resolve("finished");
				await jobs.getJob(job)?.promise;
			}
			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			expect(() => jobs.register("bash", "too late", async () => "wrote")).toThrow("frozen");
			const queued = session.followUp("follow-up while frozen");
			expect(agent.peekFollowUpQueue()).toHaveLength(0);
			await fsp.rename(bucket, newBucket);
			await applyMoveControl({
				phase: "moved",
				token,
				paths: [
					{ from: bucket, to: newBucket },
					{ from: cwdA, to: cwdB },
				],
			});
			await applyMoveControl({ phase: "thaw", token });
			await queued;
			expect(agent.isPaused).toBe(true);
			agentPauseGate.resume();
			await turn;
			await session.waitForIdle();
			await journal.flush();
			const file = journal.getSessionFile()!;
			expect(path.dirname(file)).toBe(newBucket);
			expect((await headerOf(file))?.id).toBe(id);
			const transcript = await fsp.readFile(file, "utf8");
			expect(transcript).toContain("first turn");
			expect(transcript).toContain("follow-up while frozen");
			expect(fs.existsSync(bucket)).toBe(false);
		} finally {
			stop();
			await applyMoveControl({ phase: "thaw", token });
			agentPauseGate.resume();
			await session.dispose();
			auth.close();
		}
	});

	for (const draft of [false, true]) {
		it(`adopts a moved ${draft ? "lazy draft" : "persisted journal"} without recreating the old bucket`, async () => {
			const session = draft ? SessionManager.create(cwdA) : await persistedSession();
			const id = session.getSessionId();
			const file = session.getSessionFile()!;
			const bucket = session.getSessionDir();
			const newBucket = path.join(testAgentDir, "new-bucket");
			const newFile = path.join(newBucket, path.basename(file));
			const artifacts = session.getArtifactManager();
			const token = crypto.randomUUID();
			const paths = [
				{ from: bucket, to: newBucket },
				{ from: cwdA, to: cwdB },
			];
			try {
				await applyMoveControl({ phase: "freeze", token, ids: [id] });
				await expect(session.saveDraft("blocked")).rejects.toThrow("frozen");
				await expect(artifacts.save("blocked")).rejects.toThrow("frozen");
				await fsp.rename(bucket, newBucket);
				if (!draft) {
					const bytes = await fsp.readFile(newFile, "utf8");
					// The coordinator already published the new header. A wrong destination must
					// never be accepted, even when the path (and all original bytes) match in size.
					await fsp.writeFile(newFile, bytes.replace(id, "x".repeat(id.length)));
					await expect(applyMoveControl({ phase: "moved", token, paths })).rejects.toThrow("identify");
					await expect(applyMoveControl({ phase: "thaw", token })).rejects.toThrow("not adopted");
					await fsp.writeFile(newFile, bytes.replace(JSON.stringify(cwdA), JSON.stringify(cwdB)));
				}
				await applyMoveControl({ phase: "moved", token, paths });
				expect(session.isSessionOnDisk()).toBe(!draft);
				expect(session.getRecordedCwd()).toBe(cwdB);
				expect(session.getSessionFile()).toBe(newFile);
				await applyMoveControl({ phase: "thaw", token });
				session.appendMessage({ role: "user", content: "post-move turn", timestamp: 4 });
				session.appendMessage(makeAssistantMessage());
				await session.flush();
				const contents = await fsp.readFile(newFile, "utf8");
				expect(contents).toContain("post-move turn");
				expect((await headerOf(newFile))?.id).toBe(id);
				const spill = await artifacts.save("moved artifact");
				expect(await fsp.readFile((await artifacts.getPath(spill))!, "utf8")).toBe("moved artifact");
				expect(fs.existsSync(bucket)).toBe(false);
			} finally {
				await applyMoveControl({ phase: "thaw", token });
				await session.close();
			}
		});
	}

	/** Move to cwdB, pausing right after the session file rename to run `duringRename(dest)`. */
	async function moveRacingRename(session: SessionManager, duringRename: (dest: string) => unknown) {
		const oldFile = path.resolve(session.getSessionFile()!);
		const renamed = Promise.withResolvers<string>();
		const resume = Promise.withResolvers<void>();
		const rename = fs.promises.rename.bind(fs.promises);
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (source, target) => {
			await rename(source, target);
			if (path.resolve(source.toString()) !== oldFile) return;
			renamed.resolve(path.resolve(target.toString()));
			await resume.promise;
		});
		try {
			const move = session.moveTo(cwdB);
			await duringRename(await renamed.promise);
			resume.resolve();
			await move;
			await session.flush();
		} finally {
			resume.resolve();
			renameSpy.mockRestore();
		}
		expect(fs.existsSync(oldFile)).toBe(false);
		return loadEntriesFromFile(session.getSessionFile()!);
	}

	it("moves session file and updates header cwd (baseline)", async () => {
		const session = await persistedSession();
		const oldFile = session.getSessionFile()!;

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		expect(fs.existsSync(oldFile)).toBe(false);
		const entries = await loadEntriesFromFile(session.getSessionFile()!);
		expect(entries[0]).toMatchObject({ cwd: path.resolve(cwdB), previousSessionFiles: [path.resolve(oldFile)] });
		expect(hasAssistant(entries)).toBe(true);
	});

	it("moves a custom session and artifacts when rename crosses devices", async () => {
		const { session, oldFile, oldArtifacts } = await customSession();
		await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
		await Bun.write(path.join(oldArtifacts, "child", "2.md"), "nested output");
		const link = fs.promises.link.bind(fs.promises);
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (from, to) => {
			if (from.toString().startsWith(oldArtifacts)) throw fsError("EXDEV", "cross-device link");
			return link(from, to);
		});
		const renameSpy = failRename(from =>
			from === oldFile || from.startsWith(oldArtifacts) ? fsError("EXDEV", "cross-device move") : undefined,
		);

		await withSpies([renameSpy, linkSpy], () => session.moveTo(cwdB));

		const newArtifacts = artifactsOf(session);
		expect(fs.existsSync(oldFile)).toBe(false);
		expect(fs.existsSync(oldArtifacts)).toBe(false);
		expect((await headerOf(session.getSessionFile()!))?.cwd).toBe(cwdB);
		expect(await Bun.file(spillPath(newArtifacts, "1")).text()).toBe("saved output");
		expect(await Bun.file(path.join(newArtifacts, "child", "2.md")).text()).toBe("nested output");
		await session.close();
	});

	it.each(["replacement", "in-place edit"])("preserves a peer %s during a cross-device copy", async change => {
		const { session, oldFile, oldArtifacts } = await customSession();
		session.appendMessage({ role: "user", content: "retained history", timestamp: 2 });
		await session.flush();
		const original = await Bun.file(oldFile).text();
		const peer =
			change === "replacement"
				? original.replace(session.getSessionId(), crypto.randomUUID())
				: original.replace("retained history", "modified history");
		expect(peer).not.toBe(original);
		const destinationDir = path.join(testAgentDir, "destination");
		await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		let edited = false;
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, flags) => {
			await copyFile(from, to, flags);
			if (edited || from.toString() !== oldFile) return;
			edited = true;
			if (change === "replacement") {
				await fsp.writeFile(`${oldFile}.peer`, peer);
				await fsp.rename(`${oldFile}.peer`, oldFile);
			} else await fsp.writeFile(oldFile, peer);
		});
		const renameSpy = failRename(from => (from === oldFile ? fsError("EXDEV", "cross-device move") : undefined));
		try {
			await withSpies([copySpy, renameSpy], () =>
				expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("journal changed"),
			);
			expect(await fsp.readdir(destinationDir)).toEqual([]);
			expect(await Bun.file(spillPath(oldArtifacts, "1")).text()).toBe("saved output");
		} finally {
			await session.close();
		}
		expect(await Bun.file(oldFile).text()).toBe(peer);
	});

	it.each(["occupied source", "changed destination", "cleanup failure"])(
		"keeps the current journal discoverable on refused move rollback: %s",
		async failure => {
			const { session, oldFile, oldArtifacts } = await customSession();
			session.appendMessage(makeAssistantMessage());
			await session.flush();
			const original = await Bun.file(oldFile).text();
			const peer = original.replace(session.getSessionId(), crypto.randomUUID());
			expect(peer).not.toBe(original);
			const destinationDir = path.join(testAgentDir, "destination");
			const destination = path.join(destinationDir, path.basename(oldFile));
			await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
			const renameSpy = failRename(from => {
				if (from !== oldArtifacts) return;
				if (failure === "occupied source") fs.writeFileSync(oldFile, peer);
				if (failure === "changed destination") fs.writeFileSync(destination, peer);
				return fsError("EACCES", "artifact move denied");
			});
			const unlink = fs.unlinkSync.bind(fs);
			const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation(file => {
				if (failure === "cleanup failure" && file.toString() === destination) throw fsError("EBUSY", "file busy");
				unlink(file);
			});
			try {
				await withSpies([renameSpy, unlinkSpy], () =>
					expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow("the session file remains at"),
				);
				expect(await Bun.file(spillPath(oldArtifacts, "1")).text()).toBe("saved output");
				if (failure === "changed destination") {
					expect(session.getSessionFile()).not.toBe(destination);
					expect(hasAssistant(await loadEntriesFromFile(session.getSessionFile()!))).toBe(true);
				} else {
					expect(session.getSessionFile()).toBe(destination);
					expect(await Bun.file(destination).text()).toBe(original);
				}
				session.appendMessage({ role: "user", content: "still live", timestamp: 2 });
				await session.flush();
			} finally {
				await session.close();
			}
			expect(hasUserMessage(await loadEntriesFromFile(session.getSessionFile()!), "still live")).toBe(true);
			if (failure === "occupied source") expect(await Bun.file(oldFile).text()).toBe(peer);
			if (failure === "changed destination") expect(await Bun.file(destination).text()).toBe(peer);
			if (failure === "cleanup failure") expect(fs.existsSync(oldFile)).toBe(false);
		},
	);

	it("includes completed appends made while a cross-device copy is staged", async () => {
		const { session, oldFile } = await customSession();
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		let appended = false;
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, flags) => {
			await copyFile(from, to, flags);
			if (from.toString() === oldFile && !appended) {
				appended = true;
				session.appendMessage({ role: "user", content: "during staged copy", timestamp: 2 });
			}
		});
		const renameSpy = failRename(from => (from === oldFile ? fsError("EXDEV", "cross-device move") : undefined));

		await withSpies([renameSpy, copySpy], () => session.moveTo(cwdB));

		expect(hasUserMessage(await loadEntriesFromFile(session.getSessionFile()!), "during staged copy")).toBe(true);
		expect(fs.existsSync(oldFile)).toBe(false);
		await session.close();
	});

	it("does not write to a recreated source during cross-device staging cleanup", async () => {
		const { session, oldFile } = await customSession();
		const originalSize = fs.statSync(oldFile).size;
		const foreign = "foreign".padEnd(originalSize, "x");
		const unlink = fs.promises.unlink.bind(fs.promises);
		const cleanupStarted = Promise.withResolvers<void>();
		const resumeCleanup = Promise.withResolvers<void>();
		let paused = false;
		const unlinkSpy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
			if (!paused && file.toString().endsWith(".move")) {
				paused = true;
				cleanupStarted.resolve();
				await resumeCleanup.promise;
			}
			return unlink(file);
		});
		const renameSpy = failRename(from => (from === oldFile ? fsError("EXDEV", "cross-device move") : undefined));

		const moving = session.moveTo(cwdB);
		moving.catch(() => undefined);
		try {
			await cleanupStarted.promise;
			await Bun.write(oldFile, foreign);
			session.appendMessage({ role: "user", content: "during cleanup", timestamp: 2 });
			resumeCleanup.resolve();
			await moving;
		} finally {
			resumeCleanup.resolve();
			unlinkSpy.mockRestore();
			renameSpy.mockRestore();
		}

		expect(await Bun.file(oldFile).text()).toBe(foreign);
		expect(hasUserMessage(await loadEntriesFromFile(session.getSessionFile()!), "during cleanup")).toBe(true);
		await session.close();
	});

	it.each([false, true])(
		"saves appends made during journal rollback to the restored source (reused destination: %s)",
		async reused => {
			const { session, oldFile, oldArtifacts } = await customSession();
			await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
			const destinationDir = path.join(testAgentDir, "destination");
			const destination = path.join(destinationDir, path.basename(oldFile));
			const unlink = fs.promises.unlink.bind(fs.promises);
			const foreign = "other journal".padEnd(fs.statSync(oldFile).size, "x");
			const rollbackStarted = Promise.withResolvers<void>();
			const resumeRollback = Promise.withResolvers<void>();
			let paused = false;
			const renameSpy = failRename(from =>
				from === oldArtifacts ? fsError("EACCES", "artifact move denied") : undefined,
			);
			const unlinkSpy = spyOn(fs.promises, "unlink").mockImplementation(async file => {
				const result = await unlink(file);
				if (!paused && file.toString().endsWith(".move")) {
					paused = true;
					rollbackStarted.resolve();
					await resumeRollback.promise;
				}
				return result;
			});

			const moving = session.moveTo(cwdB, destinationDir);
			moving.catch(() => undefined);
			try {
				await rollbackStarted.promise;
				if (reused) await Bun.write(destination, foreign);
				session.appendMessage({ role: "user", content: "during rollback", timestamp: 2 });
				resumeRollback.resolve();
				await expect(moving).rejects.toThrow("artifact move denied");
			} finally {
				resumeRollback.resolve();
				renameSpy.mockRestore();
				unlinkSpy.mockRestore();
			}

			if (reused) expect(await Bun.file(destination).text()).toBe(foreign);
			expect(hasUserMessage(await loadEntriesFromFile(oldFile), "during rollback")).toBe(true);
			await session.close();
		},
	);

	it("does not write to a recreated source during the rename acknowledgement window", async () => {
		const { session, oldFile } = await customSession();
		const originalSize = fs.statSync(oldFile).size;
		const foreign = "foreign".padEnd(originalSize, "x");
		const destinationDir = path.join(testAgentDir, "destination");
		const rename = fs.promises.rename.bind(fs.promises);
		const renameStarted = Promise.withResolvers<void>();
		const resumeRename = Promise.withResolvers<void>();
		let paused = false;
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			const result = await rename(from, to);
			if (!paused && from.toString() === oldFile) {
				paused = true;
				renameStarted.resolve();
				await resumeRename.promise;
			}
			return result;
		});

		const moving = session.moveTo(cwdB, destinationDir);
		moving.catch(() => undefined);
		try {
			await renameStarted.promise;
			await Bun.write(oldFile, foreign);
			session.appendMessage({ role: "user", content: "during rename acknowledgement", timestamp: 2 });
			resumeRename.resolve();
			await moving;
		} finally {
			resumeRename.resolve();
			renameSpy.mockRestore();
		}

		expect(await Bun.file(oldFile).text()).toBe(foreign);
		expect(
			hasUserMessage(await loadEntriesFromFile(session.getSessionFile()!), "during rename acknowledgement"),
		).toBe(true);
		await session.close();
	});

	it("keeps appends on the source after an own rewrite replaces its inode during relocation", async () => {
		const { session, oldFile } = await customSession();
		const destinationDir = path.join(testAgentDir, "destination");
		const rename = fs.promises.rename.bind(fs.promises);
		const renameReached = Promise.withResolvers<void>();
		const resumeRename = Promise.withResolvers<void>();
		let paused = false;
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (!paused && from.toString() === oldFile) {
				paused = true;
				renameReached.resolve();
				await resumeRename.promise;
			}
			return rename(from, to);
		});

		const moving = session.moveTo(cwdB, destinationDir);
		moving.catch(() => undefined);
		try {
			await renameReached.promise;
			// The first append rewrites the source in place (new inode); the
			// second must still land on the source the rename is about to move.
			session.appendMessage({ role: "user", content: "first during move", timestamp: 2 });
			session.appendMessage({ role: "user", content: "second during move", timestamp: 3 });
			resumeRename.resolve();
			await moving;
		} finally {
			resumeRename.resolve();
			renameSpy.mockRestore();
		}

		const entries = await loadEntriesFromFile(session.getSessionFile()!);
		expect(hasUserMessage(entries, "first during move")).toBe(true);
		expect(hasUserMessage(entries, "second during move")).toBe(true);
		await session.close();
	});

	it("does not write to a recreated source when an own rewrite preceded the rename", async () => {
		const { session, oldFile } = await customSession();
		const destinationDir = path.join(testAgentDir, "destination");
		const destination = path.join(destinationDir, path.basename(oldFile));
		const rename = fs.promises.rename.bind(fs.promises);
		const beforeRename = Promise.withResolvers<void>();
		const resumeEntry = Promise.withResolvers<void>();
		const afterRename = Promise.withResolvers<void>();
		const resumeReturn = Promise.withResolvers<void>();
		let phase = 0;
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			if (phase === 0 && from.toString() === oldFile) {
				phase = 1;
				beforeRename.resolve();
				await resumeEntry.promise;
			}
			const result = await rename(from, to);
			if (phase === 1 && from.toString() === oldFile) {
				phase = 2;
				afterRename.resolve();
				await resumeReturn.promise;
			}
			return result;
		});

		const moving = session.moveTo(cwdB, destinationDir);
		moving.catch(() => undefined);
		let foreign = "";
		try {
			await beforeRename.promise;
			// Own rewrite during relocation replaces the source inode.
			session.appendMessage({ role: "user", content: "first during move", timestamp: 2 });
			resumeEntry.resolve();
			await afterRename.promise;
			foreign = "foreign".padEnd(fs.statSync(destination).size, "x");
			await Bun.write(oldFile, foreign);
			session.appendMessage({ role: "user", content: "second during move", timestamp: 3 });
			resumeReturn.resolve();
			await moving;
		} finally {
			resumeEntry.resolve();
			resumeReturn.resolve();
			renameSpy.mockRestore();
		}

		expect(await Bun.file(oldFile).text()).toBe(foreign);
		const entries = await loadEntriesFromFile(session.getSessionFile()!);
		expect(hasUserMessage(entries, "first during move")).toBe(true);
		expect(hasUserMessage(entries, "second during move")).toBe(true);
		await session.close();
	});

	it("does not write to a recreated source after a destination rewrite in the rename acknowledgement window", async () => {
		const { session, oldFile } = await customSession();
		const destinationDir = path.join(testAgentDir, "destination");
		const destination = path.join(destinationDir, path.basename(oldFile));
		const rename = fs.promises.rename.bind(fs.promises);
		const renameStarted = Promise.withResolvers<void>();
		const resumeRename = Promise.withResolvers<void>();
		let paused = false;
		const renameSpy = spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
			const result = await rename(from, to);
			if (!paused && from.toString() === oldFile) {
				paused = true;
				renameStarted.resolve();
				await resumeRename.promise;
			}
			return result;
		});

		const moving = session.moveTo(cwdB, destinationDir);
		moving.catch(() => undefined);
		let foreign = "";
		try {
			await renameStarted.promise;
			session.appendMessage({ role: "user", content: "first during move", timestamp: 2 });
			foreign = "foreign".padEnd(fs.statSync(destination).size, "x");
			await Bun.write(oldFile, foreign);
			session.appendMessage({ role: "user", content: "second during move", timestamp: 3 });
			resumeRename.resolve();
			await moving;
		} finally {
			resumeRename.resolve();
			renameSpy.mockRestore();
		}

		expect(await Bun.file(oldFile).text()).toBe(foreign);
		const entries = await loadEntriesFromFile(session.getSessionFile()!);
		expect(hasUserMessage(entries, "first during move")).toBe(true);
		expect(hasUserMessage(entries, "second during move")).toBe(true);
		await session.close();
	});

	it.each([
		{ failure: "publication finds an occupied destination", error: undefined },
		{ failure: "its artifacts cannot be relocated", error: "artifact move denied" },
		{ failure: "source cleanup fails", error: "source removal denied" },
	])("keeps a cross-device session at its source when $failure", async ({ error }) => {
		const { session, oldFile, oldArtifacts } = await customSession();
		await Bun.write(spillPath(oldArtifacts, "1"), "saved output");
		const destinationDir = path.join(testAgentDir, "destination");
		const destination = path.join(destinationDir, path.basename(oldFile));
		if (!error) await Bun.write(destination, "another session");
		const unlink = fs.unlinkSync.bind(fs);
		const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation(file => {
			if (error === "source removal denied" && file.toString() === oldFile) throw fsError("EACCES", error);
			return unlink(file);
		});
		const renameSpy = failRename(from => {
			if (from === oldFile || from === destination) return fsError("EXDEV", "cross-device move");
			if (error === "artifact move denied" && from === oldArtifacts) return fsError("EACCES", error);
		});

		await withSpies([renameSpy, unlinkSpy], () =>
			expect(session.moveTo(cwdB, destinationDir)).rejects.toThrow(error),
		);

		expect(session.getSessionFile()).toBe(oldFile);
		expect((await headerOf(oldFile))?.cwd).toBe(cwdA);
		expect(await Bun.file(spillPath(oldArtifacts, "1")).text()).toBe("saved output");
		expect(await fsp.readdir(destinationDir)).toEqual(error ? [] : [path.basename(oldFile)]);
		if (!error) expect(await Bun.file(destination).text()).toBe("another session");
		await session.close();
	});

	it("rolls a session back inside the new project after a project rename", async () => {
		const project = path.join(testAgentDir, "workspace");
		const renamed = path.join(testAgentDir, "renamed");
		for (const name of ["a", "b"]) fs.mkdirSync(path.join(project, name), { recursive: true });
		const session = SessionManager.create(path.join(project, "a"), path.join(project, "original"));
		await session.ensureOnDisk();
		const snapshot = session.captureState();
		const id = session.getSessionId();
		const token = crypto.randomUUID();
		try {
			await session.moveTo(path.join(project, "b"), path.join(project, "moved"));
			await applyMoveControl({ phase: "freeze", token, ids: [id] });
			try {
				await fsp.rename(project, renamed);
				await applyMoveControl({ phase: "moved", token, paths: [{ from: project, to: renamed }] });
			} finally {
				await applyMoveControl({ phase: "thaw", token });
			}
			await session.rollbackMove(snapshot);
			expect(fs.existsSync(project)).toBe(false);
			expect(session.getCwd()).toBe(path.join(renamed, "a"));
			const restored = path.join(renamed, "original", path.basename(snapshot.sessionFile!));
			expect(session.getSessionFile()).toBe(restored);
			expect((await headerOf(restored))?.cwd).toBe(path.join(renamed, "a"));
		} finally {
			await session.close();
		}
	});

	it("persists the captured header and workspace roots after a rollback relocation", async () => {
		const session = await persistedSession();
		await session.addWorkspaceDirectory(cwdB);
		await session.flush();
		const originalFile = session.getSessionFile()!;
		const snapshot = session.captureState();

		// cwdB is also a workspace root: the forward move filters it from the rewritten header.
		await session.moveTo(cwdB);
		await session.rollbackMove(snapshot);

		const header = await headerOf(originalFile);
		expect(header?.cwd).toBe(path.resolve(cwdA));
		expect(header?.additionalDirectories ?? []).toContain(path.resolve(cwdB));
		expect(session.getCwd()).toBe(path.resolve(cwdA));
	});

	it("relocates a fallback session whose bucket matches the runtime cwd", async () => {
		const deniedDir = path.join(testAgentDir, "denied-project");
		const deniedFile = path.join(deniedDir, "session.jsonl");
		const header = {
			type: "session",
			id: "019e84ed-b4cc-7000-9c87-5afe6df992c1",
			cwd: deniedDir,
			timestamp: new Date(0).toISOString(),
		};
		await Bun.write(deniedFile, `${JSON.stringify(header)}\n`);
		const realAccess = fs.promises.access.bind(fs.promises);
		const access = spyOn(fs.promises, "access").mockImplementation(async (target, mode) => {
			if (path.resolve(String(target)) === path.resolve(deniedDir)) throw fsError("EACCES", "permission denied");
			return realAccess(target, mode);
		});
		await withSpies([access], async () => {
			const session = await SessionManager.open(deniedFile, undefined, undefined, { initialCwd: cwdA });
			const snapshot = session.captureState();
			await session.moveTo(cwdA);
			const movedFile = session.getSessionFile()!;
			expect(movedFile).not.toBe(deniedFile);

			await session.rollbackMove(snapshot);

			expect(fs.existsSync(deniedFile)).toBe(true);
			expect(fs.existsSync(movedFile)).toBe(false);
			expect(session.getSessionFile()).toBe(deniedFile);
			await session.close();
		});
	});

	it("moves a fresh session's artifacts without ENOENT, then deferred persistence works", async () => {
		const session = SessionManager.create(cwdA);
		const { path: artifactPath } = await session.allocateArtifactPath();
		if (!artifactPath) throw new Error("Expected artifact path");
		const oldArtifactDir = path.dirname(artifactPath);
		expect(fs.existsSync(oldArtifactDir)).toBe(true);
		expect(fs.existsSync(session.getSessionFile()!)).toBe(false);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		expect(fs.existsSync(oldArtifactDir)).toBe(false);
		expect(fs.existsSync(artifactsOf(session))).toBe(true);
		const newFile = session.getSessionFile()!;
		// Lazy-persist preserved: no header-only .jsonl created
		expect(fs.existsSync(newFile)).toBe(false);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const header = await headerOf(newFile);
		expect(header?.cwd).toBe(path.resolve(cwdB));
		expect(header?.previousSessionFiles).toBeUndefined();
	});

	it("recreates file from memory when old file is deleted (assistant exists)", async () => {
		const session = await persistedSession();
		await session.close();
		await fsp.unlink(session.getSessionFile()!);

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		const entries = await loadEntriesFromFile(session.getSessionFile()!);
		expect(entries[0]).toMatchObject({ cwd: path.resolve(cwdB) });
		expect(hasAssistant(entries)).toBe(true);
	});

	// A pending user message resets #flushed; the header rewrite must still run (#flushed regression).
	it.each([false, true])("moves a header-only session and rewrites cwd (pending user message: %p)", async pending => {
		const explicitPath = path.join(cwdA, "explicit-session.jsonl");
		const session = await SessionManager.open(explicitPath);
		expect(fs.existsSync(explicitPath)).toBe(true);
		if (pending) session.appendMessage({ role: "user", content: "hello", timestamp: 1 });

		await session.moveTo(cwdB);

		expect(session.getCwd()).toBe(path.resolve(cwdB));
		expect(fs.existsSync(explicitPath)).toBe(false);
		expect((await headerOf(session.getSessionFile()!))?.cwd).toBe(path.resolve(cwdB));
	});

	it("keeps spills readable after a move and allocates new ids past them", async () => {
		const session = await persistedSession();
		const firstId = (await session.saveArtifact("first spill"))!;
		const secondId = (await session.saveArtifact("second spill"))!;

		await session.moveTo(cwdB);

		const movedDir = artifactsOf(session);
		expect(await session.getArtifactPath(firstId)).toBe(spillPath(movedDir, firstId));
		expect(await fsp.readFile(spillPath(movedDir, secondId), "utf8")).toBe("second spill");
		const thirdId = (await session.saveArtifact("third spill"))!;
		expect([firstId, secondId]).not.toContain(thirdId);
		expect(await fsp.readFile(spillPath(movedDir, firstId), "utf8")).toBe("first spill");
		expect(await fsp.readFile(spillPath(movedDir, thirdId), "utf8")).toBe("third spill");
	});

	it("does not orphan a flushSync that races the session file rename", async () => {
		const session = await persistedSession();
		// A fenced append followed by a Ctrl+C flushSync in the post-rename, pre-repoint
		// window must not recreate the old JSONL path.
		const entries = await moveRacingRename(session, () => {
			session.appendMessage({ role: "user", content: "during move", timestamp: 2 });
			session.flushSync();
		});
		expect(hasUserMessage(entries, "during move")).toBe(true);
	});

	it("does not orphan title changes that race the session file rename", async () => {
		const session = await persistedSession();
		const entries = await moveRacingRename(session, () => session.setSessionName("during move", "user"));
		expect(entries.some(entry => entry.type === "title_change" && entry.title === "during move")).toBe(true);
	});

	it("keeps post-rename fenced appends durable before trailing rewrite", async () => {
		// Crash window: the file is at dest, `#sessionFile` still names the source, and the
		// trailing rewrite has not run. Appends must land on dest and survive a crash + reopen.
		const session = await persistedSession();
		const oldFile = session.getSessionFile()!;
		const entries = await moveRacingRename(session, async dest => {
			session.appendMessage({ role: "user", content: "during move crash window", timestamp: 2 });
			session.appendCustomEntry("tool_execution_start", { toolCallId: "move-call", toolName: "bash" });
			session.appendMessage({
				role: "toolResult",
				toolCallId: "move-call",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: 3,
			});

			// Crash-equivalent: only dest bytes exist; source must stay absent.
			expect(fs.existsSync(oldFile)).toBe(false);
			const crashPath = path.join(testAgentDir, "crashed-move.jsonl");
			fs.writeFileSync(crashPath, fs.readFileSync(dest, "utf8"));
			const reopened = (await SessionManager.open(crashPath)).getEntries();
			expect(hasUserMessage(reopened, "during move crash window")).toBe(true);
			expect(
				reopened.some(
					e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "move-call",
				),
			).toBe(true);
			expect(reopened.some(e => e.type === "custom" && e.customType === "tool_execution_start")).toBe(true);
		});
		expect(hasUserMessage(entries, "during move crash window")).toBe(true);
	});

	it("materializes an ensureOnDisk session when moveTo races the queued rewrite", async () => {
		// Starting moveTo() before ensureOnDisk()'s queued rewrite runs must not cancel it.
		const session = SessionManager.create(cwdA);
		const ensure = session.ensureOnDisk();
		await session.moveTo(cwdB);
		await ensure;
		await session.flush();

		const movedFile = session.getSessionFile()!;
		expect(fs.existsSync(movedFile)).toBe(true);
		// The picker hides untitled empties, but an explicit stub stays resumable by id.
		const sessionId = path.basename(movedFile, ".jsonl").split("_").at(-1) ?? "";
		expect((await resolveResumableSession(sessionId, cwdB))?.session.path).toBe(movedFile);
	});

	it("keeps the manager pointed at the moved file when the inverse relocation fails", async () => {
		const session = await persistedSession();
		const snapshot = session.captureState();
		await session.moveTo(cwdB);
		const movedFile = session.getSessionFile()!;
		const moveTo = spyOn(session, "moveTo").mockRejectedValueOnce(new Error("rename denied"));

		await withSpies([moveTo], () =>
			expect(session.rollbackMove(snapshot)).rejects.toThrow("the session file remains at"),
		);

		// Later appends must continue in the actual on-disk file instead of splitting the transcript.
		expect(session.getSessionFile()).toBe(movedFile);
	});

	/** A cwdA session now in cwdB with a spill saved there, and an empty `<stem>/` back home for collisions. */
	async function sessionAwayFromHome() {
		const session = await persistedSession();
		const homeArtifactsDir = artifactsOf(session);
		await session.moveTo(cwdB);
		const awayArtifactsDir = artifactsOf(session);
		await fsp.mkdir(homeArtifactsDir, { recursive: true });
		const id = (await session.saveArtifact("written while away"))!;
		return { session, homeArtifactsDir, awayArtifactsDir, id };
	}

	it("merges into an artifacts dir that already exists at the destination", async () => {
		// Subagents adopt the parent's ArtifactManager and may keep writing the old `<stem>/`
		// after a move away; returning must merge (rename(2) would be ENOTEMPTY), recursively.
		const session = await persistedSession();
		const home = artifactsOf(session);
		const firstId = (await session.saveArtifact("first"))!;
		await session.moveTo(cwdB);
		const away = artifactsOf(session);
		expect(fs.existsSync(home)).toBe(false);
		const secondId = (await session.saveArtifact("second"))!;
		await Bun.write(path.join(away, "Sub", "away.md"), "written away");
		await Bun.write(path.join(home, "Sub", "home.md"), "written at home");
		await Bun.write(path.join(home, "SubagentA.md"), "stale summary");
		await Bun.write(path.join(home, "local", "notes.md"), "model notes");

		await session.moveTo(cwdA);

		expect(artifactsOf(session)).toBe(home);
		expect(fs.existsSync(away)).toBe(false);
		expect(await session.getArtifactPath(firstId)).toBe(spillPath(home, firstId));
		expect(await session.getArtifactPath(secondId)).toBe(spillPath(home, secondId));
		expect(await fsp.readFile(path.join(home, "local", "notes.md"), "utf8")).toBe("model notes");
		expect((await fsp.readdir(path.join(home, "Sub"))).sort()).toEqual(["away.md", "home.md"]);
		expect(await fsp.readFile(path.join(home, "SubagentA.md"), "utf8")).toBe("stale summary");
	});

	it("keeps both copies when a merged spill name collides", async () => {
		// Spill ids are seeded per directory, so both sides can hold `local/<id>.log`: the
		// colliding source entry stays put, neither overwriting nor duplicating. Same for nested names.
		const { session, homeArtifactsDir: home, awayArtifactsDir: away, id } = await sessionAwayFromHome();
		await Bun.write(spillPath(home, id), "written by a stale writer");
		await Bun.write(path.join(away, "unique.md"), "moves fine");
		await Bun.write(path.join(home, "Sub", "same.md"), "home copy");
		await Bun.write(path.join(away, "Sub", "same.md"), "away copy");

		await session.moveTo(cwdA);

		expect(await session.getArtifactPath(id)).toBe(spillPath(home, id));
		expect(await fsp.readFile(spillPath(home, id), "utf8")).toBe("written by a stale writer");
		expect((await fsp.readdir(home)).sort()).toEqual(["Sub", "local", "unique.md"]);
		expect(await fsp.readFile(path.join(home, "Sub", "same.md"), "utf8")).toBe("home copy");
		expect((await fsp.readdir(away)).sort()).toEqual(["Sub", "local"]);
		expect(await fsp.readFile(spillPath(away, id), "utf8")).toBe("written while away");
		expect(await fsp.readdir(path.join(away, "Sub"))).toEqual(["same.md"]);
	});

	it("finishes the merge and keeps the session at the destination when one entry cannot move", async () => {
		// Rolling back after entries moved would point the session away from them; the stuck entry stays.
		const { session, homeArtifactsDir: home, awayArtifactsDir: away, id } = await sessionAwayFromHome();
		await Bun.write(path.join(away, "stuck.md"), "cannot move");
		await Bun.write(path.join(home, "stale.md"), "already here");
		// Both the no-replace link and its exclusive-copy fallback refuse this one entry.
		const denied = fsError("EACCES", "EACCES: permission denied");
		const link = fs.promises.link.bind(fs.promises);
		const copyFile = fs.promises.copyFile.bind(fs.promises);
		const linkSpy = spyOn(fs.promises, "link").mockImplementation(async (existing, target) => {
			if (path.basename(existing.toString()) === "stuck.md") throw denied;
			return link(existing, target);
		});
		const copySpy = spyOn(fs.promises, "copyFile").mockImplementation(async (source, target, mode) => {
			if (path.basename(source.toString()) === "stuck.md") throw denied;
			return copyFile(source, target, mode);
		});

		await withSpies([linkSpy, copySpy], () => session.moveTo(cwdA));

		expect(artifactsOf(session)).toBe(home);
		expect(await session.getArtifactPath(id)).toBe(spillPath(home, id));
		expect(await fsp.readFile(path.join(home, "stale.md"), "utf8")).toBe("already here");
		expect(await fsp.readdir(away)).toEqual(["stuck.md"]);
	});

	it("notices a spill a writer publishes after the destination was listed", async () => {
		const { session, homeArtifactsDir: home, awayArtifactsDir: away, id } = await sessionAwayFromHome();
		const homeLocal = path.join(home, "local");
		await Bun.write(path.join(homeLocal, "stale.md"), "already here");
		let published = false;
		const readdirSpy = onListing(async target => {
			if (published || target !== homeLocal) return;
			published = true;
			await fsp.writeFile(spillPath(home, id), "published after the listing");
		});

		await withSpies([readdirSpy], () => session.moveTo(cwdA));

		expect((await fsp.readdir(homeLocal)).sort()).toEqual([spillFileName(id), "stale.md"]);
		expect(await fsp.readFile(spillPath(home, id), "utf8")).toBe("published after the listing");
		expect(await fsp.readFile(spillPath(away, id), "utf8")).toBe("written while away");
	});

	it("does not merge through a symlink on either side", async () => {
		// Merging through a symlink would move files into or out of its target: fail, stay put.
		const { session, homeArtifactsDir: home, awayArtifactsDir: away, id } = await sessionAwayFromHome();
		const awaySessionFile = session.getSessionFile()!;
		const elsewhere = path.join(testAgentDir, "elsewhere");
		await Bun.write(path.join(elsewhere, "unrelated.md"), "untouched");

		// Destination is a symlink.
		await fsp.rmdir(home);
		await fsp.symlink(elsewhere, home);
		await expect(session.moveTo(cwdA)).rejects.toThrow();
		expect(await fsp.readdir(elsewhere)).toEqual(["unrelated.md"]);
		expect(session.getSessionFile()).toBe(awaySessionFile);
		expect(await session.getArtifactPath(id)).toBe(spillPath(away, id));

		// Source is a symlink and the destination is an occupied real directory.
		await fsp.unlink(home);
		await Bun.write(path.join(home, "stale.md"), "already here");
		await fsp.rename(away, path.join(testAgentDir, "moved-away"));
		await fsp.symlink(elsewhere, away);
		await expect(session.moveTo(cwdA)).rejects.toThrow();
		expect(await fsp.readdir(elsewhere)).toEqual(["unrelated.md"]);
		expect(await fsp.readdir(home)).toEqual(["stale.md"]);
		expect(session.getSessionFile()).toBe(awaySessionFile);
	});

	it("strands an entry whose occupancy re-read fails instead of aborting the merge", async () => {
		// The re-read before an id-bearing move can fail like the move itself; once entries
		// have moved it must not throw out of the merge and roll the session file back.
		const { session, homeArtifactsDir: home, awayArtifactsDir: away, id } = await sessionAwayFromHome();
		await Bun.write(path.join(away, "unique.md"), "moves fine");
		const homeLocal = path.join(home, "local");
		await Bun.write(path.join(homeLocal, "stale.md"), "already here");
		let homeListings = 0;
		const readdirSpy = onListing(async target => {
			if (target === homeLocal && ++homeListings === 2) throw fsError("EIO", "EIO: i/o error");
		});

		await withSpies([readdirSpy], () => session.moveTo(cwdA));

		expect(artifactsOf(session)).toBe(home);
		expect((await fsp.readdir(home)).sort()).toEqual(["local", "unique.md"]);
		expect(await fsp.readdir(homeLocal)).toEqual(["stale.md"]);
		expect(await fsp.readdir(path.join(away, "local"))).toEqual([spillFileName(id)]);
	});

	it("keeps the no-replace guarantee when hard links are unavailable", async () => {
		// Without link(2), the fallback must still refuse a file published between listing and move.
		const { session, homeArtifactsDir: home, awayArtifactsDir: away } = await sessionAwayFromHome();
		await fsp.rm(path.join(away, "local"), { recursive: true });
		await Bun.write(path.join(away, "unique.md"), "moves fine");
		await Bun.write(path.join(away, "raced.md"), "source copy");
		await Bun.write(path.join(home, "stale.md"), "already here");
		const linkSpy = spyOn(fs.promises, "link").mockRejectedValue(fsError("EPERM", "EPERM: operation not permitted"));
		let published = false;
		const readdirSpy = onListing(async target => {
			if (published || target !== home) return;
			published = true;
			await fsp.writeFile(path.join(home, "raced.md"), "published after the listing");
		});

		await withSpies([linkSpy, readdirSpy], () => session.moveTo(cwdA));

		expect(await fsp.readFile(path.join(home, "raced.md"), "utf8")).toBe("published after the listing");
		expect(await fsp.readFile(path.join(home, "unique.md"), "utf8")).toBe("moves fine");
		expect(await fsp.readdir(away)).toEqual(["raced.md"]);
	});
});
