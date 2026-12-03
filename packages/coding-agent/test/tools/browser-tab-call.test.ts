import { describe, expect, it } from "bun:test";
import { renderTabCall, type TabCallStep } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-call";

const call = (method: string, ...args: unknown[]) => ({ method, args });

describe("renderTabCall", () => {
	it.each<[TabCallStep[], string]>([
		[[call("click", "text/Go")], 'return await tab.click("text/Go");'],
		[[call("waitFor", "#x", { timeout: 1_000 })], 'return (await tab.waitFor("#x", {"timeout":1000})) !== null;'],
		[[call("id", 5), call("fill", "Ada")], 'return await (await tab.id(5)).fill("Ada");'],
		[
			[call("ref", "e2"), call("evaluate", { __omp_fn: "node => node.textContent" }, /not-a-marker/)],
			'return await (await tab.ref("e2")).evaluate((node => node.textContent), {});',
		],
		[
			[call("id", 5), call("evaluate", "node => node.textContent")],
			"return await (await tab.id(5)).evaluate((node => node.textContent));",
		],
	])("renders %j byte-for-byte", (chain, expected) => {
		expect(renderTabCall(chain)).toBe(expected);
	});

	it.each<[TabCallStep[], string | RegExp]>([
		[[], "Action 'call' requires a non-empty 'chain'."],
		[[call("notAHelper")], 'Unknown tab helper "notAHelper".'],
		[
			[call("id", 5)],
			"tab.id() returns an element handle; call a method on it (tab.id(5).click()) or use tab.run(fn).",
		],
		[
			[call("click", "#x"), call("focus")],
			/^Only tab\.id\(n\)\/tab\.ref\(id\).* results accept a chained call; got tab\.click\(\)\.$/,
		],
		[[call("ref", "e1"), call("remove")], 'Unknown element method "remove".'],
		[
			[call("id", 5), call("click"), call("focus")],
			"Call chains support one element-handle hop at most; use tab.run(fn) for longer sequences.",
		],
	])("rejects %j with an actionable error", (chain, message) => {
		expect(() => renderTabCall(chain)).toThrow(message);
	});
});
