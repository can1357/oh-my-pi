import { describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createRoot, effect, signal } from "@oh-my-pi/pi-tui";
import { ReadGroup } from "../src/ui/transcript/read-group";

function retiredGroup(presentCompact: () => boolean): WeakRef<ReadGroup> {
	// Match TranscriptPresenter: the model is created before its block mounts.
	const group = new ReadGroup();
	group.updateArgs({ path: "history.txt" }, "read");
	group.updateResult({ content: [{ type: "text", text: "retained result".repeat(1000) }] }, false, "read");
	group.setPresenter(() => (presentCompact() ? "compact" : "full"));
	const dispose = createRoot(stop => {
		effect(() => group.compact());
		return stop;
	});
	dispose();
	return new WeakRef(group);
}

describe("read group mount lifetime", () => {
	it("releases a retired group's result while shared presenter settings remain live", async () => {
		const compact = signal(false);
		const retained = retiredGroup(compact);
		for (let i = 0; i < 4; i++) {
			await setImmediate();
			Bun.gc(true);
		}
		expect(retained.deref()).toBeUndefined();
		// Keep the source reachable across collection, as it is in InteractiveMode.
		compact.set(true);
		expect(compact()).toBe(true);
	});

	it("tracks compact/full presentation in each mount and stops observing after disposal", () => {
		const compact = signal(false);
		const group = new ReadGroup();
		group.updateArgs({ path: "history.txt" }, "read");
		group.setPresenter(() => (compact() ? "compact" : "full"));
		const seen: boolean[] = [];
		const mount = () =>
			createRoot(stop => {
				effect(() => {
					seen.push(group.compact());
				});
				return stop;
			});
		const first = mount();
		compact.set(true);
		first();
		compact.set(false);
		expect(seen).toEqual([false, true]);
		const second = mount();
		compact.set(true);
		expect(seen).toEqual([false, true, false, true]);
		second();
	});
});
