import { describe, expect, it } from "bun:test";
import type { YieldItem } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { assembleYieldResult } from "@oh-my-pi/pi-coding-agent/task/yield-sections";

const complete = (data: unknown): YieldItem => ({ status: "success", data });
const section = (label: string, data: unknown): YieldItem => ({ status: "success", type: [label], data });
const finalize: YieldItem = { status: "success", type: "result" };

describe("assembleYieldResult", () => {
	it.each([
		["a complete result", [complete({ ok: 1 })], { ok: 1 }],
		["sections closed by a data-less finalize", [section("a", 1), section("b", 2), finalize], { a: 1, b: 2 }],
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
});
