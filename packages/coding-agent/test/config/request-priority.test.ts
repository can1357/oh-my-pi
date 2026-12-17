/**
 * Contract: subagent inference requests queue behind the parent's. A session's
 * provider-slot priority comes from `providers.requestPriority` (default 1);
 * `createSubagentSettings` pins 0 on child sessions so a parent dispatch is
 * never stuck behind its own children when a credential lane is saturated.
 * `createSettingsAwareStreamFn` resolves the setting into every request the
 * session drives, and a caller's explicit `requestPriority` option still wins.
 */
import { describe, expect, it } from "bun:test";
import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { cfgProvidersRequestPriority } from "@oh-my-pi/pi-coding-agent/session/settings";

const model = { provider: "tests", id: "priority-mock" } as Model;
const context = { messages: [] } as Context;

/** Capture the merged options the settings-aware fn would hand the transport. */
function capturePriorities(settings: Settings, optionSets: Array<SimpleStreamOptions | undefined>): number[] {
	const captured: Array<number | undefined> = [];
	const capture: StreamFn = (_model, _context, opts) => {
		captured.push(opts?.requestPriority);
		return {} as ReturnType<StreamFn>;
	};
	const fn = createSettingsAwareStreamFn(settings, capture);
	for (const options of optionSets) void fn(model, context, options);
	return captured.map(value => value as number);
}

describe("providers.requestPriority", () => {
	it("defaults to 1 for a main session and reads a configured value", () => {
		expect(cfgProvidersRequestPriority.get(Settings.isolated())).toBe(1);
		expect(cfgProvidersRequestPriority.get(Settings.isolated({ "providers.requestPriority": 2 }))).toBe(2);
	});

	it("pins subagent sessions to 0, nested subagents inherit, the parent keeps its own", () => {
		const root = Settings.isolated();
		const sub = createSubagentSettings(root);
		const nested = createSubagentSettings(sub);
		expect(cfgProvidersRequestPriority.get(sub)).toBe(0);
		expect(cfgProvidersRequestPriority.get(nested)).toBe(0);
		expect(cfgProvidersRequestPriority.get(root)).toBe(1);
	});

	it("resolves the setting into each request and lets an explicit option win", () => {
		expect(capturePriorities(Settings.isolated(), [undefined])).toEqual([1]);
		expect(capturePriorities(Settings.isolated({ "providers.requestPriority": 2 }), [undefined])).toEqual([2]);
		expect(capturePriorities(Settings.isolated(), [{ requestPriority: 7 } as SimpleStreamOptions])).toEqual([7]);
	});

	it("backgrounds every request a subagent session drives, explicit options excepted", () => {
		const sub = createSubagentSettings(Settings.isolated());
		expect(capturePriorities(sub, [undefined])).toEqual([0]);
		expect(capturePriorities(sub, [{ requestPriority: 7 } as SimpleStreamOptions])).toEqual([7]);
	});
});
