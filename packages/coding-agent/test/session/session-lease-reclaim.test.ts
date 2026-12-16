import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import {
	SessionManager,
	SessionMoveRefusedError,
	type SessionPersistenceNotice,
} from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	SessionLockError,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import type { DaemonClient } from "../../src/daemon/protocol";
import { daemonClient } from "../../src/daemon/client";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { openJournal } from "../fixtures/open-journal";
import { SYMLINKS_USABLE } from "../helpers/symlink-support";

async function expectPeerCanClaim(peer: DaemonClient, key: string, whileHeld?: () => Promise<void>) {
	const claim = { profile: getSessionsDir(), key };
	expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
	try {
		await whileHeld?.();
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", claim);
	}
}

async function restartWithForeignJournal(daemon: IsolatedDaemon, file: string, id: string) {
	const root = path.dirname(file);
	const foreign = SessionManager.create(root, root, new FileSessionStorage());
	const replacement = await openJournal(foreign, "theirs").finally(() => foreign.close());
	expect(replacement.id).not.toBe(id);
	const peer = await daemon.restart(() => fs.promises.rename(replacement.file, file));
	return { peer, replacement: replacement.original };
}

async function prepareMove(manager: SessionManager, root: string) {
	const source = await openJournal(manager);
	const artifacts = manager.getArtifactsDir();
	if (!artifacts) throw new Error("Missing source artifacts directory");
	await Bun.write(path.join(artifacts, "1.bash.log"), "tool output");
	const target = path.join(root, "target");
	await fs.promises.mkdir(target);
	return { ...source, artifacts, target };
}

function journal(content: string) {
	const { entries, malformedRecords } = parseSessionContent(content);
	expect(malformedRecords).toBe(0);
	const header = entries[0];
	if (header?.type !== "session") throw new Error("Missing session header");
	const turns = entries.flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
	);
	return { id: header.id, continuationOf: header.continuationOf, turns };
}

async function withPeerBeforeRetry(daemon: IsolatedDaemon, key: string, whileHeld: () => Promise<void>) {
	const child = launchClaimant(path.join(daemon.dir, "claimed"), key);
	try {
		await whileHeld();
	} finally {
		child.kill();
		await child.exited;
	}
}

async function expectLeaseLostOnAppend(manager: SessionManager, file: string, id: string, unchanged: string) {
	const notices: SessionPersistenceNotice[] = [];
	const errors: Error[] = [];
	manager.onPersistenceNotice(notice => notices.push(notice));
	manager.onPersistenceError(error => errors.push(error));
	manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
	manager.flushSync();

	const sibling = manager.getSessionFile();
	if (!sibling) throw new Error("Missing continuation journal");
	expect(errors).toEqual([]);
	expect(await Bun.file(file).text()).toBe(unchanged);
	expect(sibling).not.toBe(file);
	expect(path.dirname(sibling)).toBe(path.dirname(file));
	expect(manager.getSessionId()).not.toBe(id);
	expect(notices).toEqual([{ reason: "lease-lost", from: file, to: sibling }]);
	expect(journal(await Bun.file(sibling).text())).toEqual({
		id: manager.getSessionId(),
		continuationOf: id,
		turns: ["before", "after"],
	});
}

class GatedAtomicStorage extends FileSessionStorage {
	gate: Promise<void> | undefined;
	entered: PromiseWithResolvers<void> | undefined;

	override async writeLinesAtomic(...args: Parameters<FileSessionStorage["writeLinesAtomic"]>) {
		if (this.gate) {
			this.entered?.resolve();
			await this.gate;
		}
		return super.writeLinesAtomic(...args);
	}
}

const PEER_STORAGE_MODULE = new URL("../../src/session/session-storage.ts", import.meta.url).href;
const PEER_CLIENT_MODULE = new URL("../../src/daemon/client.ts", import.meta.url).href;
const PEER_KIND_MODULE = new URL("../../src/session/move-control.ts", import.meta.url).href;
const PEER_SCRIPT = `
import * as fs from "node:fs";
import { FileSessionStorage } from "${PEER_STORAGE_MODULE}";
import { daemonClient } from "${PEER_CLIENT_MODULE}";
import { SESSION_LEASES_KIND } from "${PEER_KIND_MODULE}";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
const [ready, key, pid, id, file, body, mode] = process.argv.slice(1);
try {
	if (pid) process.kill(Number(pid), "SIGKILL");
	const peer = await daemonClient();
	if (peer.welcome.daemon.pid === Number(pid)) throw new Error("Peer reconnected to the previous daemon");
	const granted = await peer.call(SESSION_LEASES_KIND, "claim", {
		profile: getSessionsDir(), key, session: id ? { id, file } : undefined
	});
	if (granted !== true) throw new Error("Peer claim refused");
	if (mode === "handoff") {
		fs.writeFileSync(file, body);
		await peer.call(SESSION_LEASES_KIND, "release", { profile: getSessionsDir(), key });
	} else if (id) new FileSessionStorage().writeTextSync(file, body);
	fs.writeFileSync(ready, "ready");
	setInterval(() => {}, 1000);
} catch (error) {
	fs.writeFileSync(ready + ".failed", error instanceof Error && error.stack ? error.stack : String(error));
	process.exit(1);
}
`;

type LeasePeer = Pick<Bun.Subprocess, "exited" | "kill">;

async function closePeerSession(child: LeasePeer | undefined, manager: SessionManager) {
	try {
		child?.kill();
		await child?.exited;
	} finally {
		await manager.close().catch(() => undefined);
	}
}

class PeerClaimStorage extends FileSessionStorage {
	armed = false;
	daemonPid = 0;
	peerId = "";
	peerBody = "";
	readyPath = "";
	child: LeasePeer | undefined;

	override writeLinesSync(...args: Parameters<FileSessionStorage["writeLinesSync"]>) {
		if (this.armed) {
			this.armed = false;
			this.child = launchPeer(this, args[0]);
		}
		return super.writeLinesSync(...args);
	}
}

class ReboundAppendStorage extends FileSessionStorage {
	armed = false;
	peerFile?: string;

	override hasSessionClaim(...args: Parameters<FileSessionStorage["hasSessionClaim"]>) {
		return this.peerFile && args[1] === this.peerFile ? false : super.hasSessionClaim(...args);
	}

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
		const writer = super.openWriter(...args);
		const appendSync = writer.appendSync?.bind(writer);
		const bindingGeneration = writer.bindingGeneration?.bind(writer);
		if (appendSync && bindingGeneration) {
			const before = bindingGeneration() ?? 0;
			writer.bindingGeneration = () => (this.peerFile === args[0] ? before + 1 : bindingGeneration());
			writer.appendSync = (line: string) => {
				const result = appendSync(line);
				if (this.armed) {
					this.armed = false;
					this.peerFile = args[0];
				}
				return result;
			};
		}
		return writer;
	}
}

async function replaceOpenJournal(daemon: IsolatedDaemon, storage: FileSessionStorage, file: string, original: string) {
	const replacement = original.replace("before", "bezore");
	expect(replacement).not.toBe(original);
	await daemon.restart(async () => {
		const staging = `${file}.staging`;
		await Bun.write(staging, replacement);
		await fs.promises.rename(staging, file);
	});
	await storage.openWriter(file, { managed: true }).close();
	return replacement;
}

function launchPeer(
	peer: { daemonPid: number; peerId: string; peerBody: string; readyPath: string },
	file: string,
): LeasePeer {
	const { daemonPid, peerId, peerBody, readyPath } = peer;
	if (daemonPid <= 0) throw new Error("Expected a running test daemon before takeover");
	return launchClaimant(readyPath, `session:${peerId}`, String(daemonPid), peerId, file, peerBody);
}

function launchClaimant(
	readyPath: string,
	key: string,
	...replacement: [] | [string, string, string, string] | [string, string, string, string, "handoff"]
): LeasePeer {
	const failure = readyPath + ".failed";
	const child = Bun.spawn([process.execPath, "-e", PEER_SCRIPT, readyPath, key, ...replacement], {
		env: process.env,
		stdout: "ignore",
		stderr: "inherit",
	});
	const deadline = performance.now() + (replacement[0] ? 20_000 : 10_000);
	const stamp = new Int32Array(new SharedArrayBuffer(4));
	while (!fs.existsSync(readyPath)) {
		if (fs.existsSync(failure)) throw new Error(fs.readFileSync(failure, "utf8"));
		if (child.exitCode !== null) throw new Error(`Peer exited before taking the lease: ${child.exitCode}`);
		if (performance.now() > deadline) {
			child.kill();
			throw new Error("Peer did not become ready");
		}
		Atomics.wait(stamp, 0, 0, 5);
	}
	return child;
}

class PeerGuardStorage extends FileSessionStorage {
	armed = false;
	peerId = "";
	peerBody = "";
	readyPath = "";
	child: LeasePeer | undefined;
	override async writeTextAtomic(...args: Parameters<FileSessionStorage["writeTextAtomic"]>) {
		const options = args[2];
		if (!this.armed || !options?.commitGuard) return super.writeTextAtomic(...args);
		const inner = options.stageGuard ?? options.commitGuard;
		const staged = () => {
			const allowed = inner();
			if (allowed && !this.child && fs.readdirSync(path.dirname(args[0])).some(name => name.endsWith(".tmp"))) {
				this.child = launchPeer(this, args[0]);
			}
			return allowed;
		};
		return super.writeTextAtomic(args[0], args[1], { ...options, stageGuard: staged });
	}

	daemonPid = 0;
}

class PeerOpenStorage extends FileSessionStorage {
	armed = false;
	daemonPid = 0;
	peerId = "";
	peerBody = "";
	readyPath = "";
	child: LeasePeer | undefined;

	override openWriter(...args: Parameters<FileSessionStorage["openWriter"]>) {
		if (this.armed) {
			this.armed = false;
			this.child = launchPeer(this, args[0]);
		}
		return super.openWriter(...args);
	}
}

describe("session leases after a daemon restart", () => {
	it.each(["append", "rewrite"])(
		"keeps the original journal and reclaims its lease on an uncontested %s",
		async operation => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-reclaim-");
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, entryId, original } = await openJournal(manager);
				const peer = await daemon.restart();
				if (operation === "rewrite") {
					const entry = manager.getEntry(entryId);
					if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
					entry.message.content = "revised";
					await manager.rewriteEntries();
				} else {
					manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
				}
				manager.flushSync();

				expect(manager.getSessionFile()).toBe(file);
				expect(manager.getSessionId()).toBe(id);
				expect(manager.getHeader()?.continuationOf).toBeUndefined();
				expect(storage.listFilesSync(dir.path(), "*.jsonl")).toEqual([file]);
				const saved = await Bun.file(file).text();
				if (operation === "append") expect(saved.startsWith(original)).toBe(true);
				expect(journal(saved)).toEqual({
					id,
					continuationOf: undefined,
					turns: operation === "append" ? ["before", "after"] : ["revised"],
				});
				const probe = { profile: getSessionsDir(), ids: [id] };
				expect(await peer.call(SESSION_LEASES_KIND, "probe", probe)).toEqual([true]);
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it("continues as lease-lost without touching a foreign journal swapped in during restart", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-replaced-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			const { file, id } = await openJournal(manager);
			const { replacement } = await restartWithForeignJournal(daemon, file, id);
			await expectLeaseLostOnAppend(manager, file, id, replacement);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("does not reclaim a replaced journal's session lease on pathless inspection", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-pathless-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id } = await openJournal(manager);
			expect(storage.sessionClaimRevalidated(id)).toBe(true);
			const { peer, replacement } = await restartWithForeignJournal(daemon, file, id);
			const held = storage.hasSessionClaim(id);
			expect(storage.sessionClaimRevalidated(id)).toBe(false);
			await expectPeerCanClaim(peer, `session:${id}`);
			expect(held).toBe(false);
			await expectLeaseLostOnAppend(manager, file, id, replacement);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it.each(["session", "publish"])(
		"continues the first append as lease-lost when a peer took only the %s lease",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-contended-");
			const root = await fs.promises.realpath(dir.path());
			const manager = SessionManager.create(root, root, new FileSessionStorage());
			try {
				const { file, id, original } = await openJournal(manager);
				const peer = await daemon.restart();
				const key = kind === "session" ? `session:${id}` : `publish:${file}`;
				const claim = { profile: getSessionsDir(), key };
				expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
				try {
					await expectLeaseLostOnAppend(manager, file, id, original);
				} finally {
					await peer.call(SESSION_LEASES_KIND, "release", claim);
				}
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it.each(["first", "second"])(
		"continues as lease-lost on publish contention when the %s manager appends after a local reopen",
		async appender => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-reopen-contended-");
			const root = await fs.promises.realpath(dir.path());
			const first = SessionManager.create(root, root, new FileSessionStorage());
			try {
				const { file, id, original } = await openJournal(first);
				const peer = await daemon.restart();
				const claim = { profile: getSessionsDir(), key: `publish:${file}` };
				expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
				try {
					const second = await SessionManager.open(file, root, new FileSessionStorage(), {
						suppressBreadcrumb: true,
					});
					try {
						expect(second.getSessionFile()).toBe(file);
						expect(second.getSessionId()).toBe(id);
						await expectLeaseLostOnAppend(appender === "first" ? first : second, file, id, original);
					} finally {
						await second.close();
					}
				} finally {
					await peer.call(SESSION_LEASES_KIND, "release", claim);
				}
			} finally {
				await first.close();
			}
		},
		30_000,
	);

	it("releases the idle writer's provisional publish lease when a local reopen loses the session", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-rollback-");
		const root = await fs.promises.realpath(dir.path());
		const first = SessionManager.create(root, root, new FileSessionStorage());
		try {
			const { file, id, original } = await openJournal(first);
			const peer = await daemon.restart();
			await expectPeerCanClaim(peer, `session:${id}`, async () => {
				const second = await SessionManager.open(file, root, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					await expectLeaseLostOnAppend(second, file, id, original);
					await expectPeerCanClaim(peer, `publish:${file}`);
				} finally {
					await second.close();
				}
			});
		} finally {
			await first.close();
		}
	}, 30_000);

	it("refuses a move without mutation when a peer holds only the source publish lease", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-contended-");
		const root = await fs.promises.realpath(dir.path());
		const manager = SessionManager.create(root, root, new FileSessionStorage());
		try {
			const { file, id, original, artifacts, target } = await prepareMove(manager, root);
			const originalArtifacts = await fs.promises.readdir(artifacts);
			const peer = await daemon.restart();
			await expectPeerCanClaim(peer, `publish:${file}`, async () => {
				await expect(manager.moveTo(target, target)).rejects.toBeInstanceOf(SessionMoveRefusedError);
				expect(manager.getCwd()).toBe(root);
				expect(manager.getSessionFile()).toBe(file);
				expect(await Bun.file(file).text()).toBe(original);
				expect(await fs.promises.readdir(artifacts)).toEqual(originalArtifacts);
				expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("tool output");
				expect(await fs.promises.readdir(target)).toEqual([]);

				await expectLeaseLostOnAppend(manager, file, id, original);
			});
		} finally {
			await manager.close();
		}
	}, 30_000);

	it.each(["replacement", "in-place edit", "cwd-only move"])(
		"refuses to rebase a peer %s onto stale history on the first move after restart",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-move-revised-");
			const root = await fs.promises.realpath(dir.path());
			const manager = SessionManager.create(root, root, new FileSessionStorage());
			const { file, id, original, artifacts, target } = await prepareMove(manager, root);
			const edited = original.replace("before", "after!");
			try {
				expect(edited).not.toBe(original);
				expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(original));
				const peer = await daemon.restart();
				await expectPeerCanClaim(peer, `session:${id}`, async () => {
					if (kind === "replacement") new FileSessionStorage().writeTextSync(file, edited);
					else await fs.promises.writeFile(file, edited);
				});
				const destination = kind === "cwd-only move" ? root : target;
				await expect(manager.moveTo(target, destination)).rejects.toBeInstanceOf(SessionMoveRefusedError);
				expect(manager.getCwd()).toBe(root);
				expect(manager.getSessionFile()).toBe(file);
				expect(await fs.promises.readdir(target)).toEqual([]);
				expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("tool output");
			} finally {
				await manager.close();
			}
			expect(await Bun.file(file).text()).toBe(edited);
		},
		30_000,
	);

	it.each(["no peer", "unchanged bytes", "released publication"])(
		"moves the journal and artifacts after reclaiming an uncontested source (%s)",
		async handoff => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-move-");
			const root = await fs.promises.realpath(dir.path());
			const manager = SessionManager.create(root, root, new FileSessionStorage());
			const { file, id, artifacts, target } = await prepareMove(manager, root);
			const moved = path.join(target, path.basename(file));
			try {
				await manager.setSessionName("Renamed before restart", "user");
				const peer = await daemon.restart();
				if (handoff === "unchanged bytes") {
					await expectPeerCanClaim(peer, `session:${id}`, async () => {
						await fs.promises.writeFile(file, await fs.promises.readFile(file));
					});
				} else if (handoff === "released publication") {
					await expectPeerCanClaim(peer, `publish:${file}`, async () => {
						await expect(manager.moveTo(target, target)).rejects.toBeInstanceOf(SessionMoveRefusedError);
					});
				}
				await manager.moveTo(target, target);
				expect(manager.getCwd()).toBe(target);
				expect(manager.getSessionFile()).toBe(moved);
				expect(await Bun.file(file).exists()).toBe(false);
				expect(journal(await Bun.file(moved).text())).toEqual({ id, continuationOf: undefined, turns: ["before"] });
				expect(manager.getSessionName()).toBe("Renamed before restart");
				const movedArtifact = path.join(target, path.basename(artifacts), "1.bash.log");
				expect(await Bun.file(movedArtifact).text()).toBe("tool output");
				expect(await Bun.file(path.join(artifacts, "1.bash.log")).exists()).toBe(false);
				manager.appendMessage({ role: "user", content: "after move", timestamp: 2 });
				await manager.flush();
			} finally {
				await manager.close();
			}
			expect(await Bun.file(file).exists()).toBe(false);
			expect(journal(await Bun.file(moved).text())).toEqual({
				id,
				continuationOf: undefined,
				turns: ["before", "after move"],
			});
		},
		30_000,
	);

	it("does not reclaim a lost session lease when inspecting journal ownership", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-inspect-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id } = await openJournal(manager);
			const peer = await daemon.restart();
			expect(storage.isSessionOwnedElsewhere(file)).toBe(false);

			const claim = { profile: getSessionsDir(), key: `session:${id}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
			await peer.call(SESSION_LEASES_KIND, "release", claim);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("keeps a usable writer after offline enrollment is refused during a move", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-offline-move-");
		const root = await fs.promises.realpath(dir.path());
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(root, root, storage);
		let peer: LeasePeer | undefined;
		try {
			const { file, id, original, target } = await prepareMove(manager, root);
			const update = storage.updateSessionOwner.bind(storage);
			const handoff = spyOn(storage, "updateSessionOwner").mockImplementationOnce((...args) => {
				update(...args);
				peer = launchClaimant(path.join(daemon.dir, "claimed"), `session:${id}`);
			});
			try {
				await expect(manager.moveTo(target, target)).rejects.toBeInstanceOf(SessionMoveRefusedError);
				expect(peer).toBeDefined();
				expect(manager.getSessionFile()).toBe(file);
				expect(await fs.promises.readdir(target)).toEqual([]);
				expect(() => storage.writeTextSync(file, "unowned")).toThrow();
				expect(await Bun.file(file).text()).toBe(original);
			} finally {
				handoff.mockRestore();
			}
			manager.appendMessage({ role: "user", content: "later", timestamp: 2 });
			await manager.flush();
			const sibling = manager.getSessionFile();
			if (!sibling) throw new Error("Missing continuation journal");
			expect(journal(await Bun.file(sibling).text())).toMatchObject({
				continuationOf: id,
				turns: ["before", "later"],
			});
			expect(await Bun.file(file).text()).toBe(original);
		} finally {
			peer?.kill();
			await peer?.exited;
			await manager.close();
		}
	}, 30_000);

	it("never treats a refused offline enrollment as ownership on retry", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-refused-enrollment-");
		const file = dir.join("session.jsonl");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const release = storage.claimSession(id, file);
		if (!release) throw new Error("Could not claim offline journal");
		try {
			await withPeerBeforeRetry(daemon, "session:" + id, async () => {
				await waitFor(() => !storage.hasSessionClaim(id, file), "offline enrollment refused");
				expect(storage.hasSessionClaim(id, file)).toBe(false);
				expect(storage.hasSessionClaim(id)).toBe(false);
				expect(storage.sessionClaimRevalidated(id)).toBe(false);
				expect(probeSessionLeases([id]).held).toContain(id);
			});
			await waitFor(() => !probeSessionLeases([id]).held.includes(id), "peer release");
			expect(probeSessionLeases([id]).held).not.toContain(id);
		} finally {
			release();
		}
	}, 30_000);

	it("returns null to a second claim when a peer holds the key an offline lease enrolls for", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-offline-contention-");
		const file = dir.join("session.jsonl");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const release = storage.claimSession(id, file);
		if (!release) throw new Error("Could not claim offline journal");
		try {
			await withPeerBeforeRetry(daemon, "session:" + id, async () => {
				// The first repeat enrolls the offline lease and the broker refuses it.
				expect(storage.claimSession(id, file)).toBeNull();
				// The refusal is recorded now, so a further repeat is refused without throwing.
				expect(storage.claimSession(id, file)).toBeNull();
				expect(storage.hasSessionClaim(id, file)).toBe(false);
				expect(storage.hasSessionClaim(id)).toBe(false);
				expect(storage.sessionClaimRevalidated(id)).toBe(false);
				expect(() => storage.updateSessionOwner(id, file, { draftCwd: dir.path(), draftDirectories: [] })).toThrow(
					`Another writer holds session:${id}`,
				);
				expect(probeSessionLeases([id]).held).toContain(id);
			});
			await waitFor(() => !probeSessionLeases([id]).held.includes(id), "peer release");
			expect(storage.claimSession(id, file)).toBeNull();
			expect(probeSessionLeases([id]).held).not.toContain(id);
		} finally {
			release();
		}
		const reacquired = storage.claimSession(id, file);
		expect(reacquired).not.toBeNull();
		try {
			expect(storage.hasSessionClaim(id, file)).toBe(true);
			expect(probeSessionLeases([id]).held).toContain(id);
		} finally {
			reacquired?.();
		}
		expect(probeSessionLeases([id]).held).not.toContain(id);
	}, 30_000);

	it("publishes a fresh continuation without unblocking a refused offline journal", async () => {
		using dir = TempDir.createSync("omp-offline-handoff-");
		const storage = new FileSessionStorage();
		const seed = SessionManager.create(dir.path(), dir.path(), storage);
		const { file, id, original } = await openJournal(seed);
		await seed.close();
		await using daemon = await IsolatedDaemon.create();
		const release = storage.claimSession(id, file, { managed: true });
		if (!release) throw new Error("Expected offline ownership");
		try {
			await withPeerBeforeRetry(daemon, "session:" + id, async () => {
				const reader = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					reader.appendMessage({ role: "user", content: "after", timestamp: 2 });
					await reader.flush();
					const sibling = reader.getSessionFile();
					if (!sibling) throw new Error("Expected a continuation");
					expect(sibling).not.toBe(file);
					expect(journal(await Bun.file(sibling).text())).toMatchObject({
						continuationOf: id,
						turns: ["before", "after"],
					});
					expect(() => storage.writeTextSync(file, "unowned")).toThrow();
					expect(await Bun.file(file).text()).toBe(original);
				} finally {
					await reader.close();
				}
			});
		} finally {
			release();
		}
	}, 30_000);

	it.skipIf(!SYMLINKS_USABLE)(
		"fences the relocated target of a refused offline publish lease",
		async () => {
			await using daemon = await IsolatedDaemon.create();
			using dir = TempDir.createSync("omp-offline-publish-");
			const storage = new FileSessionStorage();
			const file = dir.join("live.jsonl");
			const target = dir.join("relocated.jsonl");
			fs.writeFileSync(file, "retained");
			const writer = storage.openWriter(file, { managed: true });
			try {
				await withPeerBeforeRetry(daemon, `publish:${file}`, async () => {
					fs.renameSync(file, target);
					fs.symlinkSync(target, file, "file");
					const sibling = dir.join("sibling.jsonl");
					storage.writeTextSync(sibling, "independent");
					expect(() => storage.writeTextSync(file, "unowned")).toThrow();
					expect(await Bun.file(target).text()).toBe("retained");
					expect(await Bun.file(sibling).text()).toBe("independent");
				});
			} finally {
				await writer.close();
			}
		},
		30_000,
	);

	it("does not enroll an offline reservation when probing an unrelated session", async () => {
		await using daemon = await IsolatedDaemon.create();
		const id = Bun.randomUUIDv7();
		const reservation = tryAcquireSessionLease(id);
		if (!reservation) throw new Error("Could not reserve offline session");
		try {
			const otherId = Bun.randomUUIDv7();
			await withPeerBeforeRetry(daemon, "session:" + otherId, async () => {
				expect(probeSessionLeases([otherId]).held).toContain(otherId);
				const witness = launchClaimant(path.join(daemon.dir, "witness"), "session:" + id);
				witness.kill();
				await witness.exited;
			});
		} finally {
			reservation.release();
		}
	}, 30_000);

	it("retains the append rejected by a move fence and persists every turn once after thaw", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-fenced-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			const { file, id, original } = await openJournal(manager);
			const peer = await daemon.restart();
			const { token } = await peer.call<{ token: string }>(SESSION_LEASES_KIND, "beginMove", {
				profile: getSessionsDir(),
			});
			try {
				const entryId = manager.appendMessage({ role: "user", content: "during", timestamp: 2 });
				expect(manager.getEntry(entryId)).toMatchObject({ type: "message", message: { content: "during" } });
				expect(await Bun.file(file).text()).toBe(original);
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token });
			}

			manager.appendMessage({ role: "user", content: "after", timestamp: 3 });
			manager.flushSync();
			expect(manager.getSessionFile()).toBe(file);
			expect(journal(await Bun.file(file).text())).toEqual({
				id,
				continuationOf: undefined,
				turns: ["before", "during", "after"],
			});
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("lets a second local manager reclaim the journal and holds it until both managers close", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-shared-");
		const first = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const id = first.getSessionId();
		try {
			const { file } = await openJournal(first);
			const peer = await daemon.restart();
			const storage = new FileSessionStorage();
			expect(storage.isSessionOwnedElsewhere(file)).toBe(false);
			const second = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
			try {
				second.appendMessage({ role: "user", content: "second manager", timestamp: 2 });
				second.flushSync();
				expect(second.getSessionFile()).toBe(file);
				expect(second.getSessionId()).toBe(id);
			} finally {
				await second.close();
			}
			const probe = { profile: getSessionsDir(), ids: [id] };
			expect(await peer.call(SESSION_LEASES_KIND, "probe", probe)).toEqual([true]);
			first.appendMessage({ role: "user", content: "first manager", timestamp: 3 });
			first.flushSync();
			expect(first.getSessionFile()).toBe(file);
			expect(journal(await Bun.file(file).text())).toEqual({
				id,
				continuationOf: undefined,
				turns: ["before", "second manager", "first manager"],
			});
		} finally {
			await first.close();
		}
		expect(probeSessionLeases([id])).toEqual({ held: [], unknown: [] });
	}, 30_000);

	it.each(["title", "entry"])(
		"keeps a queued %s edit with an immediate append after reclaim",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-queued-edit-");
			const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			try {
				const { file, id, entryId } = await openJournal(manager);
				await manager.rewriteEntries();
				await daemon.restart();
				const entry = manager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
				if (kind === "entry") entry.message.content = "revised";
				const saving =
					kind === "entry" ? manager.rewriteEntries() : manager.setSessionName("Revised title", "user");
				manager.appendMessage({ role: "user", content: "local", timestamp: 2 });
				await saving;
				await manager.flush();
				expect(manager.getSessionFile()).toBe(file);
				const body = await Bun.file(file).text();
				expect(journal(body)).toEqual({
					id,
					continuationOf: undefined,
					turns: [kind === "entry" ? "revised" : "before", "local"],
				});
				if (kind === "title") expect(parseSessionContent(body).titleSlot?.title).toBe("Revised title");
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it.each(["same entry", "different entry", "incomplete tail"])(
		"reconciles an in-place peer edit before appending on a retained writer after restart (%s)",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-retained-writer-");
			const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			const { file, id, entryId, original } = await openJournal(manager);
			const edited = original.replace("before", "after!");
			const otherId = (entryId[0] === "a" ? "b" : "a") + entryId.slice(1);
			let peerBody = edited;
			if (kind === "different entry") peerBody = edited.replace(`"id":"${entryId}"`, `"id":"${otherId}"`);
			if (kind === "incomplete tail") peerBody = `${original}{"type":"message"`;
			try {
				const peer = await daemon.restart();
				await expectPeerCanClaim(peer, `session:${id}`, () => fs.promises.writeFile(file, peerBody));
				manager.appendMessage({ role: "user", content: "local", timestamp: 2 });
				manager.flushSync();
				if (kind !== "same entry") expect(await Bun.file(file).text()).toBe(peerBody);
				await manager.rewriteEntries();
			} finally {
				await manager.close();
			}
			const saved = manager.getSessionFile()!;
			if (kind === "same entry") {
				expect(saved).toBe(file);
				expect(journal(await Bun.file(file).text())).toEqual({
					id,
					continuationOf: undefined,
					turns: ["after!", "local"],
				});
			} else {
				expect(await Bun.file(file).text()).toBe(peerBody);
				expect(journal(await Bun.file(saved).text())).toMatchObject({
					continuationOf: id,
					turns: ["before", "local"],
				});
			}
		},
		30_000,
	);

	it("reclaims the publish lease before appending through an already-open managed writer", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-publish-reclaim-");
		const file = dir.join("session.jsonl");
		const writer = new FileSessionStorage().openWriter(file, { managed: true });
		try {
			await writer.append("before\n");
			const peer = await daemon.restart();
			await writer.append("after\n");
			const claim = { profile: getSessionsDir(), key: `publish:${file}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(false);
			await writer.flush();
			expect(await Bun.file(file).text()).toBe("before\nafter\n");
		} finally {
			await writer.close();
		}
	}, 30_000);

	it("rejects a managed writer append while a peer holds only the publish lease", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-writer-contended-");
		const file = dir.join("session.jsonl");
		const writer = new FileSessionStorage().openWriter(file, { managed: true });
		try {
			await writer.append("before\n");
			const peer = await daemon.restart();
			const claim = { profile: getSessionsDir(), key: `publish:${file}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
			try {
				expect(() => writer.appendSync!("blocked\n")).toThrow();
				expect(await Bun.file(file).text()).toBe("before\n");
			} finally {
				await peer.call(SESSION_LEASES_KIND, "release", claim);
			}
		} finally {
			await writer.close().catch(() => undefined);
		}
	}, 30_000);

	it("fails closed through a stale managed writer after a foreign journal replacement", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-writer-foreign-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id } = await openJournal(manager);
			const stale = storage.openWriter(file, { managed: true });
			try {
				const { peer, replacement } = await restartWithForeignJournal(daemon, file, id);
				// Direct append first: the descriptor must fail closed before any
				// session-level recovery gets a chance to quarantine the binding.
				expect(() => stale.appendSync!("corrupt\n")).toThrow();
				expect(await Bun.file(file).text()).toBe(replacement);
				expect(storage.hasSessionClaim(id, file)).toBe(false);
				expect(() => stale.appendSync!("corrupt-again\n")).toThrow();
				expect(await Bun.file(file).text()).toBe(replacement);
				await expectPeerCanClaim(peer, `publish:${file}`);
			} finally {
				await stale.close().catch(() => undefined);
			}
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("fences a stale writer after a refused recovery without revoking the new publisher", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-writer-rebound-refused-");
		const storage = new FileSessionStorage();
		const file = dir.join("session.jsonl");
		const id = Bun.randomUUIDv7();
		const original = `${JSON.stringify({ type: "session", id })}\n`;
		await Bun.write(file, original);
		const release = storage.claimSession(id, file, { managed: true });
		if (!release) throw new Error("Missing session claim");
		try {
			const stale = storage.openWriter(file, { managed: true });
			try {
				const peer = await daemon.restart();
				await expectPeerCanClaim(peer, `session:${id}`, async () => {
					// The pathname and inode still match, but only the publication was recovered.
					const current = storage.openWriter(file, { managed: true });
					try {
						expect(storage.hasSessionClaim(id, file)).toBe(false);
						expect(() => stale.appendSync!("corrupt\n")).toThrow();
						expect(await Bun.file(file).text()).toBe(original);
						const publish = { profile: getSessionsDir(), key: `publish:${file}` };
						expect(await peer.call(SESSION_LEASES_KIND, "claim", publish)).toBe(false);
					} finally {
						await current.close();
					}
					await expectPeerCanClaim(peer, `publish:${file}`);
				});
				expect(storage.hasSessionClaim(id, file)).toBe(true);
			} finally {
				await stale.close().catch(() => undefined);
			}
		} finally {
			release();
		}
	}, 30_000);

	it("fails closed through the first writer after a second writer rebinds the publish lease", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-writer-generation-");
		const file = dir.join("session.jsonl");
		const storage = new FileSessionStorage();
		const first = storage.openWriter(file, { managed: true });
		try {
			await first.append("before\n");
			const peer = await daemon.restart(async () => {
				const staging = dir.join("staging.jsonl");
				await Bun.write(staging, "foreign\n");
				await fs.promises.rename(staging, file);
			});
			void peer;
			const second = storage.openWriter(file, { managed: true });
			try {
				// The second writer rebinds the shared publish binding; the first
				// writer must still notice the binding changed under its descriptor.
				expect(() => first.appendSync!("corrupt\n")).toThrow();
				expect(await Bun.file(file).text()).toBe("foreign\n");
			} finally {
				await second.close().catch(() => undefined);
			}
		} finally {
			await first.close().catch(() => undefined);
		}
	}, 30_000);

	it("reclaims an empty journal still awaiting its first header", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-empty-reclaim-");
		const file = dir.join("empty.jsonl");
		await Bun.write(file, "");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const release = storage.claimSession(id, file);
		if (!release) throw new Error("Could not claim the empty file");
		try {
			const peer = await daemon.restart();
			expect(storage.hasSessionClaim(id, file)).toBe(true);
			expect(await peer.call(SESSION_LEASES_KIND, "probe", { profile: getSessionsDir(), ids: [id] })).toEqual([
				true,
			]);
		} finally {
			release();
		}
	}, 30_000);

	it("claims a confirmed empty file on a first claim", async () => {
		using dir = TempDir.createSync("omp-empty-claim-");
		const file = dir.join("empty.jsonl");
		await Bun.write(file, "");
		const storage = new FileSessionStorage();
		const release = storage.claimSession(Bun.randomUUIDv7(), file);
		expect(release).not.toBeNull();
		release?.();
	}, 30_000);

	it.each(["clone", "switch rollback"])(
		"retains the journal baseline through %s",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-rebound-snapshot-");
			const storage = new FileSessionStorage();
			const owner = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, original, entryId, id } = await openJournal(owner);
				const manager = kind === "clone" ? owner.cloneCurrentSession() : owner;
				const snapshot = manager.captureState();
				if (kind === "switch rollback") await manager.setSessionFile(await emptyJournal(dir));
				const peer = await replaceOpenJournal(daemon, storage, file, original);
				if (kind === "switch rollback") manager.restoreState(snapshot);
				const entry = manager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing turn");
				entry.message.content = "local revision";
				await manager.rewriteEntries();
				await manager.close();
				expect(await Bun.file(file).text()).toBe(peer);
				const saved = manager.getSessionFile();
				if (!saved) throw new Error("Missing continuation");
				expect(journal(await Bun.file(saved).text())).toMatchObject({
					continuationOf: id,
					turns: ["local revision"],
				});
			} finally {
				await owner.close();
			}
		},
		30_000,
	);

	it.each(["loaded replacement", "in-place rename"])(
		"protects a peer's %s on the first rewrite",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-rebind-baseline-");
			const storage = new FileSessionStorage();
			const owner = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, original, entryId } = await openJournal(owner);
				const loaded = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					const editing = kind === "loaded replacement" ? loaded : owner;
					if (kind === "loaded replacement") {
						await replaceOpenJournal(daemon, storage, file, original);
					} else {
						await daemon.restart();
						await loaded.setSessionName("Peer rename", "user");
						expect(parseSessionContent(await Bun.file(file).text()).titleSlot?.title).toBe("Peer rename");
					}
					const peer = await Bun.file(file).text();
					const entry = editing.getEntry(entryId);
					if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing turn");
					entry.message.content = "local edit";
					await editing.rewriteEntries();
					await editing.close();
					expect(await Bun.file(file).text()).toBe(peer);
					const sibling = editing.getSessionFile();
					if (!sibling) throw new Error("Missing continuation");
					expect(journal(await Bun.file(sibling).text())).toMatchObject({
						continuationOf: id,
						turns: ["local edit"],
					});
				} finally {
					await loaded.close();
				}
			} finally {
				await owner.close();
			}
		},
		30_000,
	);

	it("protects a same-size peer edit before the first claim on a streamed journal", async () => {
		using dir = TempDir.createSync("omp-streamed-first-claim-");
		const writer = SessionManager.create(dir.path(), dir.path());
		const { file, id, original, entryId } = await openJournal(writer);
		await writer.close();
		const padding = (" ".repeat(1024 * 1024) + "\n").repeat(8);
		await fs.promises.appendFile(file, padding);
		await fs.promises.utimes(file, 1, 1);
		const local = await SessionManager.open(file, dir.path(), new FileSessionStorage(), { suppressBreadcrumb: true });
		try {
			await fs.promises.writeFile(file, original.replace("before", "after!") + padding);
			await fs.promises.utimes(file, 1, 1);
			const entry = local.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "local revision";
			await local.rewriteEntries();
			await local.flush();
			expect(journal(await Bun.file(file).text()).turns).toEqual(["after!"]);
			expect(journal(await Bun.file(local.getSessionFile()!).text())).toMatchObject({
				continuationOf: id,
				turns: ["local revision"],
			});
		} finally {
			await local.close();
		}
	});

	it.each(["rewrite", "title", "authoritative", "unchanged"])(
		"checks retained bytes when the journal timestamp is restored before a rebound %s",
		async operation => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-rebound-preserved-time-");
			const owner = SessionManager.create(dir.path(), dir.path());
			const { file, id, original, entryId } = await openJournal(owner);
			await fs.promises.utimes(file, 1, 1);
			const local = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			const changed = operation !== "unchanged";
			const peerBody = changed ? original.replace("before", "after!") : original;
			try {
				const peer = await daemon.restart();
				await expectPeerCanClaim(peer, `session:${id}`, async () => {
					await fs.promises.writeFile(file, peerBody);
					await fs.promises.utimes(file, 1, 1);
				});
				if (operation === "title") await local.setSessionName("Local rename", "user");
				else {
					const entry = local.getEntry(entryId);
					if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
					entry.message.content = "local revision";
					if (operation === "authoritative") await local.recoverPersistenceFromCurrentState();
					else await local.rewriteEntries();
				}
				await local.flush();
				if (changed) expect(await Bun.file(file).text()).toBe(peerBody);
				else expect(local.getSessionFile()).toBe(file);
				const saved = await Bun.file(local.getSessionFile()!).text();
				expect(journal(saved)).toMatchObject({
					continuationOf: changed ? id : undefined,
					turns: [operation === "title" ? "before" : "local revision"],
				});
				if (operation === "title") expect(parseSessionContent(saved).titleSlot?.title).toBe("Local rename");
			} finally {
				await local.close();
				await owner.close();
			}
		},
		30_000,
	);

	it.each(["rewrite", "authoritative"])(
		"preserves equal-size peer edits on a rebound %s",
		async operation => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-rebound-rewrite-");
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, original, entryId } = await openJournal(manager);
				const peer = await replaceOpenJournal(daemon, storage, file, original);
				const entry = manager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing turn");
				entry.message.content = "local edit";
				if (operation === "rewrite") await manager.rewriteEntries();
				else await manager.recoverPersistenceFromCurrentState();
				await manager.flush();
				expect(await Bun.file(file).text()).toBe(peer);
				const sibling = manager.getSessionFile();
				if (!sibling) throw new Error("Missing continuation");
				expect(journal(await Bun.file(sibling).text())).toMatchObject({
					continuationOf: id,
					turns: ["local edit"],
				});
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it.each([
		{ revision: "revised", extend: false },
		{ revision: "after!", extend: false },
		{ revision: "edited", extend: false },
		{ revision: "revised", extend: true },
	])(
		"recovers the first manager after a second manager rewrites the journal to $revision (append: $extend)",
		async ({ revision, extend }) => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-two-managers-");
			const storage = new FileSessionStorage();
			const first = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, entryId } = await openJournal(first);
				if (revision === "edited") await first.rewriteEntries();
				const second = await SessionManager.open(file, dir.path(), new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				try {
					await daemon.restart();
					const entry = second.getEntry(entryId);
					if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
					entry.message.content = revision;
					await second.rewriteEntries();
					if (extend) second.appendMessage({ role: "user", content: "from second", timestamp: 2 });
					second.flushSync();

					first.appendMessage({ role: "user", content: "from first", timestamp: 3 });
					first.flushSync();
					expect(first.getSessionFile()).toBe(file);
					const saved = journal(await Bun.file(file).text());
					expect(saved.turns).toContain(revision);
					expect(saved.turns).toContain("from first");
					await first.rewriteEntries();
					expect(journal(await Bun.file(file).text()).turns).toEqual(
						extend ? [revision, "from second", "from first"] : [revision, "from first"],
					);
				} finally {
					await second.close();
				}
			} finally {
				await first.close();
			}
		},
		30_000,
	);

	it.each(["title change", "failed readback"])(
		"preserves a same-size replacement across a %s",
		async operation => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-replaced-fallback-");
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, original } = await openJournal(manager);
				const peer = await replaceOpenJournal(daemon, storage, file, original);
				if (operation === "title change") {
					await manager.setSessionName("Local rename", "user");
				} else {
					spyOn(storage, "readTextSync").mockImplementationOnce(() => {
						throw new Error("Could not read replacement");
					});
					manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
				}
				await manager.rewriteEntries();
				await manager.flush();
				expect(await Bun.file(file).text()).toBe(peer);
				const sibling = manager.getSessionFile();
				if (!sibling) throw new Error("Missing continuation");
				const saved = await Bun.file(sibling).text();
				expect(journal(saved).continuationOf).toBe(id);
				if (operation === "title change") expect(parseSessionContent(saved).titleSlot?.title).toBe("Local rename");
				else expect(journal(saved).turns).toEqual(["before", "after"]);
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it("keeps a peer journal separate if a rebound rewrite cannot read the retained history", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-unreadable-history-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, original } = await openJournal(manager);
			const peer = await daemon.restart();
			await expectPeerCanClaim(peer, `session:${id}`, async () => {
				await fs.promises.utimes(file, 1, 1);
			});
			spyOn(storage, "readTextSync").mockImplementationOnce(() => {
				throw new Error("Cannot read retained history");
			});
			await manager.rewriteEntries();
			await manager.flush();
			expect(await Bun.file(file).text()).toBe(original);
			expect(journal(await Bun.file(manager.getSessionFile()!).text())).toMatchObject({
				continuationOf: id,
				turns: ["before"],
			});
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("continues separately when the replacement has a different history", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-diverged-history-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, original, entryId } = await openJournal(manager);
			const divergent = original.replace(`"id":"${entryId}"`, `"id":"${Bun.randomUUIDv7()}"`);
			expect(divergent).not.toBe(original);
			const peer = await replaceOpenJournal(daemon, storage, file, divergent);
			manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
			await manager.rewriteEntries();
			expect(await Bun.file(file).text()).toBe(peer);
			const sibling = manager.getSessionFile();
			if (!sibling) throw new Error("Missing continuation");
			expect(journal(await Bun.file(sibling).text())).toMatchObject({
				continuationOf: id,
				turns: ["before", "after"],
			});
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("refuses recovery against a copy at the wrong path and still recovers the owner path", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-wrongpath-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id } = await openJournal(manager);
			const peer = await daemon.restart();
			const copy = dir.join("copy.jsonl");
			await fs.promises.copyFile(file, copy);
			expect(storage.hasSessionClaim(id, copy)).toBe(false);
			await expectPeerCanClaim(peer, `session:${id}`);
			expect(storage.hasSessionClaim(id, file)).toBe(true);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("does not mark a rewrite current when ownership is lost while it stages", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-staged-refusal-");
		const storage = new GatedAtomicStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const gate = Promise.withResolvers<void>();
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "revised";

			storage.gate = gate.promise;
			storage.entered = Promise.withResolvers<void>();
			const rewriting = manager.rewriteEntries();
			await Promise.race([
				storage.entered.promise,
				rewriting.then(() => {
					throw new Error("Expected staged write");
				}),
			]);
			const peer = await daemon.restart();
			expect(
				await peer.call(SESSION_LEASES_KIND, "claim", { profile: getSessionsDir(), key: `session:${id}` }),
			).toBe(true);
			gate.resolve();
			await rewriting;

			storage.gate = undefined;
			manager.flushSync();
			const files = storage.listFilesSync(dir.path(), "*.jsonl");
			const texts = await Promise.all(files.map(f => Bun.file(f).text()));
			// The refused rewrite must not be acknowledged as durable: the next
			// flush continues lease-lost with the revised entry intact, and the
			// peer-owned original file still holds the pre-rewrite entry.
			expect(texts.some(t => t.includes("revised"))).toBe(true);
			expect(await Bun.file(file).text()).toContain("before");
		} finally {
			gate.resolve();
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it.skipIf(!SYMLINKS_USABLE)(
		"loads the completed rewrite when switching through a journal symlink",
		async () => {
			await using _daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-switch-alias-");
			const storage = new GatedAtomicStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			const gate = Promise.withResolvers<void>();
			try {
				const { file, entryId } = await openJournal(manager);
				const alias = dir.join("alias.jsonl");
				await fs.promises.symlink(file, alias, "file");
				const entry = manager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
				entry.message.content = "edited";
				storage.gate = gate.promise;
				storage.entered = Promise.withResolvers<void>();
				const rewriting = manager.rewriteEntries();
				await storage.entered.promise;
				storage.readText = async target => fs.readFileSync(target, "utf8");
				const switching = manager.setSessionFile(alias);
				gate.resolve();
				await Promise.all([rewriting, switching]);
				expect(journal(await Bun.file(file).text()).turns).toEqual(["edited"]);
				expect(manager.getEntry(entryId)).toMatchObject({ message: { content: "edited" } });
			} finally {
				gate.resolve();
				await manager.close();
			}
		},
		30_000,
	);

	async function emptyJournal(dir: TempDir) {
		const target = SessionManager.create(dir.path(), dir.path());
		try {
			await target.ensureOnDisk();
			const file = target.getSessionFile();
			if (!file) throw new Error("Missing adoption target");
			return file;
		} finally {
			await target.close();
		}
	}

	it.each(["newSession", "adopted session", "target load", "partial branch"] as const)(
		"persists a rewrite refused during the %s switch",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-switch-drain-refused-");
			const storage = new GatedAtomicStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			const gate = Promise.withResolvers<void>();
			const releaseRead = Promise.withResolvers<void>();
			try {
				const { file, id, entryId } = await openJournal(manager);
				const adopted = kind === "adopted session" || kind === "target load" ? await emptyJournal(dir) : undefined;
				let switching: Promise<void | string | undefined> | undefined;
				if (kind === "target load" && adopted) {
					const reading = Promise.withResolvers<void>();
					const read = storage.readText.bind(storage);
					spyOn(storage, "readText").mockImplementation(async target => {
						if (target === adopted) {
							reading.resolve();
							await releaseRead.promise;
						}
						return read(target);
					});
					switching = manager.setSessionFile(adopted);
					await reading.promise;
				}
				const editId = manager.appendMessage({ role: "user", content: "second turn", timestamp: 2 });
				const original = await Bun.file(file).text();
				const entry = manager.getEntry(editId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
				entry.message.content = "revised during drain";
				storage.gate = gate.promise;
				storage.entered = Promise.withResolvers<void>();
				const rewriting = manager.rewriteEntries();
				await storage.entered.promise;
				const peer = await daemon.restart();
				await expectPeerCanClaim(peer, `session:${id}`, async () => {
					if (kind === "newSession") switching = manager.newSession();
					if (kind === "adopted session" && adopted) switching = manager.setSessionFile(adopted);
					gate.resolve();
					await rewriting;
					releaseRead.resolve();
					if (kind === "partial branch") manager.createBranchedSession(entryId, { trigger: "rewind" });
					await switching;
					expect(await Bun.file(file).text()).toBe(original);
					const texts = await Promise.all(
						storage.listFilesSync(dir.path(), "*.jsonl").map(f => Bun.file(f).text()),
					);
					expect(
						texts
							.map(journal)
							.filter(j => j.continuationOf === id)
							.map(j => j.turns),
					).toEqual([["before", "revised during drain"]]);
					const active = manager.getSessionFile();
					if (!active) throw new Error("Missing successor journal");
					expect(active).not.toBe(file);
					if (adopted) expect(active).toBe(adopted);
					expect(journal(await Bun.file(active).text()).turns).toEqual(
						kind === "partial branch" ? ["before"] : [],
					);
				});
			} finally {
				gate.resolve();
				releaseRead.resolve();
				await manager.close().catch(() => undefined);
			}
		},
		30_000,
	);

	it.each(["deleted", "moved", "directory removed"] as const)(
		"recovers a closed writer after restart with the established journal %s",
		async kind => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-reclaim-closed-");
			const sessionDir = dir.join("sessions");
			const manager = SessionManager.create(dir.path(), sessionDir);
			try {
				const { file, id } = await openJournal(manager);
				await manager.rewriteEntries();
				const moved = dir.join("moved.jsonl");
				await daemon.restart(async () => {
					if (kind === "moved") await fs.promises.rename(file, moved);
					else if (kind === "deleted") await fs.promises.unlink(file);
					else await fs.promises.rm(sessionDir, { recursive: true });
				});
				manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
				if (kind === "directory removed") {
					await expect(manager.flush()).rejects.toThrow();
					expect(fs.existsSync(sessionDir)).toBe(false);
					return;
				}
				await manager.flush();
				await manager.close();
				expect(journal(await Bun.file(file).text())).toEqual({
					id,
					continuationOf: undefined,
					turns: ["before", "after"],
				});
				if (kind === "moved") expect(journal(await Bun.file(moved).text()).turns).toEqual(["before"]);
			} finally {
				await manager.close().catch(() => undefined);
			}
		},
		30_000,
	);

	it("does not recreate a deleted journal directory when retrying a rebound rewrite", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-deleted-rewrite-");
		const sessionDir = dir.join("sessions");
		const manager = SessionManager.create(dir.path(), sessionDir, new FileSessionStorage());
		try {
			await openJournal(manager);
			await daemon.restart(() => fs.promises.rm(sessionDir, { recursive: true }));
			await expect(manager.rewriteEntries()).rejects.toThrow("found missing");
		} finally {
			await manager.close().catch(() => undefined);
		}
		expect(fs.existsSync(sessionDir)).toBe(false);
	}, 30_000);

	it("keeps a deleted journal directory deleted after a lease loss", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-deleted-journal-");
		const sessionDir = path.join(dir.path(), "nested");
		await fs.promises.mkdir(sessionDir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		try {
			await openJournal(manager);
			// A session delete takes its artifacts directory, subagent journals
			// included, while this manager still holds the journal open and the
			// daemon lease is lost across a restart. Recovery must not
			// resurrect the deleted directory.
			await daemon.restart(async () => {
				await fs.promises.rm(sessionDir, { recursive: true, force: true });
			});

			manager.appendMessage({ role: "user", content: "after-the-delete", timestamp: 2 });
			let flushError: Error | undefined;
			try {
				manager.flushSync();
			} catch (err) {
				flushError = err instanceof Error ? err : new Error(String(err));
			}
			// Deletion semantics survive the lease loss: no headerless journal is
			// recreated, and the failure surfaces instead of silent durability.
			expect(
				await fs.promises.stat(sessionDir).then(
					() => true,
					() => false,
				),
			).toBe(false);
			expect(flushError).toBeInstanceOf(Error);
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it("does not recreate a deleted journal directory on the lease-lost continuation", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-deleted-continuation-");
		const sessionDir = path.join(dir.path(), "nested");
		await fs.promises.mkdir(sessionDir, { recursive: true });
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), sessionDir, storage);
		try {
			const { id } = await openJournal(manager);
			await fs.promises.rm(sessionDir, { recursive: true, force: true });
			const peer = await daemon.restart();
			expect(
				await peer.call(SESSION_LEASES_KIND, "claim", { profile: getSessionsDir(), key: `session:${id}` }),
			).toBe(true);

			manager.appendMessage({ role: "user", content: "after-the-delete", timestamp: 2 });
			expect(() => manager.flushSync()).toThrow("deleted while open");
			// The lease-lost continuation must not resurrect the deleted
			// directory as a sibling journal.
			expect(
				await fs.promises.stat(sessionDir).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it("does not let an authoritative repair overwrite a peer journal claimed during the repair", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-authoritative-fence-");
		const storage = new GatedAtomicStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const gate = Promise.withResolvers<void>();
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";

			storage.gate = gate.promise;
			storage.entered = Promise.withResolvers<void>();
			const repairing = manager.recoverPersistenceFromCurrentState();
			await Promise.race([
				storage.entered.promise,
				repairing.then(() => {
					throw new Error("Expected staged write");
				}),
			]);
			const peer = await daemon.restart();
			expect(
				await peer.call(SESSION_LEASES_KIND, "claim", { profile: getSessionsDir(), key: `session:${id}` }),
			).toBe(true);
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			new FileSessionStorage().writeTextSync(file, peerBody);
			gate.resolve();
			await repairing;

			storage.gate = undefined;
			// The peer-owned original journal keeps the peer rewrite; the repair
			// lands in a lease-lost sibling instead of overwriting it.
			expect(await Bun.file(file).text()).toContain("befoxe");
			const files = storage.listFilesSync(dir.path(), "*.jsonl");
			const texts = await Promise.all(files.map(f => Bun.file(f).text()));
			expect(texts.some(t => t.includes("zzzzzz"))).toBe(true);
		} finally {
			gate.resolve();
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it("does not let a synchronous rewrite overwrite a peer journal claimed during staging", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-sync-fence-");
		const storage = new PeerClaimStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			storage.daemonPid = (await daemon.restart()).welcome.daemon.pid;
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			await fs.promises.rm(file);
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			manager.appendMessage({ role: "user", content: "after-peer-claim", timestamp: 2 });
			// The peer-owned journal keeps the peer rewrite byte for byte; this
			// session's entries land in a lease-lost sibling instead.
			expect(storage.child).toBeDefined();
			expect(await Bun.file(file).text()).toBe(peerBody);
			const files = storage.listFilesSync(dir.path(), "*.jsonl");
			const texts = await Promise.all(files.map(f => Bun.file(f).text()));
			expect(texts.some(t => t.includes("zzzzzz"))).toBe(true);
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it.each(["unchanged", "edit", "different entry", "title", "unchanged title"])(
		"preserves a handoff inside the descriptor append: %s",
		async change => {
			await using _daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-handoff-in-append-");
			const storage = new FileSessionStorage();
			const open = storage.openWriter.bind(storage);
			let handoff: (() => LeasePeer) | undefined;
			let child: LeasePeer | undefined;
			storage.openWriter = (...args) => {
				const writer = open(...args);
				const append = writer.appendSync!.bind(writer);
				writer.appendSync = (...input) => {
					if (handoff && !child) child = handoff();
					append(...input);
				};
				return writer;
			};
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, original, entryId, id } = await openJournal(manager);
				const pid = (await daemonClient()).welcome.daemon.pid;
				const peer = change.startsWith("unchanged")
					? original
					: change === "different entry"
						? original.replace(entryId, "x".repeat(entryId.length))
						: original.replace("before", "edited");
				handoff = () => launchClaimant(dir.join("ready"), `session:${id}`, String(pid), id, file, peer, "handoff");
				if (change.endsWith("title")) await manager.setSessionName("Local title", "user");
				else manager.appendMessage({ role: "user", content: "local", timestamp: 2 });
				await manager.rewriteEntries();
				await manager.flush();
				expect(child).toBeDefined();
				const saved = await Bun.file(manager.getSessionFile()!).text();
				if (change === "title" || change === "different entry") {
					expect(await Bun.file(file).text()).toBe(peer);
					expect(journal(saved)).toMatchObject({
						continuationOf: id,
						turns: change === "title" ? ["before"] : ["before", "local"],
					});
					if (change === "title") expect(parseSessionContent(saved).titleSlot?.title).toBe("Local title");
				} else {
					expect(manager.getSessionFile()).toBe(file);
					if (change === "unchanged title") {
						expect(journal(saved)).toEqual({ id, continuationOf: undefined, turns: ["before"] });
						expect(parseSessionContent(saved).titleSlot?.title).toBe("Local title");
					} else
						expect(journal(saved)).toEqual({
							id,
							continuationOf: undefined,
							turns: [change === "edit" ? "edited" : "before", "local"],
						});
				}
			} finally {
				await closePeerSession(child, manager);
			}
		},
		30_000,
	);

	it.each(["edited", "unchanged", "identical replacement"])(
		"validates a changed writer binding after the line landed: %s",
		async change => {
			using dir = TempDir.createSync("omp-post-append-rebind-");
			const storage = new FileSessionStorage();
			const open = storage.openWriter.bind(storage);
			let replace: (() => void) | undefined;
			storage.openWriter = (...args) => {
				const writer = open(...args);
				const append = writer.appendSync!.bind(writer);
				const generation = writer.bindingGeneration!();
				writer.appendSync = (...input) => {
					if (!replace) return append(...input);
					if (change === "identical replacement") {
						append(...input);
						replace();
					} else {
						replace();
						append(...input);
					}
					replace = undefined;
					writer.bindingGeneration = () => (generation ?? 0) + 1;
				};
				return writer;
			};
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, original } = await openJournal(manager);
				const peer = change === "edited" ? original.replace("before", "edited") : original;
				replace = () => {
					if (change !== "identical replacement") return fs.writeFileSync(file, peer);
					fs.copyFileSync(file, file + ".same");
					fs.renameSync(file + ".same", file);
				};
				manager.appendMessage({ role: "user", content: "local", timestamp: 2 });
				await manager.rewriteEntries();
				await manager.flush();
				expect(journal(await Bun.file(file).text()).turns).toEqual([
					change === "edited" ? "edited" : "before",
					"local",
				]);
				const active = journal(await Bun.file(manager.getSessionFile()!).text());
				expect(active.turns).toEqual(["before", "local"]);
				expect(active.continuationOf).toBe(change === "edited" ? id : undefined);
			} finally {
				await manager.close();
			}
		},
	);

	it("does not acknowledge an append that lands after its publish lease rebinds to a peer-owned session", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-rebound-append-");
		const storage = new ReboundAppendStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, original } = await openJournal(manager);
			storage.armed = true;

			manager.appendMessage({ role: "user", content: "during peer claim", timestamp: 2 });
			const continuation = manager.getSessionFile()!;
			expect(continuation).not.toBe(file);
			const saved = parseSessionContent(await Bun.file(continuation).text());
			expect(
				saved.entries.some(
					entry =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						"content" in entry.message &&
						entry.message.content === "during peer claim",
				),
			).toBe(true);
			expect((await Bun.file(file).text()).startsWith(original)).toBe(true);
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it("does not let an async rewrite overwrite a peer journal claimed after the post-staging guard", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lock-guard-");
		const storage = new PeerGuardStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			await manager.rewriteEntries();
			manager.flushSync();
			expect(await Bun.file(file).text()).toBe(peerBody);
			const files = storage.listFilesSync(dir.path(), "*.jsonl");
			const texts = await Promise.all(files.map(f => Bun.file(f).text()));
			expect(texts.some(t => t.includes("zzzzzz"))).toBe(true);
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it("does not append through a writer acquired after a peer took the session during openWriter", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-open-guard-");
		const storage = new PeerOpenStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			await manager.ensureOnDisk();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected a session journal");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = manager.getSessionId();
			storage.peerBody = await Bun.file(file).text();
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			manager.appendMessage({ role: "user", content: "our turn", timestamp: 1 });
			expect(await Bun.file(file).text()).toBe(storage.peerBody);
			const sibling = manager.getSessionFile();
			expect(sibling).not.toBe(file);
			if (!sibling) throw new Error("Expected a continuation journal");
			expect(await Bun.file(sibling).text()).toContain("our turn");
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it("fences the reopened writer retry when a peer takes the session", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-retry-open-guard-");
		const storage = new PeerOpenStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, original } = await openJournal(manager);
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			await replaceOpenJournal(daemon, storage, file, original);
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			manager.appendMessage({ role: "user", content: "retry turn", timestamp: 2 });
			expect(storage.child).toBeDefined();
			expect(await Bun.file(file).text()).toBe(peerBody);
			const sibling = manager.getSessionFile();
			expect(sibling).not.toBe(file);
			if (!sibling) throw new Error("Expected a continuation journal");
			expect(await Bun.file(sibling).text()).toContain("retry turn");
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it("rechecks ownership after the reopened writer append rebinds", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-retry-rebind-guard-");
		const storage = new ReboundAppendStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, original } = await openJournal(manager);
			await replaceOpenJournal(daemon, storage, file, original);
			storage.armed = true;

			manager.appendMessage({ role: "user", content: "retry rebind turn", timestamp: 2 });
			expect(await Bun.file(file).text()).toContain("retry rebind turn");
			const continuation = manager.getSessionFile();
			expect(continuation).not.toBe(file);
			if (!continuation) throw new Error("Expected a continuation journal");
			expect(await Bun.file(continuation).text()).toContain("retry rebind turn");
		} finally {
			await manager.close().catch(() => undefined);
		}
	}, 30_000);

	it.each(["failed reopen", "transient denial", "title acquisition"] as const)(
		"preserves the peer journal after %s",
		async scenario => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-ownership-denial-");
			const storage = new FileSessionStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, original } = await openJournal(manager);
				const title = scenario === "title acquisition";
				if (title) await manager.rewriteEntries();
				const peerBody = title
					? await Bun.file(file).text()
					: await replaceOpenJournal(daemon, storage, file, original);
				const open = storage.openWriter.bind(storage);
				spyOn(storage, "openWriter").mockImplementationOnce((target, options) => {
					spyOn(storage, "hasSessionClaim").mockReturnValueOnce(false);
					if (scenario === "failed reopen") throw new SessionLockError(target, "peer holds publish lease");
					return open(target, options);
				});
				if (title) await manager.setSessionName("Local title", "user");
				else manager.appendMessage({ role: "user", content: "local turn", timestamp: 2 });

				expect(await Bun.file(file).text()).toBe(peerBody);
				expect(manager.getHeader()?.continuationOf).toBe(id);
				const sibling = manager.getSessionFile();
				if (!sibling) throw new Error("Missing continuation");
				expect(await Bun.file(sibling).text()).toContain(title ? "Local title" : "local turn");
				await manager.flush();
			} finally {
				await manager.close().catch(() => undefined);
			}
		},
		30_000,
	);

	it("persists an ownership-refused rewrite before close succeeds", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-close-refused-");
		const storage = new PeerGuardStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			await manager.rewriteEntries();
			await manager.close();
			expect(await Bun.file(file).text()).toBe(peerBody);
			const sibling = manager.getSessionFile();
			expect(sibling).not.toBe(file);
			if (!sibling) throw new Error("Expected a continuation journal");
			expect(await Bun.file(sibling).text()).toContain("zzzzzz");
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it("rejects a sealed close whose refused rewrite never persisted", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-sealed-refused-");
		const storage = new PeerGuardStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			await manager.rewriteEntries();
			manager.seal();
			await expect(manager.close()).rejects.toThrow("were not saved");
			expect(await Bun.file(file).text()).toBe(peerBody);
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it("persists a refused rewrite at close after the peer moved the old journal", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-moved-refused-");
		const storage = new PeerGuardStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;

			await manager.rewriteEntries();
			const movedPath = path.join(dir.path(), "moved.jsonl");
			fs.renameSync(file, movedPath);
			await manager.close();
			expect(await Bun.file(movedPath).text()).toBe(peerBody);
			const sibling = manager.getSessionFile();
			expect(sibling).not.toBe(file);
			if (!sibling) throw new Error("Expected a continuation journal");
			expect(await Bun.file(sibling).text()).toContain("zzzzzz");
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it("does not carry a refused rewrite into the next adopted file at close", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-stale-refused-");
		const storage = new PeerGuardStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;
			await manager.rewriteEntries();

			const adopted = await emptyJournal(dir);
			const adoptedOriginal = await Bun.file(adopted).text();
			await manager.setSessionFile(adopted);
			manager.seal();
			await manager.close();
			expect(await Bun.file(adopted).text()).toBe(adoptedOriginal);
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);

	it.each(["flush", "fork"])(
		"persists a refused rewrite before %s succeeds",
		async action => {
			await using _daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-flush-refused-");
			const storage = new PeerGuardStorage();
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			try {
				const { file, id, entryId } = await openJournal(manager);
				const entry = manager.getEntry(entryId);
				if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
				entry.message.content = "zzzzzz";
				const original = await Bun.file(file).text();
				const peerBody = original.replace("before", "befoxe");
				if (peerBody.length !== original.length) throw new Error("Peer body size drift");
				storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
				storage.peerId = id;
				storage.peerBody = peerBody;
				storage.readyPath = path.join(dir.path(), "peer-ready");
				storage.armed = true;

				await manager.rewriteEntries();
				let sibling: string | undefined;
				if (action === "fork") {
					const fork = await manager.fork();
					if (!fork) throw new Error("Missing fork");
					sibling = fork.oldSessionFile;
					expect(manager.getSessionFile()).toBe(fork.newSessionFile);
					expect(journal(await Bun.file(fork.newSessionFile).text()).turns).toEqual(["zzzzzz"]);
				} else {
					await manager.flush();
					sibling = manager.getSessionFile();
				}
				expect(await Bun.file(file).text()).toBe(peerBody);
				if (!sibling) throw new Error("Expected a continuation journal");
				expect(journal(await Bun.file(sibling).text())).toMatchObject({ continuationOf: id, turns: ["zzzzzz"] });
			} finally {
				await closePeerSession(storage.child, manager);
			}
		},
		30_000,
	);

	it("carries a refused rewrite through a state snapshot into the restored close", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-snapshot-refused-");
		const storage = new PeerGuardStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const { file, id, entryId } = await openJournal(manager);
			const entry = manager.getEntry(entryId);
			if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing user turn");
			entry.message.content = "zzzzzz";
			const original = await Bun.file(file).text();
			const peerBody = original.replace("before", "befoxe");
			if (peerBody.length !== original.length) throw new Error("Peer body size drift");
			storage.daemonPid = (await daemonClient()).welcome.daemon.pid;
			storage.peerId = id;
			storage.peerBody = peerBody;
			storage.readyPath = path.join(dir.path(), "peer-ready");
			storage.armed = true;
			await manager.rewriteEntries();

			const restored = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			restored.restoreState(manager.captureState());
			restored.seal();
			await expect(restored.close()).rejects.toThrow("were not saved");
			expect(await Bun.file(file).text()).toBe(peerBody);
		} finally {
			await closePeerSession(storage.child, manager);
		}
	}, 30_000);
});
