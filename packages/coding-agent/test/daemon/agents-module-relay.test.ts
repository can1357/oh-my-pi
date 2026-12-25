/**
 * The `agents` room forwards a sender's `wakeRelay` mark to the recipient
 * instance: without it, an idle subagent of one omp instance treats another
 * instance's automatic closing text as a new message and answers back, and
 * two idle subagents keep waking each other until the wake budget is spent
 * (see issue #24429). The unit runs here with two simulated processes behind
 * in-memory tunnels, each with its own pid.
 */
import { describe, expect, it } from "bun:test";
import { agentsModule } from "../../src/daemon/modules/agents";
import { AGENT_MESH_VERSION } from "../../src/irc/mesh-protocol";
import type { MeshDown, MeshUp } from "../../src/irc/mesh-protocol";
import type { ModuleContext, ModuleTunnel, ModuleUnit } from "../../src/daemon/module";

/** One simulated instance's tunnel end; records every `MeshDown` the room emits. */
function memberTunnel(pid: number, inbox: MeshDown[]): ModuleTunnel {
	const decoder = new TextDecoder();
	let toClient: ((chunk: Uint8Array) => void) | undefined;
	return {
		client: { connectionId: `tunnel-${pid}`, pid, build: "test" },
		send: data => {
			const text = typeof data === "string" ? data : decoder.decode(data);
			for (const line of text.split("\n")) {
				if (line.trim()) inbox.push(JSON.parse(line) as MeshDown);
			}
			return true;
		},
		drained: () => Promise.resolve(),
		start(onData) {
			toClient = onData;
		},
		close() {},
	};
}

/** The sender's end: delivers `MeshUp` lines into the unit. */
function unitEndFor(unit: ModuleUnit, pid: number): { send: (message: MeshUp) => void } {
	const encoder = new TextEncoder();
	let toUnit: ((chunk: Uint8Array) => void) | undefined;
	const tunnel: ModuleTunnel = {
		client: { connectionId: `end-${pid}`, pid, build: "test" },
		send: data => {
			queueMicrotask(() => toUnit?.(encoder.encode(typeof data === "string" ? data : new TextDecoder().decode(data))));
			return true;
		},
		drained: () => Promise.resolve(),
		start(onData) {
			toUnit = onData;
		},
		close() {},
	};
	unit.attach(tunnel);
	return { send: message => toUnit?.(encoder.encode(`${JSON.stringify(message)}\n`)) };
}

describe("agents room forwards the wake relay mark", () => {
	const open = agentsModule.open as (context: ModuleContext, request: unknown) => ModuleUnit;

	it("keeps wakeRelay on a cross-instance delivery, and omits it when unset", async () => {
		const unit = open({} as ModuleContext, { unitId: "room", scope: "global", key: "room", params: undefined, client: { connectionId: "opener", pid: 1, build: "test" } });
		const a: MeshDown[] = [];
		const b: MeshDown[] = [];
		unit.attach(memberTunnel(111, a));
		unit.attach(memberTunnel(222, b));
		const sender = unitEndFor(unit, 111);

		sender.send({ t: "send", id: "one", toPid: 222, to: "B", from: "A", body: "Done.", wakeRelay: true });
		await Bun.sleep(0);
		const delivered = b.filter((message): message is Extract<MeshDown, { t: "deliver" }> => message.t === "deliver");
		expect(delivered).toHaveLength(1);
		expect(delivered[0].body).toBe("Done.");
		expect(delivered[0].wakeRelay).toBe(true);

		sender.send({ t: "send", id: "two", toPid: 222, to: "B", from: "A", body: "A plain message." });
		await Bun.sleep(0);
		const plain = b.filter((message): message is Extract<MeshDown, { t: "deliver" }> => message.t === "deliver");
		expect(plain).toHaveLength(2);
		expect(plain[1].wakeRelay).toBeUndefined();
		expect(AGENT_MESH_VERSION).toBeNumber();
	});
});
