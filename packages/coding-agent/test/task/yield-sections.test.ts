import { describe, expect, it } from "bun:test";
import type { YieldItem } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { assembleYieldResult, endsRunOnYield } from "@oh-my-pi/pi-coding-agent/task/yield-sections";

const complete = (data: unknown, schemaOverridden?: boolean): YieldItem => ({
	status: "success",
	data,
	schemaOverridden,
});
const section = (label: string, data: unknown): YieldItem => ({ status: "success", type: [label], data });
const finalize: YieldItem = { status: "success", type: "result" };

describe("assembleYieldResult", () => {
	it.each([
		["a complete result over the sections before it", [section("a", 1), complete({ ok: 1 })], { ok: 1 }],
		[
			"a complete result over the sections before a later data-less finalize",
			[section("a", 1), complete({ ok: 1 }), finalize],
			{ ok: 1 },
		],
		["sections sent after a complete result", [complete({ ok: 1 }), section("a", 2)], { a: 2 }],
		[
			"only the sections after the last complete result",
			[section("a", 0), complete({ ok: 1 }), section("a", 2), finalize],
			{ a: 2 },
		],
	] as const)("returns %s", (_name, items, data) => {
		expect(assembleYieldResult([...items])?.data).toEqual(data);
	});

	it("drops the schema override of a complete result the sections after it replaced", () => {
		expect(assembleYieldResult([complete({ ok: "bad" }, true), section("a", 2)])).toEqual({
			data: { a: 2 },
			schemaOverridden: false,
			missingData: false,
		});
	});
});

describe("endsRunOnYield", () => {
	it.each([
		["a yield without an incremental section list", { data: { ok: true }, type: "summary" }, false, true],
		["an incremental section", { type: ["notes"] }, false, false],
		["an incremental section once the last reminder pinned the yield", { type: ["notes"] }, true, true],
		["an incremental section that completes a workpool batch", { type: ["review#2"], complete: true }, false, true],
		["a forced-final section with a later yield still to land", { type: ["notes"], batchOpen: true }, true, false],
		["an aborted incremental section", { type: ["notes"], status: "aborted" }, false, true],
	])("%s", (_label, details, forcedFinal, ends) => {
		expect(endsRunOnYield({ status: "success", ...details }, forcedFinal)).toBe(ends);
	});
});
