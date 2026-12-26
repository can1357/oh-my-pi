/**
 * When `AgentSession.switchSession` fails or is refused and rolls back to the current session, this process keeps its
 * ownership lease on that session with no gap in which another omp process could claim it:
 * - target with a missing or malformed header;
 * - refused switch to another project's session (both without `onCwdChange` and when `onCwdChange` returns `false`);
 * - target whose saved model cannot be restored;
 * - a host's `onModelFallback` that throws after a switch to another session has otherwise succeeded;
 * - a switch that a same-session reload started and did not await, refused after the reload committed.
 * A switch that commits to another session still releases the outgoing session's lease, also when a switch nested in
 * it committed first. A dispose while a switch waits releases the lease too, whether that switch then rolls back or
 * commits a reload of the same session, and so does the rollback of a draft lease the switch took after the dispose.
 * A switch to another project's session that fails and cannot change the cwd back fails closed and releases the lease,
 * so another process can take the session while this one lives on, also when a switch that its rollback started holds
 * the claim then and rolls back afterwards.
 * After a refused reload of a journal that a writer without the lease replaced with another session, the next write
 * leaves the replacement untouched and moves to a sibling, also when a switch nested in a reload found it replaced
 * and the reload commits after that switch rolled back.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager, type SessionPersistenceNotice } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSessionLeaseHeld } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { daemonClient } from "../../src/daemon/client";
import { SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { TempDir } from "@oh-my-pi/pi-utils";

const SESSION_STORAGE_MODULE = path.join(import.meta.dir, "../../src/session/session-storage.ts");

/** Checks whether another process can claim `sessionId` at `sessionFile`, releasing immediately if it does. */
async function probeOtherProcessClaim(temp: TempDir, sessionId: string, sessionFile: string): Promise<string> {
	const script = temp.join("probe-claim.ts");
	await Bun.write(
		script,
		`import { FileSessionStorage } from ${JSON.stringify(SESSION_STORAGE_MODULE)};
const release = new FileSessionStorage().claimSession(process.argv[2], process.argv[3]);
release?.();
process.stdout.write(release ? "claimed" : "refused");
`,
	);
	// Pass the live `process.env` (Bun.spawn defaults to the launch env), so the child meets this
	// test's isolated daemon.
	const child = Bun.spawn([process.execPath, script, sessionId, sessionFile], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(code, stderr).toBe(0);
	return stdout;
}

/** A switch hook that holds the switch until the test answers; `reached` settles once the switch waits in it. */
function gatedHook<T>(): { hook: () => Promise<T>; reached: Promise<void>; answer: (value: T) => void } {
	const reached = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<T>();
	return {
		hook: () => {
			reached.resolve();
			return answer.promise;
		},
		reached: reached.promise,
		answer: answer.resolve,
	};
}

describe("switchSession failure keeps the current session's lease", () => {
	let shared: TempDir | undefined;
	let daemon: IsolatedDaemon | undefined;
	let authStorage: AuthStorage | undefined;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];
	const temps: TempDir[] = [];

	// IsolatedDaemon.running() starts a real daemon process, which can outlast Bun's 5 s hook default under load.
	beforeAll(async () => {
		daemon = await IsolatedDaemon.running();
		shared = TempDir.createSync("omp-switch-lease-shared-");
		authStorage = await AuthStorage.create(path.join(shared.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(shared.path(), "models.yml"));
	}, 30_000);

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const temp of temps.splice(0)) temp.removeSync();
	});

	// dispose() waits up to 10 s for the daemon to exit; without --timeout, Bun gives a hook only 5 s. It runs even
	// when setup failed after the daemon started.
	afterAll(async () => {
		try {
			authStorage?.close();
			shared?.removeSync();
		} finally {
			await daemon?.dispose();
		}
	}, 15_000);

	async function createOwnedSession(
		cwd: string,
		sessionDir: string,
		options?: { allowSessionModelFallback?: boolean },
	): Promise<AgentSession> {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("Unexpected model request");
			},
			initialState: { systemPrompt: ["Test"], tools: [], messages: [] },
		});
		const sessionManager = SessionManager.create(cwd, sessionDir);
		const session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
			...options,
		});
		sessions.push(session);
		session.sessionManager.appendMessage({ role: "user", content: "current turn", timestamp: Date.now() });
		await session.sessionManager.rewriteEntries();
		return session;
	}

	async function storeTargetSession(
		cwd: string,
		sessionDir: string,
		savedModel?: string,
	): Promise<{ id: string; file: string }> {
		const target = SessionManager.create(cwd, sessionDir);
		if (savedModel) target.appendModelChange(savedModel);
		target.appendMessage({ role: "user", content: "target turn", timestamp: Date.now() });
		await target.rewriteEntries();
		const id = target.getSessionId();
		const file = target.getSessionFile()!;
		await target.close();
		return { id, file };
	}

	it("keeps the lease when the target has a malformed header", async () => {
		const temp = TempDir.createSync("omp-switch-lease-malformed-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		const malformedFile = path.join(sessionDir, "malformed-target.jsonl");
		const entry = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			message: { role: "user", content: "recover me", timestamp: 0 },
		});
		const original = `{broken header\n${entry}\n`;
		await Bun.write(malformedFile, original);

		let errorMessage: string | undefined;
		try {
			await session.switchSession(malformedFile);
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		}

		expect({
			errorMatches: errorMessage?.includes("the session header is missing or malformed") ?? false,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
			malformedUnchanged: (await Bun.file(malformedFile).text()) === original,
		}).toEqual({
			errorMatches: true,
			sessionId: currentId,
			sessionFile: currentFile,
			ownedBefore: true,
			ownedAfter: true,
			otherProcessClaim: "refused",
			malformedUnchanged: true,
		});
	});

	it("keeps the lease when a switch to another project's session is refused without onCwdChange", async () => {
		const temp = TempDir.createSync("omp-switch-lease-cwd-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const sessionDir = path.join(temp.path(), "sessions");
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const switched = await session.switchSession(target.file);

		expect({
			switched,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			switched: false,
			sessionId: currentId,
			sessionFile: currentFile,
			ownedBefore: true,
			ownedAfter: true,
			otherProcessClaim: "refused",
		});
	});

	it("keeps the lease when onCwdChange rejects a switch to another project's session", async () => {
		const temp = TempDir.createSync("omp-switch-lease-cwd-cb-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const sessionDir = path.join(temp.path(), "sessions");
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const switched = await session.switchSession(target.file, { onCwdChange: async () => false });

		expect({
			switched,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			switched: false,
			sessionId: currentId,
			sessionFile: currentFile,
			ownedBefore: true,
			ownedAfter: true,
			otherProcessClaim: "refused",
		});
	});

	it("keeps the lease when the target's saved model cannot be restored", async () => {
		const temp = TempDir.createSync("omp-switch-lease-model-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		const target = await storeTargetSession(cwd, sessionDir, "missing-provider/missing-model");
		let errorMessage: string | undefined;
		try {
			await session.switchSession(target.file);
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		}

		expect({
			errorMatches: errorMessage?.includes("Could not restore model missing-provider/missing-model") ?? false,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			errorMatches: true,
			sessionId: currentId,
			sessionFile: currentFile,
			ownedBefore: true,
			ownedAfter: true,
			otherProcessClaim: "refused",
		});
	});

	it("keeps the lease when a host's onModelFallback throws at the end of a switch to another session", async () => {
		const temp = TempDir.createSync("omp-switch-lease-fallback-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const session = await createOwnedSession(cwd, sessionDir, { allowSessionModelFallback: true });
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// The target's saved model cannot be restored and the session allows the fallback, so the switch goes on and
		// reports the warning through `onModelFallback` just before it returns. A throw there rolls the switch back.
		const target = await storeTargetSession(cwd, sessionDir, "missing-provider/missing-model");
		const fallbackError = new Error("fallback report failed");
		let warned = false;
		let caught: unknown;
		try {
			await session.switchSession(target.file, {
				onModelFallback: () => {
					warned = true;
					throw fallbackError;
				},
			});
		} catch (error) {
			caught = error;
		}

		expect({
			warned,
			rejectedByCallback: caught === fallbackError,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			warned: true,
			rejectedByCallback: true,
			sessionId: currentId,
			sessionFile: currentFile,
			ownedBefore: true,
			ownedAfter: true,
			otherProcessClaim: "refused",
		});
	});

	it("releases the previous session's lease once a switch to another valid session commits", async () => {
		const temp = TempDir.createSync("omp-switch-lease-commit-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const target = await storeTargetSession(cwd, sessionDir);
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const ownedBefore = isSessionLeaseHeld(currentId);

		const switched = await session.switchSession(target.file);
		expect({
			switched,
			sessionId: session.sessionId,
			sessionFile: session.sessionFile,
			ownedBefore,
			previousOwnedAfter: isSessionLeaseHeld(currentId),
		}).toEqual({
			switched: true,
			sessionId: target.id,
			sessionFile: target.file,
			ownedBefore: true,
			previousOwnedAfter: false,
		});
	});

	it("keeps the lease across a same-session reload and releases it cleanly on dispose", async () => {
		const temp = TempDir.createSync("omp-switch-lease-reload-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;

		const switched = await session.switchSession(currentFile);
		const ownedAfterReload = isSessionLeaseHeld(currentId);
		const claimDuringReload = await probeOtherProcessClaim(temp, currentId, currentFile);
		await session.dispose();
		sessions.pop();

		expect({
			switched,
			ownedAfterReload,
			claimDuringReload,
			ownedAfterDispose: isSessionLeaseHeld(currentId),
		}).toEqual({
			switched: true,
			ownedAfterReload: true,
			claimDuringReload: "refused",
			ownedAfterDispose: false,
		});
	});

	it("releases the lease when disposed while a refused switch waits in onCwdChange", async () => {
		const temp = TempDir.createSync("omp-switch-lease-dispose-rollback-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const session = await createOwnedSession(cwd, path.join(temp.path(), "sessions"));
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const gate = gatedHook<boolean>();
		const switching = session.switchSession(target.file, { onCwdChange: gate.hook });
		await gate.reached;
		await session.dispose();
		sessions.pop();
		const ownedAfterDispose = isSessionLeaseHeld(currentId);
		gate.answer(false);
		const switched = await switching;

		expect({
			switched,
			ownedBefore,
			ownedAfterDispose,
			ownedAfterRollback: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			switched: false,
			ownedBefore: true,
			ownedAfterDispose: false,
			ownedAfterRollback: false,
			otherProcessClaim: "claimed",
		});
	});

	it("releases the lease when a failed switch to another project's session cannot change the cwd back", async () => {
		const temp = TempDir.createSync("omp-switch-lease-cwd-rollback-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const session = await createOwnedSession(cwd, path.join(temp.path(), "sessions"));
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// The forward `onCwdChange` changes the cwd and then throws, and the reverse one, the rollback, throws too. The
		// switch fails closed: the session is disposed and the error says the process may remain in the other project.
		// The process itself lives on (the interactive session selector shows the error and goes on).
		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const failures = ["settings reload failed", "cwd restore denied"];
		let cwdChanges = 0;
		let errorMessage: string | undefined;
		try {
			await session.switchSession(target.file, {
				onCwdChange: async () => {
					cwdChanges++;
					const failure = failures.shift();
					if (failure) throw new Error(failure);
					return true;
				},
			});
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		}

		expect({
			cwdChanges,
			failedClosed: /settings reload failed.*cwd restore denied.*process may remain in/.test(errorMessage ?? ""),
			disposed: session.isDisposed,
			ownedBefore,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			cwdChanges: 2,
			failedClosed: true,
			disposed: true,
			ownedBefore: true,
			ownedAfter: false,
			otherProcessClaim: "claimed",
		});
	});

	it("releases the lease when a switch started by the failed switch's rollback holds the claim", async () => {
		const temp = TempDir.createSync("omp-switch-lease-cwd-rollback-nested-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const session = await createOwnedSession(cwd, path.join(temp.path(), "sessions"));
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// The forward `onCwdChange` throws. The rollback puts the session's claim back and runs the session-switch
		// reconciler, whose first call starts a second switch to another project's session and does not await it. That
		// switch takes the claim and waits in its own gated `onCwdChange`; only then does the first switch's reverse
		// `onCwdChange` throw, so the first switch fails closed. The second switch is refused afterwards and rolls back.
		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const second = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const gate = gatedHook<boolean>();
		let nested: Promise<boolean> | undefined;
		session.setSessionSwitchReconciler(async () => {
			if (nested) return;
			nested = session.switchSession(second.file, { onCwdChange: gate.hook });
		});
		let cwdChanges = 0;
		let errorMessage: string | undefined;
		try {
			await session.switchSession(target.file, {
				onCwdChange: async () => {
					cwdChanges++;
					if (cwdChanges === 1) throw new Error("settings reload failed");
					await gate.reached;
					throw new Error("cwd restore denied");
				},
			});
		} catch (error) {
			errorMessage = error instanceof Error ? error.message : String(error);
		}
		const ownedWhileNestedWaits = isSessionLeaseHeld(currentId);
		gate.answer(false);
		const nestedSwitched = await nested;

		expect({
			cwdChanges,
			failedClosed: /settings reload failed.*cwd restore denied.*process may remain in/.test(errorMessage ?? ""),
			disposed: session.isDisposed,
			nestedSwitched,
			ownedBefore,
			ownedWhileNestedWaits,
			ownedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			cwdChanges: 2,
			failedClosed: true,
			disposed: true,
			nestedSwitched: false,
			ownedBefore: true,
			ownedWhileNestedWaits: false,
			ownedAfter: false,
			otherProcessClaim: "claimed",
		});
	});

	it("releases the lease when disposed while a same-session reload waits, then commits", async () => {
		const temp = TempDir.createSync("omp-switch-lease-dispose-reload-");
		temps.push(temp);
		const cwd = temp.path();
		const session = await createOwnedSession(cwd, path.join(cwd, "sessions"));
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// Held in the session-switch reconciler (interactive mode sets one), which runs after the switch loaded the
		// session's secrets and before it commits. A reload held in `onCwdChange` cannot commit once disposed: the
		// dispose closes the session's secrets, so loading them throws "This session is closed" and rolls the
		// switch back.
		const gate = gatedHook<void>();
		session.setSessionSwitchReconciler(gate.hook);
		const switching = session.switchSession(currentFile);
		await gate.reached;
		await session.dispose();
		sessions.pop();
		const ownedAfterDispose = isSessionLeaseHeld(currentId);
		gate.answer();
		const switched = await switching;

		expect({
			switched,
			ownedBefore,
			ownedAfterDispose,
			ownedAfterCommit: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			switched: true,
			ownedBefore: true,
			ownedAfterDispose: false,
			ownedAfterCommit: false,
			otherProcessClaim: "claimed",
		});
	});

	it("releases the previous session's lease when a switch nested in the committing switch commits first", async () => {
		const temp = TempDir.createSync("omp-switch-lease-nested-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const first = await storeTargetSession(cwd, sessionDir);
		const second = await storeTargetSession(cwd, sessionDir);
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// The session-switch reconciler runs inside the switch, before it commits; on its first call it starts and
		// awaits a second switch, which runs nested in the first.
		let nested: Promise<boolean> | undefined;
		session.setSessionSwitchReconciler(async () => {
			if (nested) return;
			nested = session.switchSession(second.file);
			await nested;
		});
		const switched = await session.switchSession(first.file);

		expect({
			switched,
			nestedSwitched: await nested,
			ownedBefore,
			previousOwnedAfter: isSessionLeaseHeld(currentId),
			otherProcessClaim: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			switched: true,
			nestedSwitched: true,
			ownedBefore: true,
			previousOwnedAfter: false,
			otherProcessClaim: "claimed",
		});
	});

	it("keeps the lease when a switch a reload started is refused after the reload commits", async () => {
		const temp = TempDir.createSync("omp-switch-lease-reload-nested-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const session = await createOwnedSession(cwd, path.join(temp.path(), "sessions"));
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// The session-switch reconciler runs inside the reload, before it commits. On its first call it starts a
		// switch to another project's session and does not await it: it returns once that switch has opened the
		// target and waits in `onCwdChange`, so the reload commits while the manager stands on the target.
		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const gate = gatedHook<boolean>();
		let nested: Promise<boolean> | undefined;
		session.setSessionSwitchReconciler(async () => {
			if (nested) return;
			nested = session.switchSession(target.file, { onCwdChange: gate.hook });
			await gate.reached;
		});
		const reloaded = await session.switchSession(currentFile);
		const ownedWhileNestedWaits = isSessionLeaseHeld(currentId);
		gate.answer(false);
		const nestedSwitched = await nested;
		const sessionId = session.sessionId;
		const sessionFile = session.sessionFile;
		const ownedAfter = isSessionLeaseHeld(currentId);
		const otherProcessClaim = await probeOtherProcessClaim(temp, currentId, currentFile);
		// One holder: the dispose gives up the only claim this process keeps on the session.
		await session.dispose();
		sessions.pop();

		expect({
			reloaded,
			nestedSwitched,
			sessionId,
			sessionFile,
			ownedBefore,
			ownedWhileNestedWaits,
			ownedAfter,
			otherProcessClaim,
			ownedAfterDispose: isSessionLeaseHeld(currentId),
			claimAfterDispose: await probeOtherProcessClaim(temp, currentId, currentFile),
		}).toEqual({
			reloaded: true,
			nestedSwitched: false,
			sessionId: currentId,
			sessionFile: currentFile,
			ownedBefore: true,
			ownedWhileNestedWaits: true,
			ownedAfter: true,
			otherProcessClaim: "refused",
			ownedAfterDispose: false,
			claimAfterDispose: "claimed",
		});
	});

	it("moves the next write to a sibling after a refused reload of a journal another writer replaced", async () => {
		const temp = TempDir.createSync("omp-switch-lease-replaced-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const session = await createOwnedSession(cwd, path.join(temp.path(), "sessions"));
		const currentId = session.sessionId;
		const currentFile = session.sessionFile!;
		const ownedBefore = isSessionLeaseHeld(currentId);

		// A writer that does not hold the lease (an older omp, an external tool) replaces the journal at the same path
		// with another valid session from another project.
		const other = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const replacement = await Bun.file(other.file).text();
		const staged = `${currentFile}.replacing`;
		await Bun.write(staged, replacement);
		await fsp.rename(staged, currentFile);

		// The reload reads the replacement, then `onCwdChange` refuses its project change and the reload rolls back.
		const notices: SessionPersistenceNotice[] = [];
		session.sessionManager.onPersistenceNotice(notice => notices.push(notice));
		const reloaded = await session.switchSession(currentFile, { onCwdChange: async () => false });
		const sessionIdAfterRollback = session.sessionId;
		session.sessionManager.appendMessage({
			role: "user",
			content: "after the refused reload",
			timestamp: Date.now(),
		});
		const writtenTo = session.sessionFile!;
		const writtenText = await Bun.file(writtenTo).text();

		expect({
			reloaded,
			ownedBefore,
			sessionIdAfterRollback,
			replacementUnchanged: (await Bun.file(currentFile).text()) === replacement,
			notices: notices.map(({ reason, from, to }) => ({ reason, from, to })),
			entryInSibling: writtenTo !== currentFile && writtenText.includes("after the refused reload"),
		}).toEqual({
			reloaded: false,
			ownedBefore: true,
			sessionIdAfterRollback: currentId,
			replacementUnchanged: true,
			notices: [{ reason: "open-elsewhere", from: currentFile, to: writtenTo }],
			entryInSibling: true,
		});
	});

	it("moves the next write to a sibling when a reload's nested switch found the journal replaced", async () => {
		const temp = TempDir.createSync("omp-switch-lease-replaced-nested-");
		temps.push(temp);
		const cwd = path.join(temp.path(), "project-a");
		const otherCwd = path.join(temp.path(), "project-b");
		await fsp.mkdir(cwd, { recursive: true });
		await fsp.mkdir(otherCwd, { recursive: true });
		const session = await createOwnedSession(cwd, path.join(temp.path(), "sessions"));
		const currentFile = session.sessionFile!;
		const target = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const other = await storeTargetSession(otherCwd, path.join(temp.path(), "other-sessions"));
		const replacement = await Bun.file(other.file).text();

		// The session-switch reconciler runs inside the reload, which holds the session's claim detached. On its first
		// call it writes, which claims the session again, then starts a switch to another project's session that takes
		// that second claim and waits in `onCwdChange`. A writer without the lease replaces the journal there; the
		// switch is refused and rolls back, and only then does the reload commit.
		const gate = gatedHook<boolean>();
		let nested: Promise<boolean> | undefined;
		session.setSessionSwitchReconciler(async () => {
			if (nested) return;
			session.sessionManager.appendMessage({ role: "user", content: "during the reload", timestamp: Date.now() });
			nested = session.switchSession(target.file, { onCwdChange: gate.hook });
			await gate.reached;
			const staged = `${currentFile}.replacing`;
			await Bun.write(staged, replacement);
			await fsp.rename(staged, currentFile);
			gate.answer(false);
			await nested;
		});
		const notices: SessionPersistenceNotice[] = [];
		session.sessionManager.onPersistenceNotice(notice => notices.push(notice));
		const reloaded = await session.switchSession(currentFile);
		const nestedSwitched = await nested;
		session.sessionManager.appendMessage({ role: "user", content: "after the reload", timestamp: Date.now() });
		const writtenTo = session.sessionFile!;
		const writtenText = await Bun.file(writtenTo).text();

		expect({
			reloaded,
			nestedSwitched,
			replacementUnchanged: (await Bun.file(currentFile).text()) === replacement,
			notices: notices.map(({ reason, from, to }) => ({ reason, from, to })),
			entryInSibling: writtenTo !== currentFile && writtenText.includes("after the reload"),
		}).toEqual({
			reloaded: true,
			nestedSwitched: false,
			replacementUnchanged: true,
			notices: [{ reason: "open-elsewhere", from: currentFile, to: writtenTo }],
			entryInSibling: true,
		});
	});

	it("releases the draft lease a switch to an empty session file takes after the session was disposed", async () => {
		const temp = TempDir.createSync("omp-switch-lease-dispose-draft-");
		temps.push(temp);
		const cwd = temp.path();
		const sessionDir = path.join(cwd, "sessions");
		const session = await createOwnedSession(cwd, sessionDir);
		const currentId = session.sessionId;
		const managerCwd = session.sessionManager.getCwd();
		const emptyFile = path.join(sessionDir, "empty-target.jsonl");
		await Bun.write(emptyFile, "");

		// Held in the before-switch reconciler (interactive mode sets one), which the switch awaits before it detaches
		// the lease and opens the target. The dispose closes the manager there. The switch then opens the empty file,
		// whose new session takes a draft lease on the closed manager, and rolls back once loading the closed
		// session's secrets throws.
		const gate = gatedHook<void>();
		session.setSessionBeforeSwitchReconciler(gate.hook);
		const switching = session.switchSession(emptyFile);
		await gate.reached;
		await session.dispose();
		sessions.pop();
		gate.answer();
		const rejected = await switching.then(
			() => false,
			() => true,
		);

		expect({
			rejected,
			ownedAfter: isSessionLeaseHeld(currentId),
			activeDraft: await (async () => {
				const client = await daemonClient();
				const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
					SESSION_LEASES_KIND,
					"beginMove",
					{ profile: getSessionsDir() },
				);
				try {
					return owners.find(owner => owner.cwd === managerCwd)?.id ?? null;
				} finally {
					await client.call(SESSION_LEASES_KIND, "endMove", { token });
				}
			})(),
		}).toEqual({
			rejected: true,
			ownedAfter: false,
			activeDraft: null,
		});
	});
});
