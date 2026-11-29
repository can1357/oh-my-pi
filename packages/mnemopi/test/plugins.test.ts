import { expect, it } from "bun:test";
import { FilterPlugin, LoggingPlugin, MetricsPlugin, PluginManager } from "@oh-my-pi/pi-mnemopi/core/plugins";

class AuditPlugin extends LoggingPlugin {
	override name = "audit";
}

it("loads a registered plugin, dispatches lifecycle events, and bounds its log", () => {
	const manager = new PluginManager();
	manager.registerPlugin("audit", AuditPlugin);
	const plugin = manager.loadPlugin("audit", { max_entries: 4 }) as AuditPlugin;
	expect(plugin.toDict().initialized).toBe(true);
	manager.notifyRemember({ id: "m1", content: "hello" });
	manager.notifyRecall({ id: "m1" });
	manager.notifyConsolidate({ summary: "sum" });
	manager.notifyInvalidate("m1");
	expect(plugin.getLog()).toEqual([
		expect.objectContaining({ event: "remember", memory_id: "m1" }),
		expect.objectContaining({ event: "recall", memory_id: "m1" }),
		expect.objectContaining({ event: "consolidate", summary_preview: "sum" }),
		expect.objectContaining({ event: "invalidate", memory_id: "m1" }),
	]);
	manager.notifyRemember({ id: "m2", content: "next" });
	expect(plugin.getLog().map(entry => entry.event)).toEqual(["recall", "consolidate", "invalidate", "remember"]);
	expect(manager.listPlugins()).toEqual(
		expect.arrayContaining([expect.objectContaining({ name: "audit", loaded: true })]),
	);
	manager.unloadPlugin("audit");
	expect(plugin.toDict().initialized).toBe(false);
});

it("loads built-ins on first access", () => {
	const manager = new PluginManager();
	expect(manager.isLoaded("logging")).toBe(false);
	manager.getPlugin("logging");
	expect(manager.isLoaded("logging")).toBe(true);
});

it("counts hooks and averages timings", () => {
	const plugin = new MetricsPlugin();
	plugin.onRemember({ id: "m1" });
	plugin.onRecall({ id: "m1" });
	for (const ms of [10, 30]) plugin.recordTiming("remember", ms);
	expect(plugin.getCounters()).toMatchObject({ remember: 1, recall: 1 });
	expect(plugin.getAverageTiming("remember")).toBe(20);
});

it("tracks items blocked by filter rules", () => {
	const plugin = new FilterPlugin();
	plugin.addRule(item => item.allow === true);
	plugin.onRemember({ id: "blocked", allow: false });
	plugin.onRemember({ id: "allowed", allow: true });
	expect(["blocked", "allowed"].filter(id => plugin.isBlocked(id))).toEqual(["blocked"]);
});
