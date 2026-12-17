import { expect, it, setSystemTime } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "../helpers/rejection";
import type { ModuleClient, ModuleContext, ModuleTunnel } from "../../src/daemon/module";
import { SessionLeasesModule } from "../../src/daemon/modules/session-leases";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import type { MoveControl, SessionOwnerInfo } from "../../src/session/move-control";

// Different RPC connections can legitimately have the same PID and advertised session.
// Their PIDs never name a live process, so a dropped connection releases its claims; low PIDs are kernel threads on Linux.
const writer: ModuleClient = { connectionId: "writer", pid: 2 ** 31 - 1, session: "a", build: "test" };
const other: ModuleClient = { ...writer, connectionId: "other" };
const cli: ModuleClient = { ...writer, connectionId: "cli", pid: 2 ** 31 - 2 };
// A writer in this test process stands for a live owner.
const live: ModuleClient = { connectionId: "live", pid: process.pid, build: "test" };
const profile = "/sessions";
const paths = [
	{ from: "/old", to: "/new" },
	{ from: "/old/journals", to: "/new/bucket" },
];

interface Packet {
	id: string;
	control: MoveControl;
}

class ListenerTunnel implements ModuleTunnel {
	readonly packets: Packet[] = [];
	readonly client: ModuleClient;
	#enqueue!: (packet: Packet) => void;
	readonly #reader = new ReadableStream<Packet>({
		start: c => {
			this.#enqueue = packet => c.enqueue(packet);
		},
	}).getReader();
	#onClose?: () => void;

	constructor(owner: ModuleClient) {
		this.client = { ...owner, connectionId: crypto.randomUUID() };
	}

	start(_onData: (chunk: Uint8Array) => void, onClose: () => void): void {
		this.#onClose = onClose;
	}

	send(data: string): boolean {
		const packet: Packet = JSON.parse(data);
		this.packets.push(packet);
		this.#enqueue(packet);
		return true;
	}

	async next(phase: MoveControl["phase"]): Promise<Packet> {
		const { value } = await this.#reader.read();
		expect(value?.control.phase).toBe(phase);
		return value!;
	}

	async drained(): Promise<void> {}

	close(): void {
		this.#onClose?.();
	}
}

function fixture(options?: { ackTimeoutMs?: number; graceMs?: number }) {
	const module = new SessionLeasesModule(options);
	const ctx = {} as ModuleContext;
	const room = module.open(ctx, { client: cli, unitId: "room", key: "room", scope: GLOBAL_SCOPE, params: {} });
	const call = (client: ModuleClient, method: string, params: object) => module.call(ctx, method, params, client);
	async function listen(client: ModuleClient) {
		const channel = (await call(client, "listen", {})) as string;
		const tunnel = new ListenerTunnel(client);
		await room.attach(tunnel, channel);
		return tunnel;
	}
	const claim = (client: ModuleClient, id: string, live = false) =>
		call(client, "claim", {
			profile,
			key: `session:${id}`,
			session: live
				? { id, file: `/old/journals/${id}`, cwd: "/old", directories: ["/older", "/old/src"] }
				: undefined,
		});
	async function begin(client = cli) {
		return (await call(client, "beginMove", { profile })) as { token: string; owners: SessionOwnerInfo[] };
	}
	const ack = (client: ModuleClient, p: Packet, error?: string) => call(client, "ack", { id: p.id, error });
	return { call, module, room, listen, claim, begin, ack };
}

it("holds session IDs globally but limits reentry and release to the granted connection and profile", async () => {
	const f = fixture();
	const key = "session:a";
	expect(await f.claim(writer, "a")).toBe(true);
	expect(await f.claim(writer, "a")).toBe(true);
	expect(await f.claim(other, "a")).toBe(false);
	expect(await f.call(other, "claim", { profile: "/other", key })).toBe(false);
	expect(await f.call(writer, "claim", { profile: "/other", key })).toBe(false);
	await f.call(writer, "release", { profile: "/other", key });
	await f.call(other, "release", { profile, key });
	await f.call(writer, "release", { profile, key });
	expect(await f.call(cli, "probe", { profile, ids: ["absent", "a", ""] })).toEqual([false, true, false]);
	expect(await f.claim(other, "a")).toBe(false);
	f.module.disconnected(writer);
	expect(await f.claim(other, "a")).toBe(true);
	f.module.disconnected(writer);
	expect(await f.claim(cli, "a")).toBe(false);
	expect(await f.call(cli, "probe", { profile: "/other", ids: ["a"] })).toEqual([true]);
	await f.call(other, "release", { profile, key });
	expect(await f.call(cli, "claim", { profile: "/other", key })).toBe(true);
});

it("updates the granting owner's move metadata without reacquiring and keeps in-flight snapshots stable", async () => {
	const f = fixture();
	const key = "session:a";
	const session = { id: "a", file: "/external/a", cwd: "/updated", directories: ["/src"] };
	await f.claim(writer, "a", true);
	await expect(f.call(other, "updateOwner", { profile, key, session })).rejects.toThrow("this connection");
	await expect(f.call(writer, "updateOwner", { profile: "/other", key, session })).rejects.toThrow("this connection");
	await f.call(writer, "updateOwner", { profile, key, session });
	const move = await f.begin();
	expect(move.owners).toEqual([session]);
	const changed = { ...session, cwd: "/elsewhere" };
	await expect(f.call(writer, "updateOwner", { profile, key, session: changed })).rejects.toThrow(
		"during a project move",
	);
	await expect(f.call(writer, "claim", { profile, key, session: changed })).rejects.toThrow("during a project move");
	expect(await f.call(writer, "claim", { profile, key, session })).toBe(true);
	await f.call(writer, "release", { profile, key });
	await f.call(cli, "endMove", { token: move.token });
	await f.call(writer, "release", { profile, key });
	expect(await f.claim(other, "a")).toBe(true);
});

it("allows disjoint profile moves but reserves selected free IDs across both, and foreign ownership refuses freeze", async () => {
	const f = fixture();
	const foreign = "/other";
	const owned = { key: "session:foreign", profile: foreign };
	expect(await f.call(writer, "claim", owned)).toBe(true);
	const first = await f.begin();
	const second = (await f.call(other, "beginMove", { profile: foreign })) as { token: string };
	await f.call(cli, "freeze", { token: first.token, ids: ["external"] });
	await f.call(other, "freeze", { token: second.token, ids: ["unrelated"] });
	await expect(f.call(other, "claim", { profile: foreign, key: "session:external" })).rejects.toThrow("in progress");
	await expect(f.call(other, "freeze", { token: second.token, ids: ["external"] })).rejects.toThrow("in progress");
	await f.call(other, "endMove", second);
	await expect(f.call(cli, "freeze", { token: first.token, ids: ["foreign"] })).rejects.toThrow("owned by profile");
	await f.call(cli, "endMove", { token: first.token });
	expect(await f.call(other, "claim", { profile: foreign, key: "session:external" })).toBe(true);
	const publish = "publish:/external/journal.jsonl";
	expect(await f.call(other, "claim", { profile: foreign, key: publish })).toBe(true);
	expect(await f.call(writer, "claim", { profile, key: publish })).toBe(false);
});

it("rejects expired, stolen-pid and replayed channel invitations without releasing the RPC connection's keys", async () => {
	const f = fixture();
	await f.claim(writer, "a", true);
	const stale = (await f.call(writer, "listen", {})) as string;
	const channel = (await f.call(writer, "listen", {})) as string;
	expect(() => f.room.attach(new ListenerTunnel(writer), stale)).toThrow("Invalid session listener channel");
	expect(() => f.room.attach(new ListenerTunnel(cli), channel)).toThrow("Invalid session listener channel");
	const first = new ListenerTunnel(writer);
	await f.room.attach(first, channel);
	expect(() => f.room.attach(new ListenerTunnel(writer), channel)).toThrow("Invalid session listener channel");
	const current = await f.listen(writer);
	first.close();
	f.module.disconnected(first.client);
	const { token } = await f.begin();
	const freeze = f.call(cli, "freeze", { token, ids: ["a"] });
	await f.ack(writer, await current.next("freeze"));
	await freeze;
	expect(await f.call(cli, "probe", { profile, ids: ["a"] })).toEqual([true]);
});

it("fences new session writers, allows draining, and requires every phase ACK on the original connection", async () => {
	const f = fixture();
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	await f.claim(writer, "b", true);
	const { token, owners } = await f.begin();
	expect(owners.map(s => s.id)).toEqual(["a", "b"]);
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await expect(f.claim(other, "free")).rejects.toThrow("in progress");
	await expect(f.call(other, "endMove", { token })).rejects.toThrow("this connection");
	expect(await f.call(other, "claim", { profile, key: "publish:/old/journals/a" })).toBe(true);
	expect(await f.claim(cli, "free")).toBe(true);
	expect(await f.claim(cli, "a")).toBe(false);
	const first = f.call(cli, "freeze", { token, ids: ["free", "a", "a"] });
	const freeze = await tunnel.next("freeze");
	expect(freeze.control).toEqual({ phase: "freeze", token, ids: ["a"] });
	await expect(f.ack(other, freeze)).rejects.toThrow("this connection");
	await expect(f.call(cli, "publishing", { token })).rejects.toThrow("awaiting");
	await f.ack(writer, freeze);
	await first;
	const second = f.call(cli, "freeze", { token, ids: ["a", "b", "absent"] });
	const extra = await tunnel.next("freeze");
	expect(extra.control).toEqual({ phase: "freeze", token, ids: ["b"] });
	await f.ack(writer, extra);
	await second;
	await f.call(cli, "publishing", { token });
	const moved = f.call(cli, "moved", { token, paths });
	const adoption = await tunnel.next("moved");
	expect(adoption.control).toEqual({ phase: "moved", token, paths });
	await expect(f.call(cli, "endMove", { token })).rejects.toThrow("awaiting");
	await f.ack(writer, adoption);
	await moved;
	const finish = f.call(cli, "endMove", { token });
	const thaw = await tunnel.next("thaw");
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await f.ack(writer, thaw);
	await finish;
	expect((await f.begin(other)).owners).toEqual(
		["a", "b"].map(id => ({
			id,
			file: `/new/bucket/${id}`,
			cwd: "/new",
			directories: ["/older", "/new/src"],
		})),
	);
});

it("refuses an uncooperative holder and undoes earlier incremental freezes before reporting failure", async () => {
	const f = fixture();
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	await f.claim(other, "gc");
	const { token } = await f.begin();
	const freeze = f.call(cli, "freeze", { token, ids: ["a"] });
	await f.ack(writer, await tunnel.next("freeze"));
	await freeze;
	const refused = rejectionOf(f.call(cli, "freeze", { token, ids: ["gc"] }));
	await f.ack(writer, await tunnel.next("thaw"));
	expect(await refused).toMatchObject({ message: expect.stringContaining("Cannot freeze session gc") });
	await expect(f.call(cli, "publishing", { token })).rejects.toThrow("Cannot freeze session gc");
	await f.call(cli, "endMove", { token });
	expect(await f.claim(cli, "a")).toBe(false);
});

it("bounds a missing freeze ACK and does not release the fence while undo is unconfirmed", async () => {
	const f = fixture({ ackTimeoutMs: 30 });
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	const { token } = await f.begin();
	const failure = rejectionOf(f.call(cli, "freeze", { token, ids: ["a"] }));
	const expired = await tunnel.next("freeze");
	const thaw = await tunnel.next("thaw");
	await expect(f.ack(writer, expired)).rejects.toThrow("expired ACK");
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await f.ack(writer, thaw);
	expect(await failure).toMatchObject({ message: expect.stringContaining("ACK freeze: ACK timed out") });
});

it("a disconnected freezing writer aborts before publication and undoes surviving writers' freezes", async () => {
	const f = fixture();
	const a = await f.listen(writer);
	const b = await f.listen(other);
	await f.claim(writer, "a", true);
	await f.claim(other, "b", true);
	const { token } = await f.begin();
	const failure = rejectionOf(f.call(cli, "freeze", { token, ids: ["a", "b"] }));
	await f.ack(writer, await a.next("freeze"));
	await b.next("freeze");
	f.module.disconnected(other);
	await f.ack(writer, await a.next("thaw"));
	expect(await failure).toMatchObject({ message: expect.stringContaining("disconnected") });
	await expect(f.call(cli, "publishing", { token })).rejects.toThrow("disconnected");
	expect(await f.call(cli, "probe", { profile, ids: ["a", "b"] })).toEqual([true, true]);
	await f.call(cli, "endMove", { token });
	expect(await f.call(cli, "probe", { profile, ids: ["a", "b"] })).toEqual([true, false]);
});

async function frozen() {
	const f = fixture();
	const tunnel = await f.listen(writer);
	await f.claim(writer, "a", true);
	const { token } = await f.begin();
	const freeze = f.call(cli, "freeze", { token, ids: ["a"] });
	await f.ack(writer, await tunnel.next("freeze"));
	await freeze;
	return { f, tunnel, token };
}

it("coordinator disconnect before publication thaws and holds the fence until the writer confirms", async () => {
	const { f, tunnel } = await frozen();
	f.module.disconnected(cli);
	const thaw = await tunnel.next("thaw");
	await expect(f.begin(other)).rejects.toThrow("in progress");
	await f.ack(writer, thaw);
	await setImmediate();
	expect((await f.begin(other)).owners[0].file).toBe("/old/journals/a");
});

it("coordinator disconnect during publication without known paths leaves writers paused and reports indeterminate", async () => {
	const { f, tunnel, token } = await frozen();
	await f.call(cli, "publishing", { token });
	f.module.disconnected(cli);
	await expect(f.begin(other)).rejects.toThrow("indeterminate");
	await expect(f.claim(other, "new")).rejects.toThrow("indeterminate");
	expect(tunnel.packets.map(p => p.control.phase)).toEqual(["freeze"]);
});

it("does not report adoption success when a frozen writer disappeared during publication", async () => {
	const { f, token } = await frozen();
	await f.call(cli, "publishing", { token });
	f.module.disconnected(writer);
	await expect(f.call(cli, "moved", { token, paths })).rejects.toThrow("before confirming its committed paths");
	await expect(f.call(cli, "endMove", { token })).rejects.toThrow("before confirming its committed paths");
});

it("confirmed rollback can thaw the old paths after publication was announced, but cleanup must be acknowledged", async () => {
	const { f, token, tunnel } = await frozen();
	await f.call(cli, "publishing", { token });
	const failure = rejectionOf(f.call(cli, "endMove", { token }));
	await f.ack(writer, await tunnel.next("thaw"), "cannot thaw");
	expect(await failure).toMatchObject({ message: expect.stringContaining("cannot thaw") });
	await expect(f.begin(other)).rejects.toThrow("in progress");
	f.module.disconnected(cli);
	await f.ack(writer, await tunnel.next("thaw"));
	await setImmediate();
	expect((await f.begin(other)).owners[0].file).toBe("/old/journals/a");
});

it("orphaned committed publication retries failed adoption before thawing", async () => {
	const { f, tunnel, token } = await frozen();
	await f.call(cli, "publishing", { token });
	const failure = rejectionOf(f.call(cli, "moved", { token, paths }));
	const first = await tunnel.next("moved");
	f.module.disconnected(cli);
	await f.ack(writer, first, "cannot adopt");
	expect(await failure).toMatchObject({ message: expect.stringContaining("cannot adopt") });
	const retry = await tunnel.next("moved");
	expect(retry.control).toEqual(first.control);
	await f.ack(writer, retry);
	const thaw = await tunnel.next("thaw");
	await expect(f.begin(other)).rejects.toThrow("indeterminate");
	await f.ack(writer, thaw);
	await setImmediate();
	expect((await f.begin(other)).owners[0].file).toBe("/new/bucket/a");
});

it("keeps a lost connection's claims for its live process alone until the grace ends, and frees an exited process's", async () => {
	const f = fixture({ graceMs: 1_000 });
	const child = Bun.spawn(["true"]);
	await child.exited;
	const exited: ModuleClient = { connectionId: "exited", pid: child.pid, build: "test" };
	for (const id of ["a", "b"]) expect(await f.claim(live, id, true)).toBe(true);
	expect(await f.claim(exited, "c")).toBe(true);
	f.module.disconnected(live);
	f.module.disconnected(exited);
	expect(await f.call(cli, "probe", { profile, ids: ["a", "b", "c"] })).toEqual([true, true, false]);
	expect(await f.claim(cli, "a")).toBe(false);
	// A move must not count on a writer that is reconnecting.
	const { token, owners } = await f.begin();
	expect(owners.map(owner => owner.id).sort()).toEqual(["a", "b"]);
	await expect(f.call(cli, "freeze", { token, ids: ["a"] })).rejects.toThrow("no move listener");
	await f.call(cli, "endMove", { token });
	expect(await f.claim({ ...live, connectionId: "reconnected" }, "a")).toBe(true);
	setSystemTime(Date.now() + 2_000);
	try {
		// "a" belongs to the new connection now; "b" was never taken back.
		expect(await f.claim(cli, "a")).toBe(false);
		expect(await f.claim(cli, "b")).toBe(true);
	} finally {
		setSystemTime();
	}
});

it("hands live claims to the next daemon image for their process to take back, once", async () => {
	using dir = TempDir.createSync("omp-session-leases-");
	const context = { stateDir: dir.path() } as ModuleContext;
	const before = fixture();
	await before.module.init(context);
	expect(await before.claim(live, "a", true)).toBe(true);
	await before.module.dispose();
	const after = fixture();
	await after.module.init(context);
	expect(await after.call(cli, "probe", { profile, ids: ["a"] })).toEqual([true]);
	expect(await after.claim(cli, "a")).toBe(false);
	expect(await after.claim(live, "a")).toBe(true);
	// The handoff is consumed: a later image starts without it.
	const later = fixture();
	await later.module.init(context);
	expect(await later.call(cli, "probe", { profile, ids: ["a"] })).toEqual([false]);
});
