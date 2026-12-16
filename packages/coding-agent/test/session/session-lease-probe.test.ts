import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");

/** A separate realm holding a draft claim, with no journal on disk, until stdin closes or it crashes. */
async function owner(id: string, dir: TempDir) {
	const file = dir.join("draft.jsonl");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd, draftDirectories: [cwd] });
process.stdout.write(release ? "held" : "refused");
for await (const _ of console) {}
release?.();`,
			id,
			file,
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not claim draft: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/** Expire the synchronous wait whether the idle-draft timer or the write enrolls first. */
async function timeOutEnrollment(daemon: IsolatedDaemon, write: () => void) {
	const timeout = spyOn(Atomics, "wait").mockReturnValue("timed-out");
	try {
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		write();
		return peer;
	} finally {
		timeout.mockRestore();
	}
}

describe("session lease bridge", () => {
	it("keeps same-realm claims refcounted but takes no cross-process lock offline", async () => {
		await using _daemon = await IsolatedDaemon.create(); // Deliberately never started.
		using dir = TempDir.createSync("omp-lease-offline-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const child = await owner(id, dir);
		try {
			expect(isSessionLeaseHeld(id)).toBe(false);
			const first = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
			const second = storage.claimSession(id, dir.join("draft.jsonl"));
			expect(first).not.toBeNull();
			expect(second).not.toBeNull();
			first!();
			expect(tryAcquireSessionLease(id)).toBeNull();
			second!();
			expect(isSessionLeaseHeld(id)).toBe(false);
			expect(fs.readdirSync(dir.path())).toEqual([]);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	}, 15_000);

	it("enrolls an already-open idle draft when its daemon starts later", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-late-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const file = dir.join("draft.jsonl");
		const release = storage.claimSession(id, file, { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		try {
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment",
			);
			const newCwd = dir.join("new");
			storage.updateSessionOwner(id, file, { draftCwd: newCwd, draftDirectories: [] });
			const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: params.profile },
			);
			try {
				expect(owners).toContainEqual({ id, file, cwd: newCwd, directories: [] });
				expect(() =>
					storage.updateSessionOwner(id, file, { draftCwd: dir.path(), draftDirectories: [] }),
				).toThrow();
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			release!();
		}
	}, 15_000);

	it("saves the entire draft on the next entry after an enrollment timeout", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-retry-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const file = manager.getSessionFile()!;
		const params = { profile: getSessionsDir(), ids: [manager.getSessionId()] };
		const errors: string[] = [];
		manager.onPersistenceError(error => errors.push(error.message));
		const peer = await timeOutEnrollment(daemon, () => {
			manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
			manager.appendMessage(createAssistantMessage("second"));
		});
		try {
			expect(errors).toEqual([expect.stringContaining("timed out")]);
			expect(fs.existsSync(file)).toBe(false);
			manager.appendMessage({ role: "user", content: "third", timestamp: Date.now() });
			await manager.flush();
			expect(await peer.call(SESSION_LEASES_KIND, "probe", params)).toEqual([true]);
			const saved = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			const messages = saved.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
			expect(messages).toMatchObject([
				{ role: "user", content: "first" },
				{ role: "assistant", content: [{ type: "text", text: "second" }] },
				{ role: "user", content: "third" },
			]);
			await saved.close();
		} finally {
			await manager.close();
		}
		expect(await peer.call(SESSION_LEASES_KIND, "probe", params)).toEqual([false]);
	}, 15_000);

	it("reclaims a granted draft on the first retry while the timed-out bridge is still connected", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-lost-reply-");
		let manager: SessionManager;
		{
			using idleEnrollment = spyOn(globalThis, "setInterval");
			manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			const timer = idleEnrollment.mock.results[0];
			if (timer?.type === "return") clearInterval(timer.value);
		}
		const file = manager.getSessionFile()!;
		const params = { profile: getSessionsDir(), ids: [manager.getSessionId()] };
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		let stale: Worker | undefined;
		try {
			try {
				manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
				{
					const waitForReply = Atomics.wait;
					using _loseReply = spyOn(Atomics, "wait").mockImplementationOnce((...args) => {
						Reflect.apply(waitForReply, Atomics, args);
						return "timed-out" as const;
					});
					using _defer = spyOn(Worker.prototype, "terminate").mockImplementationOnce(function (this: Worker) {
						stale = this;
					});
					manager.appendMessage(createAssistantMessage("second"));
				}
				expect(stale).toBeInstanceOf(Worker);
				await expect(manager.flush()).rejects.toThrow("timed out");
				expect(fs.existsSync(file)).toBe(false);
				expect(await peer.call(SESSION_LEASES_KIND, "probe", params)).toEqual([true]);

				manager.appendMessage({ role: "user", content: "third", timestamp: Date.now() });
				await manager.flush();
				expect(await peer.call(SESSION_LEASES_KIND, "probe", params)).toEqual([true]);
				const saved = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					expect(saved.getEntries()).toEqual(manager.getEntries());
				} finally {
					await saved.close();
				}
			} finally {
				await manager.close();
			}
			expect(await peer.call(SESSION_LEASES_KIND, "probe", params)).toEqual([false]);
		} finally {
			stale?.terminate();
		}
	}, 15_000);

	it("does not turn an explicit refusal after a timeout into an unlocked write", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-refused-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const file = dir.join("draft.jsonl");
		const release = storage.claimSession(id, file, { draftCwd: dir.path() })!;
		try {
			const params = { profile: getSessionsDir(), key: `session:${id}` };
			const publish = () => storage.writeTextSync(file, "not ours");
			const peer = await timeOutEnrollment(daemon, () => expect(publish).toThrow("timed out"));
			expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
			expect(publish).toThrow("Another writer holds");
			await peer.call(SESSION_LEASES_KIND, "release", params);
			expect(publish).toThrow("Another writer holds");
			expect(fs.existsSync(file)).toBe(false);
		} finally {
			release();
		}
	}, 15_000);

	it("exposes draft owners, refuses contention and fenced claims, and reclaims a crashed owner's lease", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-broker-");
		const id = "held with spaces/../x";
		const child = await owner(id, dir);
		try {
			expect(probeSessionLeases(["", "free", id])).toEqual({ held: [id], unknown: [] });
			expect(tryAcquireSessionLease(id)).toBeNull();
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", id, "free"], {
				env: process.env,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [id], unknown: [] });
			const client = await daemonClient();
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: getSessionsDir() },
			);
			try {
				expect(owners).toContainEqual({
					id,
					file: dir.join("draft.jsonl"),
					cwd: dir.path(),
					directories: [dir.path()],
				});
				expect(() => tryAcquireSessionLease("fenced")).toThrow();
				// The draft claim is a bare storage owner, not a movable SessionManager.
				// Its realm must receive the freeze and return that refusal over the control connection.
				await expect(client.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] })).rejects.toThrow(
					"uncooperative session holder",
				);
			} finally {
				await client.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
		await waitFor(() => isSessionLeaseHeld(id) === false, "crashed draft lease release");
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	it("releases a claim whose daemon died without asking it, while writes through it stay fenced", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
		await waitFor(() => {
			try {
				lease!.assertHeld();
				return false;
			} catch (error) {
				return error instanceof Error && error.message.includes("connection was lost");
			}
		}, "lease connection loss");
		// The daemon dropped the claim with the connection; a session close must not fail on it (#22618).
		lease!.release();
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);
});
