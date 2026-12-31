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
	const encoded = toWireEvent(event);
	expect(encoded).toEqual(wire);
	if (!encoded) throw new Error("Missing loop-end frame");
	expect(fromWireEvent(encoded)).toEqual(event);
});

it("keeps local retry card updates out of the public event stream", () => {
	expect(toWireEvent({ type: "manual_retry_start", failureKey: "failed-reply" })).toBeUndefined();
});

it("decodes a flag-less agent_end as a run end", () => {
	expect(fromWireEvent({ type: "agent_end", messages: [] })).toEqual({ type: "agent_end", messages: [] });
});
