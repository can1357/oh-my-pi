import { describe, expect, it } from "bun:test";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";

describe("IrcBus receivers", () => {
	function busWithRemoteAgent(): IrcBus {
		const registry = new AgentRegistry();
		registry.register({ id: "Remote", displayName: "Remote", kind: "sub", session: null, status: "running" });
		return new IrcBus(registry);
	}

	it("allows one receiver per agent, and a stale detach leaves its successor attached", async () => {
		const bus = busWithRemoteAgent();
		const taken: string[] = [];
		const detachFirst = bus.attachReceiver("Remote", message => {
			taken.push(`first:${message.body}`);
		});
		expect(() => bus.attachReceiver("Remote", () => {})).toThrow("already has a message receiver");

		detachFirst();
		bus.attachReceiver("Remote", message => {
			taken.push(`second:${message.body}`);
		});
		detachFirst();
		expect(bus.hasReceiver("Remote")).toBe(true);
		expect((await bus.send({ from: "Main", to: "Remote", body: "hi" })).outcome).toBe("injected");
		expect(taken).toEqual(["second:hi"]);
	});

	it("hands an operator message to the receiver without mail, send marks or relay", async () => {
		const bus = busWithRemoteAgent();
		const taken: { from: string; to: string; body: string }[] = [];
		bus.attachReceiver("Remote", message => {
			if (message.body === "no") throw new Error("refused");
			taken.push({ from: message.from, to: message.to, body: message.body });
		});

		await bus.handToReceiver("Remote", { from: "@user", body: "hello" });
		await expect(bus.handToReceiver("Remote", { from: "@user", body: "no" })).rejects.toThrow("refused");
		await expect(bus.handToReceiver("Nobody", { from: "@user", body: "x" })).rejects.toThrow("no message receiver");

		expect(taken).toEqual([{ from: "@user", to: "Remote", body: "hello" }]);
		expect(bus.take("Remote")).toBeUndefined();
		expect(bus.lastMessageAt("@user", "Remote")).toBeUndefined();
	});

	it("falls back to session delivery once detached", async () => {
		const bus = busWithRemoteAgent();
		bus.attachReceiver("Remote", () => {})();
		expect(bus.hasReceiver("Remote")).toBe(false);
		expect(await bus.send({ from: "Main", to: "Remote", body: "hi" })).toMatchObject({
			outcome: "failed",
			error: 'Agent "Remote" has no live session.',
		});
	});

	it("pairs a reply sent before the receiver returns with the successfully delivered question", async () => {
		const registry = new AgentRegistry();
		const bus = new IrcBus(registry);
		for (const id of ["A", "B"]) registry.register({ id, displayName: id, kind: "sub", session: null });
		bus.attachReceiver("A", () => {});
		bus.attachReceiver("B", async () => {
			await bus.send({ from: "B", to: "A", body: "main" });
		});
		await bus.send({ from: "A", to: "B", body: "which branch?" });
		expect(bus.unansweredSends("A", 0)).toEqual([]);
		expect(bus.unansweredSends("B", 0)).toMatchObject([{ to: "A", answer: { lastDirectSeq: expect.any(Number) } }]);
	});

	it("keeps a follow-up question open when all three deliveries finish in reverse order", async () => {
		const registry = new AgentRegistry();
		const bus = new IrcBus(registry);
		for (const id of ["A", "B"]) registry.register({ id, displayName: id, kind: "sub", session: null });
		bus.attachReceiver("A", async () => {
			await bus.send({ from: "A", to: "B", body: "which file?" });
		});
		bus.attachReceiver("B", async message => {
			if (message.body === "which branch?") await bus.send({ from: "B", to: "A", body: "main" });
		});
		await bus.send({ from: "A", to: "B", body: "which branch?" });
		expect(bus.unansweredSends("B", 0)).toEqual([]);
		expect(bus.unansweredSends("A", 0)).toEqual([
			{ to: "B", seq: expect.any(Number), sentAt: expect.any(Number), ask: "which file?", promised: false },
		]);
	});

	it("does not pair a successful send with a failed delivery still in flight", async () => {
		const registry = new AgentRegistry();
		const bus = new IrcBus(registry);
		for (const id of ["A", "B"]) registry.register({ id, displayName: id, kind: "sub", session: null });
		const finish = Promise.withResolvers<void>();
		bus.attachReceiver("A", () => {});
		bus.attachReceiver("B", async () => {
			await finish.promise;
			throw new Error("refused");
		});
		const failed = bus.send({ from: "A", to: "B", body: "which branch?" });
		await bus.send({ from: "B", to: "A", body: "which file?" });
		expect(bus.unansweredSends("B", 0)).toMatchObject([{ ask: "which file?" }]);
		finish.resolve();
		expect((await failed).outcome).toBe("failed");
		expect(bus.unansweredSends("B", 0)).toEqual([
			{ to: "A", seq: expect.any(Number), sentAt: expect.any(Number), ask: "which file?", promised: false },
		]);
	});
});
