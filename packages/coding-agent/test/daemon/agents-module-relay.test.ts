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
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import type { MeshDown, MeshUp } from "../../src/irc/mesh-protocol";
import type { ModuleContext, ModuleTunnel, ModuleUnit } from "../../src/daemon/module";

/** A `ModuleContext` stub: the room unit never touches the daemon core. */
const context: ModuleContext = {
	stateDir: "/tmp/test-agents-room",
	spawn() {
		throw new Error("the agents room spawns no children");
	},
	adoptChild() {
		return undefined;
	},
	changed() {},
	unit() {
		return undefined;
	},
};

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
	unit.attach(tunnel, undefined);
	return { send: message => toUnit?.(encoder.encode(`${JSON.stringify(message)}\n`)) };
}

describe("agents room forwards the wake relay mark", () => {
	it("keeps wakeRelay on a cross-instance delivery, and omits it when unset", async () => {
		const unit: ModuleUnit = await agentsModule.open(context, {
			unitId: "room",
			scope: GLOBAL_SCOPE,
			key: "room",
			params: undefined,
			client: { connectionId: "opener", pid: 1, build: "test" },
		});
		try {
			const a: MeshDown[] = [];
			const b: MeshDown[] = [];
			unit.attach(memberTunnel(111, a), undefined);
			unit.attach(memberTunnel(222, b), undefined);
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
		} finally {
			// Clears the pending forwards (and their 30s receipt timers) even on failure.
			await unit.stop("test done");
		}
	});
});
