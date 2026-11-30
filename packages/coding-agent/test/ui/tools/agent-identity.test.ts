import { describe, expect, it } from "bun:test";
import { AgentRegistry } from "../../../src/registry/agent-registry";
import { agentSlot } from "../../../src/ui/tools/agent-identity";

describe("agent identity slots", () => {
	// Regression: each released subagent left its arrival behind for the whole session (a mode that never
	// draws a colour, RPC included, gained one per spawn), and the first colour drawn later gave it a slot.
	it("keeps nothing for a subagent whose record is removed before a colour is drawn", () => {
		// Slots are process-wide, so these ids appear in no other test.
		const registry = new AgentRegistry();
		// Registered out of creation order, as a resume restores parked agents.
		for (const [id, createdAt] of [
			["IdentityLate", 300],
			["IdentityEarly", 100],
			["IdentityReleased", 150],
			["IdentityMiddle", 200],
		] as const) {
			registry.register({ id, displayName: id, kind: "sub", session: null, status: "parked", createdAt });
		}
		// Releasing a parked agent removes its record (`AgentLifecycleManager.release`).
		registry.unregister("IdentityReleased");

		const early = agentSlot("IdentityEarly");
		const middle = agentSlot("IdentityMiddle");
		const late = agentSlot("IdentityLate");
		expect(early).toBeLessThan(middle);
		expect(middle).toBeLessThan(late);
		// Drawn later, the released agent arrives then, after every agent still recorded.
		expect(agentSlot("IdentityReleased")).toBeGreaterThan(late);
	}, 5_000);
});
