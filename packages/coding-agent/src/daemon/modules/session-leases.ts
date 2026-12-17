import * as fs from "node:fs/promises";
import * as path from "node:path";
import { errorMessage, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	type MoveControl,
	type ProjectPathMove,
	remapMovePath,
	SESSION_LEASES_CAPABILITY,
	SESSION_LEASES_KIND,
	type SessionOwnerInfo,
} from "../../session/move-control";
import { isSameProcess, processStartTime } from "../children";
import type { DaemonModule, ModuleClient, ModuleContext, ModuleOpen, ModuleTunnel, ModuleUnit } from "../module";
import {
	DAEMON_RESUME_LEASE_GRACE_ENV,
	DAEMON_RESUME_LEASE_GRACE_MS,
	graceMsFromEnv,
	type UnitPolicy,
} from "../protocol";

const POLICY: UnitPolicy = { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" };
const ACK_TIMEOUT_MS = 30_000;
/** Claims handed from one daemon image to the next, in the module's state dir. */
const CLAIMS_FILE = "claims.json";

interface Lease {
	/** Connection holding the claim; undefined while the claim waits for its process (an orphan). */
	owner: string | undefined;
	/** The claiming process: only it takes an orphan back, and only while it is the same process. */
	pid: number;
	startedAt: number | undefined;
	/** When an orphan is released for good (ms since epoch). */
	until?: number;
	profile: string;
	refs: number;
	session?: SessionOwnerInfo;
}

interface Participant {
	ids: Set<string>;
	adopted: boolean;
}

interface Move {
	token: string;
	profile: string;
	coordinator: string;
	phase: "preparing" | "aborted" | "publishing" | "committed";
	participants: Map<string, Participant>;
	reserved: Set<string>;
	paths?: ProjectPathMove[];
	busy: boolean;
	orphan: boolean;
	failure?: string;
}

interface Listener {
	client: ModuleClient;
	invitation?: string;
	tunnel?: ModuleTunnel;
	pending: Map<string, (error?: string) => void>;
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(nonempty);
}

function sessionInfo(value: unknown, key: string): value is SessionOwnerInfo {
	return (
		isRecord(value) &&
		nonempty(value.id) &&
		key === `session:${value.id}` &&
		nonempty(value.file) &&
		(value.cwd === undefined || nonempty(value.cwd)) &&
		(value.directories === undefined || strings(value.directories))
	);
}

/** An existing writer may reenter during the fence but not invalidate the coordinator's owner snapshot. */
function sameOwnerInfo(current: SessionOwnerInfo | undefined, next: SessionOwnerInfo): boolean {
	return (
		current !== undefined &&
		current.file === next.file &&
		current.cwd === next.cwd &&
		(current.directories?.length ?? 0) === (next.directories?.length ?? 0) &&
		(current.directories?.every((dir, index) => next.directories?.[index] === dir) ?? true)
	);
}

function movePaths(value: unknown): value is ProjectPathMove[] {
	return (
		Array.isArray(value) &&
		value.every(
			p => isRecord(p) && nonempty(p.from) && path.isAbsolute(p.from) && nonempty(p.to) && path.isAbsolute(p.to),
		)
	);
}

/** Never start undo while another recipient's freeze is still in flight. */
async function allReplies(work: Iterable<Promise<void>>): Promise<void> {
	for (const result of await Promise.allSettled(work)) {
		if (result.status === "rejected") throw result.reason;
	}
}

/**
 * Claims and fences belong to RPC connections, not to the room lease, tunnel, or advertised session
 * id. A claim outlives its connection as an orphan when the connection closes while its process
 * lives, or when the daemon is replaced: until the grace ends, only that process can claim the key
 * again (on any connection), so a writer that reconnects keeps its journal.
 */
export class SessionLeasesModule implements DaemonModule {
	readonly kind = SESSION_LEASES_KIND;
	readonly version = SESSION_LEASES_CAPABILITY.version;
	// Two profiles can open the same external journal. Claims and selected ids are
	// machine-wide; only the initial barrier against *new* sessions is profile-scoped.
	readonly #claims = new Map<string, Lease>();
	readonly #fences = new Map<string, Move>();
	readonly #reservations = new Map<string, Move>();
	readonly #moves = new Map<string, Move>();
	readonly #listeners = new Map<string, Listener>();
	readonly #invitations = new Map<string, Listener>();
	readonly #ackTimeoutMs: number;
	readonly #graceMs: number;
	#stateFile: string | undefined;

	constructor({
		ackTimeoutMs = ACK_TIMEOUT_MS,
		graceMs = graceMsFromEnv(DAEMON_RESUME_LEASE_GRACE_ENV, DAEMON_RESUME_LEASE_GRACE_MS),
	}: { ackTimeoutMs?: number; graceMs?: number } = {}) {
		this.#ackTimeoutMs = ackTimeoutMs;
		this.#graceMs = graceMs;
	}

	/** Claims cross a re-exec as orphans; a project move's frozen writers and fence do not. */
	upgradeBlocker(): string | undefined {
		return this.#moves.size !== 0 ? "a project move is in progress" : undefined;
	}

	/** Take over the previous image's claims (see {@link dispose}) as orphans. */
	async init(context: ModuleContext): Promise<void> {
		const file = path.join(context.stateDir, CLAIMS_FILE);
		this.#stateFile = file;
		let saved: unknown;
		try {
			saved = await Bun.file(file).json();
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("Dropped the previous daemon's unreadable session claims", { error: errorMessage(error) });
			}
			return;
		} finally {
			await fs.rm(file, { force: true });
		}
		const now = Date.now();
		const claims = isRecord(saved) && Array.isArray(saved.claims) ? saved.claims : [];
		for (const claim of claims) {
			if (
				!isRecord(claim) ||
				!nonempty(claim.key) ||
				!nonempty(claim.profile) ||
				typeof claim.pid !== "number" ||
				typeof claim.until !== "number" ||
				claim.until <= now ||
				(claim.startedAt !== undefined && typeof claim.startedAt !== "number") ||
				(claim.session !== undefined && !sessionInfo(claim.session, claim.key))
			) {
				continue;
			}
			this.#claims.set(claim.key, {
				owner: undefined,
				pid: claim.pid,
				startedAt: claim.startedAt,
				until: claim.until,
				profile: claim.profile,
				refs: 0,
				session: claim.session,
			});
		}
	}

	/** Hand every live claim to the next daemon image as an orphan its process can take back. */
	async dispose(): Promise<void> {
		if (!this.#stateFile) return;
		const until = Date.now() + this.#graceMs;
		const claims = [];
		for (const key of this.#claims.keys()) {
			const lease = this.#lease(key);
			if (!lease) continue;
			const { pid, startedAt, profile, session } = lease;
			claims.push({ key, pid, startedAt, profile, session, until: lease.until ?? until });
		}
		if (claims.length) await Bun.write(this.#stateFile, JSON.stringify({ claims }));
	}

	/** The claim on `key`, dropping an orphan whose grace ended or whose process is gone. */
	#lease(key: string): Lease | undefined {
		const lease = this.#claims.get(key);
		if (!lease || lease.owner !== undefined) return lease;
		if (Date.now() < (lease.until ?? 0) && isSameProcess(lease.pid, lease.startedAt)) return lease;
		this.#claims.delete(key);
		return undefined;
	}

	policy(): UnitPolicy {
		return POLICY;
	}

	open(_context: ModuleContext, request: ModuleOpen): ModuleUnit {
		if (request.scope.kind !== "global" || request.key !== "room") {
			throw new Error("Expected global session-leases room");
		}
		const exit = Promise.withResolvers<{ reason: string }>();
		const tunnels = new Set<ModuleTunnel>();
		return {
			label: "session leases",
			pids: () => [],
			ready: Promise.resolve(),
			exited: exit.promise,
			busy: () => {
				for (const listener of this.#listeners.values()) if (listener.pending.size) return true;
				return false;
			},
			attach: (tunnel, channel) => {
				// The tunnel has its own authenticated daemon connection. Only this one-shot bearer
				// capability can associate it with the RPC connection which owns the claims and ACKs.
				const listener = channel && this.#invitations.get(channel);
				if (!listener || listener.client.pid !== tunnel.client.pid)
					throw new Error("Invalid session listener channel");
				this.#invitations.delete(channel);
				listener.invitation = undefined;
				const old = listener.tunnel;
				listener.tunnel = tunnel;
				old?.close();
				tunnels.add(tunnel);
				tunnel.start(
					() => tunnel.close(), // No client-to-daemon operations on the notification stream.
					() => {
						tunnels.delete(tunnel);
						if (listener.tunnel !== tunnel) return;
						listener.tunnel = undefined;
						this.#lostListener(listener);
					},
				);
				for (const move of this.#moves.values()) {
					if (move.orphan && move.phase !== "publishing" && move.participants.has(listener.client.connectionId)) {
						void this.#recover(move);
					}
				}
			},
			stop: async reason => {
				for (const tunnel of tunnels) tunnel.close();
				exit.resolve({ reason });
			},
		};
	}

	async call(_ctx: ModuleContext, method: string, raw: unknown, client: ModuleClient): Promise<unknown> {
		if (!isRecord(raw)) throw new Error(`Invalid ${this.kind}.${method} parameters`);
		const owner = client.connectionId;
		if (method === "listen") {
			let listener = this.#listeners.get(owner);
			if (!listener) {
				listener = { client, pending: new Map() };
				this.#listeners.set(owner, listener);
			}
			if (listener.invitation) this.#invitations.delete(listener.invitation);
			listener.invitation = crypto.randomUUID();
			this.#invitations.set(listener.invitation, listener);
			return listener.invitation;
		}
		if (method === "ack") {
			if (!nonempty(raw.id) || (raw.error !== undefined && typeof raw.error !== "string")) {
				throw new Error("Invalid move ACK");
			}
			const settle = this.#listeners.get(owner)?.pending.get(raw.id);
			if (!settle) throw new Error("Unknown or expired ACK for this connection");
			settle(raw.error);
			return;
		}
		if (
			method === "beginMove" ||
			method === "claim" ||
			method === "release" ||
			method === "probe" ||
			method === "updateOwner"
		) {
			const { profile, key } = raw;
			if (!nonempty(profile)) throw new Error("Missing session profile");
			const fence = this.#fences.get(profile);
			if (method === "probe") {
				if (!Array.isArray(raw.ids) || !raw.ids.every(id => typeof id === "string")) {
					throw new Error("Invalid session ids");
				}
				return raw.ids.map(
					id => this.#lease(`session:${id}`) !== undefined || this.#reservations.has(`session:${id}`),
				);
			}
			if (method === "beginMove") {
				if (fence) throw this.#fenceError(fence);
				const move: Move = {
					token: crypto.randomUUID(),
					profile,
					coordinator: owner,
					phase: "preparing",
					participants: new Map(),
					reserved: new Set(),
					busy: false,
					orphan: false,
				};
				this.#moves.set(move.token, move);
				this.#fences.set(profile, move);
				const owners: SessionOwnerInfo[] = [];
				for (const key of this.#claims.keys()) {
					const session = this.#lease(key)?.session;
					if (session) owners.push(session);
				}
				return { token: move.token, owners };
			}
			if (typeof key !== "string") throw new Error("Invalid session lease key");
			const sessionKey = key.startsWith("session:") && key.length > 8;
			if (!sessionKey && !(key.startsWith("publish:") && path.isAbsolute(key.slice(8)))) {
				throw new Error("Invalid session lease key");
			}
			const lease = this.#lease(key);
			const reentrant = lease?.owner === owner && lease.profile === profile;
			if (method === "release") {
				if (reentrant && --lease.refs === 0) this.#claims.delete(key);
				return;
			}
			if (raw.session !== undefined && !sessionInfo(raw.session, key)) {
				throw new Error("Invalid session owner information");
			}
			if (method === "updateOwner") {
				if (!raw.session || !reentrant) throw new Error("No such session owner on this connection and profile");
				if (this.#fences.size) throw new Error("Cannot update session owner information during a project move");
				lease.session = raw.session;
				return;
			}
			// The claiming process takes its orphan back as a writer reentering on a new connection.
			const resumed = lease?.owner === undefined && lease?.pid === client.pid && lease.profile === profile;
			if (sessionKey && !reentrant && !resumed) {
				if (fence && fence.coordinator !== owner) throw this.#fenceError(fence);
				const reserved = this.#reservations.get(key);
				if (reserved && (reserved.coordinator !== owner || reserved.profile !== profile)) {
					throw this.#fenceError(reserved);
				}
			}
			if (lease) {
				if (!reentrant && !resumed) return false;
				if (raw.session && this.#fences.size && !sameOwnerInfo(lease.session, raw.session)) {
					throw new Error("Cannot update session owner information during a project move");
				}
				if (resumed) {
					lease.owner = owner;
					lease.until = undefined;
					lease.refs = 1;
				} else {
					lease.refs++;
				}
				if (raw.session) lease.session = raw.session;
			} else {
				this.#claims.set(key, {
					owner,
					pid: client.pid,
					startedAt: processStartTime(client.pid),
					profile,
					refs: 1,
					session: raw.session,
				});
			}
			return true;
		}
		const move = nonempty(raw.token) && this.#moves.get(raw.token);
		if (!move || move.coordinator !== owner || move.orphan) throw new Error("No such move on this connection");
		if (move.busy) throw new Error("Another move operation is awaiting writer ACKs");
		switch (method) {
			case "freeze": {
				const ids = raw.ids;
				if (!strings(ids)) throw new Error("Invalid session ids");
				if (move.phase !== "preparing") throw this.#phaseError(move);
				return this.#run(move, () => this.#freeze(move, ids));
			}
			case "publishing":
				if (move.phase !== "preparing") throw this.#phaseError(move);
				move.phase = "publishing";
				return;
			case "moved":
				if (move.phase !== "publishing") throw this.#phaseError(move);
				if (!movePaths(raw.paths)) throw new Error("Invalid committed move paths");
				move.phase = "committed";
				move.paths = raw.paths;
				return this.#run(move, async () => {
					await this.#adopt(move);
					if (move.failure) throw this.#phaseError(move);
				});
			case "endMove":
				if (move.phase === "committed") {
					if (move.failure) throw this.#phaseError(move);
					for (const p of move.participants.values()) {
						if (!p.adopted)
							throw new Error("Cannot thaw: committed move paths have not been adopted by every writer");
					}
				} else {
					// The coordinator confirmed no publication or a successful rollback. Even if it
					// disconnects while awaiting thaw, recovery now knows the old paths are safe.
					move.phase = "aborted";
				}
				return this.#run(move, () => this.#finish(move));
			default:
				throw new Error(`Unknown session-leases method: ${method}`);
		}
	}

	#phaseError(move: Move): Error {
		return new Error(move.failure ?? `Move is already ${move.phase}`);
	}

	#fenceError(move: Move): Error {
		if (move.orphan && move.phase !== "preparing" && move.phase !== "aborted") {
			return new Error(
				`Project move is indeterminate: inspect the incomplete move and paused writers for ${move.profile}`,
			);
		}
		return new Error(`Another project move is in progress for ${move.profile}; retry after its writers thaw`);
	}

	async #run(move: Move, operation: () => Promise<void>): Promise<void> {
		move.busy = true;
		try {
			await operation();
		} finally {
			move.busy = false;
			if (move.orphan && this.#moves.has(move.token)) void this.#recover(move);
		}
	}

	#notify(owner: string, control: MoveControl): Promise<void> {
		const listener = this.#listeners.get(owner);
		const tunnel = listener?.tunnel;
		if (!listener || !tunnel) throw new Error(`No live listener for writer ${owner} to ACK ${control.phase}`);
		const id = crypto.randomUUID();
		const reply = Promise.withResolvers<void>();
		const timer = setTimeout(
			() => settle(`ACK timed out after ${this.#ackTimeoutMs} ms; inspect the writer`),
			this.#ackTimeoutMs,
		);
		timer.unref();
		const settle = (error?: string) => {
			clearTimeout(timer);
			listener.pending.delete(id);
			if (error === undefined) reply.resolve();
			else reply.reject(new Error(`Writer ${listener.client.pid} did not ACK ${control.phase}: ${error}`));
		};
		listener.pending.set(id, settle);
		try {
			tunnel.send(`${JSON.stringify({ id, control })}\n`);
		} catch (error) {
			settle(errorMessage(error));
		}
		return reply.promise;
	}

	async #freeze(move: Move, ids: string[]): Promise<void> {
		try {
			const sends = new Map<string, Set<string>>();
			for (const id of ids) {
				const key = `session:${id}`;
				const lease = this.#lease(key);
				if (lease && lease.profile !== move.profile) {
					throw new Error(`Cannot freeze session ${id}: it is owned by profile ${lease.profile}`);
				}
				const reserved = this.#reservations.get(key);
				if (reserved && reserved !== move) throw this.#fenceError(reserved);
				if (!reserved) {
					this.#reservations.set(key, move);
					move.reserved.add(key);
				}
				// Unclaimed ids are fenced even against other profiles; the coordinator can hold its own temporary keys.
				if (!lease || (lease.owner === move.coordinator && !lease.session)) continue;
				// An orphan's writer is reconnecting: it cannot ACK a freeze.
				if (!lease.session || lease.owner === undefined || !this.#listeners.get(lease.owner)?.tunnel) {
					throw new Error(`Cannot freeze session ${id}: writer has no move listener`);
				}
				if (move.participants.get(lease.owner)?.ids.has(id)) continue;
				let batch = sends.get(lease.owner);
				if (!batch) sends.set(lease.owner, (batch = new Set()));
				batch.add(id);
			}
			await allReplies(
				Array.from(sends, async ([owner, batch]) => {
					let p = move.participants.get(owner);
					if (!p) move.participants.set(owner, (p = { ids: new Set(), adopted: false }));
					for (const id of batch) p.ids.add(id);
					await this.#notify(owner, { phase: "freeze", token: move.token, ids: [...batch] });
				}),
			);
			if (move.failure) throw this.#phaseError(move);
		} catch (error) {
			move.phase = "aborted";
			move.failure = errorMessage(error);
			try {
				await this.#thaw(move);
			} catch (undoError) {
				throw new Error(`${move.failure}; could not undo freeze: ${errorMessage(undoError)}`);
			}
			throw error;
		}
	}

	async #adopt(move: Move): Promise<void> {
		const paths = move.paths!;
		await allReplies(
			Array.from(move.participants, async ([owner, p]) => {
				if (p.adopted) return;
				try {
					await this.#notify(owner, { phase: "moved", token: move.token, paths });
				} catch (error) {
					// Orphan recovery waits for every surviving control connection; dead ones lost their grants.
					if (move.orphan && !move.participants.has(owner)) return;
					throw error;
				}
				p.adopted = true;
				for (const id of p.ids) {
					const lease = this.#claims.get(`session:${id}`);
					if (lease?.owner !== owner || !lease.session) continue;
					const s = lease.session;
					lease.session = {
						id: s.id,
						file: remapMovePath(s.file, paths),
						cwd: s.cwd && remapMovePath(s.cwd, paths),
						directories: s.directories?.map(d => remapMovePath(d, paths)),
					};
				}
			}),
		);
	}

	async #thaw(move: Move): Promise<void> {
		await allReplies(
			Array.from(move.participants.keys(), async owner => {
				try {
					await this.#notify(owner, { phase: "thaw", token: move.token });
				} catch (error) {
					if (!move.orphan || move.participants.has(owner)) throw error;
				}
				move.participants.delete(owner);
			}),
		);
	}

	async #finish(move: Move): Promise<void> {
		await this.#thaw(move);
		for (const key of move.reserved) this.#reservations.delete(key);
		this.#fences.delete(move.profile);
		this.#moves.delete(move.token);
	}

	/** Disconnect during publication is not proof of rollback. Only a known committed map can be adopted. */
	async #recover(move: Move): Promise<void> {
		if (move.busy) return;
		move.busy = true;
		try {
			if (move.phase === "publishing") throw this.#fenceError(move);
			if (move.phase === "committed") await this.#adopt(move);
			await this.#finish(move);
		} catch (error) {
			logger.warn("Project move fence retained after coordinator disconnect", {
				profile: move.profile,
				error: errorMessage(error),
			});
		} finally {
			move.busy = false;
		}
	}

	#lostListener(listener: Listener): void {
		for (const settle of listener.pending.values()) settle("writer disconnected");
		for (const move of this.#moves.values()) {
			if (move.participants.has(listener.client.connectionId)) this.#participantLost(move, listener.client);
		}
	}

	#participantLost(move: Move, client: ModuleClient): void {
		if (move.phase !== "preparing") return;
		move.failure = `Cannot publish: frozen writer ${client.pid} disconnected`;
		move.phase = "aborted";
		if (!move.busy) {
			void this.#run(move, () => this.#thaw(move)).catch(error =>
				logger.warn("Could not undo freeze", { error: errorMessage(error) }),
			);
		}
	}

	disconnected(client: ModuleClient): void {
		const owner = client.connectionId;
		const listener = this.#listeners.get(owner);
		if (listener) {
			this.#listeners.delete(owner);
			if (listener.invitation) this.#invitations.delete(listener.invitation);
			for (const settle of listener.pending.values()) settle("writer disconnected");
			const tunnel = listener.tunnel;
			listener.tunnel = undefined;
			tunnel?.close();
		}
		// A live process gets its claims back on a new connection (`resumed`); an exited one never comes back.
		const until = Date.now() + this.#graceMs;
		for (const [key, lease] of this.#claims) {
			if (lease.owner !== owner) {
				this.#lease(key);
			} else if (isSameProcess(lease.pid, lease.startedAt)) {
				lease.owner = undefined;
				lease.until = until;
			} else {
				this.#claims.delete(key);
			}
		}
		for (const move of this.#moves.values()) {
			const participant = move.participants.get(owner);
			if (participant) {
				move.participants.delete(owner);
				if ((move.phase === "publishing" || move.phase === "committed") && !participant.adopted) {
					move.failure = `Writer ${client.pid} disconnected before confirming its committed paths`;
				} else {
					this.#participantLost(move, client);
				}
			}
			if (move.coordinator === owner) move.orphan = true;
			if (move.orphan && (move.coordinator === owner || participant)) void this.#recover(move);
		}
	}
}

export const sessionLeasesModule = new SessionLeasesModule();
