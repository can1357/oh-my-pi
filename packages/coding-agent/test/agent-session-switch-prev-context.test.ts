import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { buildSessionContextView } from "@oh-my-pi/pi-coding-agent/session/context-view";
import type { BuildSessionContextOptions } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { afterQueuedJobs, refusalDisplayRows } from "../../agent/test/helpers";
import { createTestSession, disposeTestSessions, harnessDir } from "./helpers/t-agent-session-7";

function dir(name: string): string {
	const dirPath = harnessDir().join(name);
	fs.mkdirSync(dirPath, { recursive: true });
	return dirPath;
}

/** Persists a one-message session recorded in `cwd` under `sessionDir`; returns its file. */
async function writeSession(cwd: string, sessionDir = cwd): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir);
	manager.appendMessage({ role: "user", content: "target", timestamp: 2 });
	await manager.ensureOnDisk();
	await manager.flush();
	await manager.close();
	return manager.getSessionFile()!;
}

/** A persisted session in `cwd` holding one user message. */
async function startSession(cwd: string, extensionRunner?: ExtensionRunner) {
	const { session, sessionManager } = createTestSession({
		sessionManager: SessionManager.create(cwd, cwd),
		config: { extensionRunner },
	});
	sessionManager.appendMessage({ role: "user", content: "current", timestamp: 1 });
	await sessionManager.flush();
	return { session, sessionManager, previousFile: sessionManager.getSessionFile() };
}

/** A session in `source` plus a target session file recorded in `recordedCwd` (default `target`). */
async function crossProject(recordedCwd = dir("target")) {
	const sourceDir = dir("source");
	const targetDir = dir("target");
	const source = await startSession(sourceDir);
	return { ...source, sourceDir, targetDir, recordedCwd, targetFile: await writeSession(recordedCwd, targetDir) };
}

describe("AgentSession.switchSession", () => {
	afterEach(disposeTestSessions);
	afterEach(() => vi.restoreAllMocks());

	// #3846: rebuilding the previous display context expands persisted archives and can OOM; only
	// same-session reloads need it (to detect rollback edits).
	it.each([
		["skips the previous display context when switching to another session", false],
		["builds the previous display context for a same-session reload", true],
	])("%s", async (_, reload) => {
		const cwd = dir("project");
		const { session, sessionManager, previousFile } = await startSession(cwd);
		const target = reload ? previousFile! : await writeSession(cwd);
		const calls: Array<{ sessionFile: string | undefined; transcript: boolean | undefined }> = [];
		const build = sessionManager.buildSessionContext.bind(sessionManager);
		vi.spyOn(sessionManager, "buildSessionContext").mockImplementation((options?: BuildSessionContextOptions) => {
			calls.push({ sessionFile: sessionManager.getSessionFile(), transcript: options?.transcript });
			return build(options);
		});

		expect(await session.switchSession(target)).toBe(true);

		expect(session.sessionFile).toBe(target);
		// Each build reads the target: the switch builds it to resolve the target's model and again after the
		// session_switch hook; only a reload also builds the previous context, which is the same file.
		const targetBuild = { sessionFile: target, transcript: undefined };
		expect(calls).toEqual(reload ? [targetBuild, targetBuild, targetBuild] : [targetBuild, targetBuild]);
	});

	it.each([
		["restores the previous session when cwd adoption is rejected", async () => false],
		["rejects callback-free switches across project directories", undefined],
	])("%s", async (_, onCwdChange) => {
		const { session, sessionManager, previousFile, sourceDir, targetDir, targetFile } = await crossProject();
		const callback = onCwdChange && vi.fn(onCwdChange);

		expect(await session.switchSession(targetFile, callback && { onCwdChange: callback })).toBe(false);

		if (callback) expect(callback).toHaveBeenCalledWith(targetDir, sourceDir);
		expect(sessionManager.getSessionFile()).toBe(previousFile);
		expect(sessionManager.getCwd()).toBe(sourceDir);
	});

	it("resumes a target whose recorded directory is gone in the current cwd", async () => {
		const { session, sessionManager, sourceDir, recordedCwd, targetFile } = await crossProject(dir("target/project"));
		fs.rmSync(recordedCwd, { recursive: true });
		const onCwdChange = vi.fn(async () => true);

		expect(await session.switchSession(targetFile, { onCwdChange })).toBe(true);

		// The manager keeps the current cwd; callers detect the fallback via recorded ≠ runtime cwd.
		expect(onCwdChange).not.toHaveBeenCalled();
		expect(sessionManager.getSessionFile()).toBe(targetFile);
		expect(sessionManager.getCwd()).toBe(sourceDir);
		expect(sessionManager.getRecordedCwd()).toBe(recordedCwd);
	});

	it("adopts a foreign replica without changing the local cwd", async () => {
		const { session, sessionManager, sourceDir, targetDir, targetFile } = await crossProject();
		const extraDir = dir("extra");
		const processCwd = process.cwd();
		const onCwdChange = vi.fn(async () => {
			throw new Error("collab must not invoke cwd callback");
		});

		expect(await session.switchSession(targetFile, { preserveLocalCwd: true, onCwdChange })).toBe(true);

		expect(onCwdChange).not.toHaveBeenCalled();
		expect(process.cwd()).toBe(processCwd);
		expect(sessionManager.getSessionFile()).toBe(targetFile);
		expect(sessionManager.getCwd()).toBe(sourceDir);
		expect(sessionManager.getRecordedCwd()).toBe(targetDir);
		await sessionManager.addWorkspaceDirectory(extraDir);
		expect(await Bun.file(targetFile).text()).not.toContain(extraDir);
	});

	it("fails closed when cwd rollback throws after changing it", async () => {
		const { session, sessionManager, sourceDir, targetDir, targetFile } = await crossProject();
		let actualCwd = sourceDir;
		const failures = ["settings reload failed", "cwd restore denied"];
		const onCwdChange = vi.fn(async (newCwd: string, _previousCwd: string) => {
			actualCwd = newCwd;
			const failure = failures.shift();
			if (failure) throw new Error(failure);
			return true;
		});

		await expect(session.switchSession(targetFile, { onCwdChange })).rejects.toThrow(
			/settings reload failed.*cwd restore denied.*process may remain in/,
		);

		expect(actualCwd).toBe(sourceDir);
		expect(onCwdChange).toHaveBeenCalledTimes(2);
		expect(onCwdChange).toHaveBeenNthCalledWith(2, sourceDir, targetDir);
		expect(sessionManager.getCwd()).toBe(sourceDir);
		expect(session.isDisposed).toBe(true);
	});

	// Failure mode: formatting the rollback failure skips disposal, claim release and bash destination settlement.
	it.each(refusalDisplayRows())(
		"fails closed and settles bash ownership after a %s cwd rollback failure",
		async (_label, failure) => {
			const { session, sessionManager, sourceDir, targetFile } = await crossProject();
			const originalId = session.sessionId;
			expect(isSessionLeaseHeld(originalId)).toBe(true);
			const executed = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			vi.spyOn(bashExecutor, "executeBash").mockImplementation(async () => {
				executed.resolve();
				await release.promise;
				return {
					output: "rollback-owned output",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					totalLines: 1,
					totalBytes: 21,
					outputLines: 1,
					outputBytes: 21,
				};
			});
			let changes = 0;
			let bashFinished = false;
			let bashError: unknown;
			const outcome = await session
				.switchSession(targetFile, {
					onCwdChange: async () => {
						if (++changes === 1) {
							void session.executeBash("rollback-owned-command").then(
								() => {
									bashFinished = true;
								},
								error => {
									bashError = error;
								},
							);
							await executed.promise;
							throw new Error("forward cwd change failed");
						}
						throw failure;
					},
				})
				.then(
					result => ({ result, error: undefined }),
					(error: unknown) => ({ result: undefined, error }),
				);
			const disposedBeforeBashFinishes = session.isDisposed;
			const leasedBeforeBashFinishes = isSessionLeaseHeld(originalId);
			release.resolve();
			await afterQueuedJobs();
			expect(disposedBeforeBashFinishes, "A failed cwd rollback must begin disposal").toBe(true);
			expect(leasedBeforeBashFinishes, "A failed cwd rollback must release the outgoing session claim").toBe(false);
			expect(bashFinished, "A failed cwd rollback must settle the pending bash destination").toBe(true);
			expect(bashError).toBeUndefined();
			expect(changes).toBe(2);
			expect(sessionManager.getCwd()).toBe(sourceDir);
			expect(outcome.error).toBeInstanceOf(Error);
			expect((outcome.error as Error).message).toMatch(
				/forward cwd change failed.*cwd rollback failed.*process may remain in/,
			);
			expect(session.messages).toContainEqual(
				expect.objectContaining({
					role: "bashExecution",
					command: "rollback-owned-command",
					output: "rollback-owned output",
				}),
			);
		},
	);

	// Failure mode: the original callback failure cannot be printed, replacing the fail-closed rollback diagnostic.
	it.each(refusalDisplayRows())(
		"reports the rollback failure after a %s original cwd failure",
		async (_label, failure) => {
			const { session, targetFile } = await crossProject();
			let changes = 0;
			const error = await session
				.switchSession(targetFile, {
					onCwdChange: async () => {
						if (++changes === 1) throw failure;
						throw new Error("rollback denied");
					},
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toMatch(/cwd rollback failed: rollback denied.*process may remain in/);
			expect(session.isDisposed).toBe(true);
		},
	);

	it("restores prompt attribution when a switch hook rebuilds the prompt and then fails", async () => {
		const cwd = dir("project");
		const targetFile = await writeSession(cwd);
		const source = { id: "rules", kind: "instruction-files" as const, label: "rules", block: 0, start: 0 };
		const built = (text: string) => ({
			systemPrompt: [text],
			sources: { blocks: [text], sources: [{ ...source, end: text.length }] },
		});
		const instructionTexts = () =>
			buildSessionContextView(session)
				.categories.find(category => category.id === "instruction-files")!
				.entries.map(entry => entry.text);
		// The harness agent starts on the `Test` prompt.
		const { session } = createTestSession({
			sessionManager: SessionManager.create(cwd, cwd),
			config: {
				systemPromptSources: built("Test").sources,
				rebuildSystemPrompt: async () => built("target rules"),
				extensionRunner: {
					hasHandlers: () => false,
					emit: async (event: { type: string }) => {
						if (event.type !== "session_switch") return;
						await session.proposeHeadRefresh();
						expect(instructionTexts()).toEqual(["target rules"]);
						throw new Error("target hook failed");
					},
				} as unknown as ExtensionRunner,
			},
		});

		await expect(session.switchSession(targetFile)).rejects.toThrow("target hook failed");

		expect(session.systemPrompt).toEqual(["Test"]);
		expect(instructionTexts()).toEqual(["Test"]);
	});

	// Failure mode: reporting a committed switch's reconciler failure rolls it back before notifying the new owner.
	it.each(refusalDisplayRows())(
		"commits the switch and notifies its new owner after a %s reconciler failure",
		async (_label, failure) => {
			const cwd = dir("project");
			const { session } = await startSession(cwd);
			const targetFile = await writeSession(cwd);
			const notified: string[] = [];
			session.registerSessionChangeCallback(() => notified.push(session.sessionFile!));
			session.setSessionSwitchReconciler(async () => {
				throw failure;
			});
			const outcome = await session.switchSession(targetFile).then(
				result => ({ result }),
				error => ({ error }),
			);
			expect(outcome).toEqual({ result: true });
			expect(notified).toEqual([targetFile]);
			expect(session.sessionFile).toBe(targetFile);
			await session.waitForSessionTransition();
			expect(session.isSessionTransitioning).toBe(false);
		},
	);

	// Failure mode: a best-effort rebuild failure rolls back a committed switch instead of releasing its old queues.
	it.each(refusalDisplayRows())(
		"commits the switch and releases the transition after a %s prompt rebuild failure",
		async (_label, failure) => {
			const cwd = dir("project");
			const { session, sessionManager } = createTestSession({
				sessionManager: SessionManager.create(cwd, cwd),
				config: {
					rebuildSystemPrompt: async () => {
						throw failure;
					},
				},
			});
			sessionManager.appendMessage({ role: "user", content: "source", timestamp: 1 });
			await sessionManager.flush();
			const targetFile = await writeSession(cwd);
			const notified: string[] = [];
			session.registerSessionChangeCallback(() => notified.push(session.sessionFile!));
			const outcome = await session.switchSession(targetFile).then(
				result => ({ result }),
				error => ({ error }),
			);
			expect(outcome).toEqual({ result: true });
			expect(notified).toEqual([targetFile]);
			expect(session.sessionFile).toBe(targetFile);
			await session.waitForSessionTransition();
			expect(session.isSessionTransitioning).toBe(false);
		},
	);

	// Failure mode: the rollback reconciler's warning prevents cwd restoration and replaces the switch's own failure.
	it.each(refusalDisplayRows())(
		"restores cwd and keeps the switch error after a %s rollback reconciler failure",
		async (_label, failure) => {
			const { session, sessionManager, previousFile, sourceDir, targetFile } = await crossProject();
			session.setSessionSwitchReconciler(async () => {
				throw failure;
			});
			const original = new Error("forward adoption failed");
			let changes = 0;
			const error = await session
				.switchSession(targetFile, {
					onCwdChange: async () => {
						if (++changes === 1) throw original;
						return true;
					},
				})
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(changes, "The rollback must still call the reverse cwd change").toBe(2);
			expect(error).toBe(original);
			expect(sessionManager.getCwd()).toBe(sourceDir);
			expect(session.sessionFile).toBe(previousFile);
			await session.waitForSessionTransition();
			expect(session.isSessionTransitioning).toBe(false);
		},
	);

	it("rejects reload when the session-before-switch hook cancels", async () => {
		const emit = vi.fn(async () => ({ cancel: true }));
		const { session, previousFile } = await startSession(dir("project"), {
			hasHandlers: (eventType: string) => eventType === "session_before_switch",
			emit,
		} as unknown as ExtensionRunner);

		await expect(session.reload()).rejects.toThrow("Session reload cancelled");
		expect(emit).toHaveBeenCalledWith(
			expect.objectContaining({ type: "session_before_switch", targetSessionFile: previousFile }),
		);
	});
});
