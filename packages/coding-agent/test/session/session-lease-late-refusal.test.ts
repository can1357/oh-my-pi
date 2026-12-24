import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { readJsonl, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV } from "../../src/daemon/protocol";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const CLIENT = path.join(import.meta.dir, "../fixtures/session-lease-late-client.ts");
/** Past what a claim waits (3 s, twice over on a fresh connection), inside the daemon client's own patience. */
const DELAY_MS = 7_000;

interface ProxiedClaim {
	connection: number;
	/** When the claim passed through, and when its answer came due, in ms since the proxy started. */
	sentMs: number;
	dueMs?: number;
	/** What the daemon answered. */
	granted?: unknown;
	/** Whether the claimant's connection was already closed when the answer was due. */
	lost?: boolean;
	/** Whether the daemon's answer reached the claimant's connection. */
	delivered?: boolean;
}

interface Report {
	granted?: boolean;
	claimMs?: number;
	fenced?: string | null;
	watchedMs?: number;
	write?: string | null;
}

/**
 * The real daemon behind a socket of its own, in a runtime dir of its own: everything passes through
 * unchanged except the answers to the claims of `key` that `slow` picks, which arrive `DELAY_MS` late.
 * A claimant that closes its socket closes the daemon's side with it.
 */
async function slowClaims(dir: string, key: string, slow: (nth: number) => boolean) {
	const upstream = daemonEndpoint();
	const token = daemonTokenPath();
	const previous = process.env[DAEMON_DIR_ENV];
	process.env[DAEMON_DIR_ENV] = dir;
	const endpoint = daemonEndpoint();
	await fs.copyFile(token, daemonTokenPath());
	process.env[DAEMON_DIR_ENV] = previous;

	const claims: ProxiedClaim[] = [];
	const sockets = new Set<net.Socket>();
	let connections = 0;
	const started = performance.now();
	const elapsed = () => Math.round(performance.now() - started);
	const server = net.createServer(client => {
		const connection = ++connections;
		const daemon = net.connect(upstream);
		const pending = new Map<unknown, { claim: ProxiedClaim; slow: boolean }>();
		const lines = (source: net.Socket, forward: (line: string) => void) => {
			let buffered = "";
			source.setEncoding("utf8");
			source.on("data", (chunk: string) => {
				buffered += chunk;
				for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
					forward(buffered.slice(0, end + 1));
					buffered = buffered.slice(end + 1);
				}
			});
			source.on("error", () => {});
			sockets.add(source);
		};
		lines(client, line => {
			const message = JSON.parse(line);
			if (message.op === "call" && message.method === "claim" && message.params.key === key) {
				const claim: ProxiedClaim = { connection, sentMs: elapsed() };
				claims.push(claim);
				pending.set(message.id, { claim, slow: slow(claims.length) });
			}
			daemon.write(line);
		});
		lines(daemon, line => {
			const message = JSON.parse(line);
			const call = pending.get(message.id);
			if (!call) {
				client.write(line);
				return;
			}
			pending.delete(message.id);
			call.claim.granted = message.result;
			const deliver = () => {
				call.claim.dueMs = elapsed();
				call.claim.lost = client.readableEnded || client.destroyed;
				call.claim.delivered = !call.claim.lost;
				if (call.claim.delivered) client.write(line);
			};
			if (call.slow) setTimeout(deliver, DELAY_MS);
			else deliver();
		});
		client.on("close", () => daemon.destroy());
		daemon.on("close", () => client.destroy());
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(endpoint, listening.resolve);
	await listening.promise;
	return {
		claims,
		async [Symbol.asyncDispose]() {
			for (const socket of sockets) socket.destroy();
			const closing = Promise.withResolvers<void>();
			server.close(() => closing.resolve());
			await closing.promise;
		},
	};
}

/** Run the client fixture as `role` against the daemon of the runtime dir `daemon`. */
function spawnClient(role: "holder" | "late" | "quitter", daemon: string, profile: string, id: string, file: string) {
	const child = Bun.spawn([process.execPath, CLIENT, role, profile, id, file], {
		env: { ...process.env, [DAEMON_DIR_ENV]: daemon },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "inherit",
	});
	const reports = readJsonl<Report>(child.stdout)[Symbol.asyncIterator]();
	return {
		async next(): Promise<Report> {
			const { value, done } = await reports.next();
			if (done) throw new Error(`Lease client (${role}) exited without a report`);
			return value;
		},
		finish() {
			child.stdin.end();
		},
		async [Symbol.asyncDispose]() {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

describe("a session claim the daemon answers after the client stopped waiting", () => {
	it("fences the second writer once the late answer is a refusal", async () => {
		await using daemon = await IsolatedDaemon.running();
		await using proxied = await IsolatedDaemon.create(); // Only its runtime dir: the proxy listens there.
		process.env[DAEMON_DIR_ENV] = daemon.dir;
		using dir = TempDir.createSync("omp-lease-late-");
		const profile = dir.join("sessions");
		const file = dir.join("session.jsonl");
		const id = Bun.randomUUIDv7();
		await using proxy = await slowClaims(proxied.dir, `session:${id}`, () => true);

		await using holder = spawnClient("holder", daemon.dir, profile, id, file);
		expect(await holder.next()).toEqual({ granted: true });

		await using late = spawnClient("late", proxied.dir, profile, id, file);
		const claimed = await late.next();
		console.log("late refusal claim:", JSON.stringify(claimed));
		// No ten second freeze.
		expect(claimed.claimMs).toBeLessThan(6_000);
		const outcome = claimed.granted ? await late.next() : undefined;
		console.log("late refusal:", JSON.stringify({ claimed, outcome, claims: proxy.claims }));

		if (outcome) {
			expect(outcome.fenced).not.toBeNull();
			expect(outcome.write).not.toBeNull();
		}
		expect(await Bun.file(file).exists()).toBe(false);
		holder.finish();
		expect(await holder.next()).toEqual({ fenced: null });
	}, 60_000);

	it("keeps the only writer's lease when the late answer is a grant", async () => {
		await using daemon = await IsolatedDaemon.running();
		await using proxied = await IsolatedDaemon.create();
		process.env[DAEMON_DIR_ENV] = daemon.dir;
		using dir = TempDir.createSync("omp-lease-late-");
		const profile = dir.join("sessions");
		const file = dir.join("session.jsonl");
		const id = Bun.randomUUIDv7();
		// Only the first claim is slow: a client that claimed again would be answered at once.
		await using proxy = await slowClaims(proxied.dir, `session:${id}`, nth => nth === 1);

		await using late = spawnClient("late", proxied.dir, profile, id, file);
		const claimed = await late.next();
		console.log("late grant claim:", JSON.stringify(claimed));
		expect(claimed.granted).toBe(true);
		expect(claimed.claimMs).toBeLessThan(6_000);
		const outcome = await late.next();
		await waitFor(() => proxy.claims[0].lost !== undefined, "the first answer to come due");
		console.log("late grant:", JSON.stringify({ claimed, outcome, claims: proxy.claims }));

		expect(outcome.fenced).toBeNull();
		expect(outcome.write).toBeNull();
		// The daemon holds the session for the writer, against anyone else.
		const peer = await daemonClient();
		const params = { profile, key: `session:${id}` };
		expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", params)).toBe(false);
	}, 60_000);

	it("frees a session released before its grant arrived", async () => {
		await using daemon = await IsolatedDaemon.running();
		await using proxied = await IsolatedDaemon.create();
		process.env[DAEMON_DIR_ENV] = daemon.dir;
		using dir = TempDir.createSync("omp-lease-late-");
		const profile = dir.join("sessions");
		const id = Bun.randomUUIDv7();
		await using proxy = await slowClaims(proxied.dir, `session:${id}`, () => true);

		await using quitter = spawnClient("quitter", proxied.dir, profile, id, dir.join("session.jsonl"));
		expect(await quitter.next()).toEqual({ granted: true });
		await waitFor(() => proxy.claims[0]?.delivered === true, "the late grant", 15_000);
		const peer = await daemonClient();
		const params = { profile, key: `session:${id}` };
		await waitFor(
			async () => await peer.call<boolean>(SESSION_LEASES_KIND, "claim", params),
			"the released session to be free",
		);
		// The lease the bridge already held is untouched.
		quitter.finish();
		expect(await quitter.next()).toEqual({ fenced: null });
	}, 60_000);
});
