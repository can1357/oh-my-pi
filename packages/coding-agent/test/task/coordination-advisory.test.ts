import { describe, expect, it } from "bun:test";
import { buildCoordinationAdvisory, composeSpawnAdvisory } from "@oh-my-pi/pi-coding-agent/task";
import type { TaskItem } from "@oh-my-pi/pi-coding-agent/task/task-details";

const item: TaskItem = { task: "do the thing" };

describe("buildCoordinationAdvisory", () => {
	it.each([
		[[item, item], true, true, true],
		[[item], true, true, false], // a single spawn
		[[item, item], true, false, false], // messaging unavailable
		[[item, item], false, true, false], // no spawn capacity
	])("advises for %p items (capacity=%p, messaging=%p): %p", (items, capacity, messaging, advises) => {
		expect(buildCoordinationAdvisory(items, capacity, messaging) !== undefined).toBe(advises);
	});
});

describe("composeSpawnAdvisory", () => {
	const fanout = { agents: ["task", "task"], items: [item, item], depthCapacity: true };

	it("adds peer coordination only while siblings still run asynchronously", () => {
		const noMessaging = composeSpawnAdvisory({ ...fanout, ircEnabled: false, willRunAsync: true });
		expect(noMessaging).toBeDefined();
		expect(composeSpawnAdvisory({ ...fanout, ircEnabled: true, willRunAsync: false })).toEqual(noMessaging);
		expect(composeSpawnAdvisory({ ...fanout, ircEnabled: true, willRunAsync: true })).not.toEqual(noMessaging);
	});

	it("returns no advisory for a single specialist or exhausted spawn capacity", () => {
		const live = { ircEnabled: true, willRunAsync: true };
		expect(
			composeSpawnAdvisory({ agents: ["reviewer"], items: [item], depthCapacity: true, ...live }),
		).toBeUndefined();
		expect(composeSpawnAdvisory({ ...fanout, depthCapacity: false, ...live })).toBeUndefined();
	});
});
