import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

let registry: AgentRegistryApi;
const register = (id: string, status?: "running" | "idle") =>
	registry.register({ id, displayName: "task", kind: "sub", session: null, status });

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registry = AgentRegistry.global();
});
afterEach(() => {
	AgentRegistry.resetGlobalForTests();
	mock.restore();
});

it("refreshes lastActivity on every heartbeat, including repeated identical gists", () => {
	const now = spyOn(Date, "now").mockReturnValue(1_000);
	register("Worker", "running");
	for (const at of [60_000, 90_000]) {
		now.mockReturnValue(at);
		registry.setActivity("Worker", "running bash");
		expect(registry.get("Worker")?.lastActivity).toBe(at);
	}
});

it("clears activity when a peer leaves running and ignores heartbeats while not running", () => {
	register("Done", "running");
	registry.setActivity("Done", "running bash");
	expect(registry.get("Done")?.activity).toBe("running bash");
	registry.setStatus("Done", "idle");
	expect(registry.get("Done")?.activity).toBeUndefined();
	registry.setActivity("Done", "running bash");
	expect(registry.get("Done")?.activity).toBeUndefined();
});

it("ignores heartbeats it cannot attribute: an unknown id or a previous run whose id was reused", () => {
	const before = registry.list().length;
	registry.setActivity("Ghost", "noop");
	expect(registry.get("Ghost")).toBeUndefined();
	expect(registry.list().length).toBe(before);
	const old = register("Reused");
	const current = register("Reused");
	registry.setActivity("Reused", "compiling", current);
	registry.setActivity("Reused", "reading", old);
	expect(registry.get("Reused")?.activity).toBe("compiling");
});

it("normalizes a multi-line activity gist to one bounded line", () => {
	register("Noisy", "running");
	registry.setActivity("Noisy", "editing\n- fake roster line\twith tabs");
	expect(registry.get("Noisy")?.activity).toBe("editing - fake roster line with tabs");
});
