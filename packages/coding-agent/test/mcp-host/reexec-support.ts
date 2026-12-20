import { expect } from "bun:test";
import { probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "@oh-my-pi/pi-coding-agent/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	type DaemonClient,
	type DaemonHello,
	type DaemonResult,
	type DaemonWelcome,
	type UnitSnapshot,
} from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { MCP_MODULE_KIND } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";
import { resolveCliEntryCmd } from "@oh-my-pi/pi-coding-agent/subprocess/worker-client";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { isAlive, type IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

/** Newer than any build this checkout can report. */
const NEWER_BUILD = "999.0.0+1";
const UPGRADE_TIMEOUT_MS = 20_000;

interface UpgradeResponse {
	id?: string;
	ok?: boolean;
	result?: DaemonResult<"upgrade">;
	error?: string;
}

type Generation = DaemonWelcome["daemon"] & { generationPid: number };

/** The long-lived client's welcome describes its original connection, not the current generation. */
export async function currentGeneration(harness: IsolatedDaemon): Promise<Generation> {
	const client = await probeDaemon({ strict: true });
	if (!client) throw new Error("The running daemon did not answer");
	const { daemon } = client.welcome;
	client.close();
	const { generationPid } = daemon;
	if (!generationPid || generationPid <= 0) throw new Error("No active application generation");
	expect(generationPid).not.toBe(daemon.pid);
	expect(generationPid).not.toBe(process.pid);
	expect(isAlive(generationPid)).toBe(true);
	harness.track(daemon.pid, generationPid);
	return { ...daemon, generationPid };
}

export async function upgradeDaemon(harness: IsolatedDaemon, before: Generation): Promise<Generation> {
	expect(await requestUpgrade(resolveCliEntryCmd())).toEqual({ reexec: true });
	const after = await currentGeneration(harness);
	expect(after.pid).toBe(before.pid);
	expect(after.startedAt).not.toBe(before.startedAt);
	expect(after.generationPid).not.toBe(before.generationPid);
	return after;
}

/** Reattachment acquires the new lease before dropping the old one. */
export function leasedUnits(client: DaemonClient, count: number): Promise<UnitSnapshot[]> {
	return waitFor(async () => {
		const { units } = await client.request({ op: "list", kind: MCP_MODULE_KIND });
		return units.length === count && units.every(unit => unit.leases === 1) ? units : undefined;
	}, "one lease per MCP unit");
}

/** A newer install's hello. Success closes this control connection; a refusal leaves it usable. */
export async function requestUpgrade(exe: string[]): Promise<DaemonResult<"upgrade">> {
	const token = (await Bun.file(daemonTokenPath()).text()).trim();
	const conn = await IpcConnection.connect(daemonEndpoint(), { framing: "lines", timeoutMs: 2_000 });
	const id = crypto.randomUUID();
	const answered = Promise.withResolvers<DaemonResult<"upgrade">>();
	const closed = Promise.withResolvers<void>();
	let welcomed = false;
	let refusal: DaemonResult<"upgrade"> | undefined;
	conn.start(
		line => {
			const message = JSON.parse(line) as UpgradeResponse;
			if (!welcomed) {
				welcomed = true;
				if (message.error !== undefined) {
					answered.reject(new Error(message.error));
					return;
				}
				conn.send(JSON.stringify({ id, op: "upgrade" }));
				return;
			}
			if (message.id === "ping" && refusal) {
				if (message.ok) answered.resolve(refusal);
				else answered.reject(new Error(message.error ?? "ping after refusal failed"));
				return;
			}
			if (message.id !== id) return;
			if (!message.ok || !message.result) answered.reject(new Error(message.error ?? "upgrade refused"));
			else if (message.result.reexec) answered.resolve(message.result);
			else {
				refusal = message.result;
				conn.send(JSON.stringify({ id: "ping", op: "ping" }));
			}
		},
		() => {
			answered.reject(new Error("daemon hung up before answering the upgrade"));
			closed.resolve();
		},
	);
	const hello: DaemonHello = {
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid: process.pid, build: NEWER_BUILD, exe },
	};
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(
		() => deadline.reject(new Error(`daemon upgrade not settled after ${UPGRADE_TIMEOUT_MS}ms`)),
		UPGRADE_TIMEOUT_MS,
	);
	// The losing promises of the races below reject unobserved.
	answered.promise.catch(() => {});
	deadline.promise.catch(() => {});
	try {
		conn.send(JSON.stringify(hello));
		const result = await Promise.race([answered.promise, deadline.promise]);
		if (result.reexec) await Promise.race([closed.promise, deadline.promise]);
		return result;
	} finally {
		clearTimeout(timer);
		conn.destroy();
	}
}
