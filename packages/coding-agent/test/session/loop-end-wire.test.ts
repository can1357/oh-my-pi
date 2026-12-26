import { expect, it } from "bun:test";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { fromWireEvent, toWireEvent, type WireSessionEvent } from "@oh-my-pi/pi-coding-agent/session/loop-end-wire";

// RPC, JSON print and collab clients parse one flagged `agent_end` per stopped model loop.
it.each<[AgentSessionEvent, WireSessionEvent]>([
	[
		{ type: "agent_pause", messages: [], yielded: true, awaiting: true },
		{ type: "agent_end", messages: [], isTerminal: false, yielded: true, awaitingAsyncWork: true },
	],
	[
		{ type: "agent_pause", messages: [], yielded: false, awaiting: false },
		{ type: "agent_end", messages: [], isTerminal: false, yielded: false },
	],
	[
		{ type: "agent_end", messages: [] },
		{ type: "agent_end", messages: [], isTerminal: true, yielded: true },
	],
])("loop-end wire round-trips %j", (event, wire) => {
	expect(toWireEvent(event)).toEqual(wire);
	expect(fromWireEvent(toWireEvent(event))).toEqual(event);
});

// RPC and JSON print clients read raw selectors; the terminal's labels are not part of their contract.
it("leaves a fallback switch's display labels off the wire", () => {
	const wire = { type: "retry_fallback_applied", from: "test/a:high", to: "test/b:low", role: "default" } as const;
	expect(toWireEvent({ ...wire, fromLabel: "test/a · high", toLabel: "test/b · low" })).toStrictEqual(wire);
});

it("decodes a flag-less agent_end as a run end", () => {
	expect(fromWireEvent({ type: "agent_end", messages: [] })).toEqual({ type: "agent_end", messages: [] });
});
