import { expect, it } from "bun:test";
import {
	DEFAULT_IDLE_COMPACTION_METHOD_ORDER,
	findCompactMode,
	parseCompactArgs,
	requiresWarmPrefix,
} from "@oh-my-pi/pi-coding-agent/session/compaction";

it("looks up trimmed, case-insensitive mode names without assuming a fallback", () => {
	expect(findCompactMode("  REMOTE ")?.name).toBe("remote");
	expect(findCompactMode("bogus")).toBeUndefined();
});

it.each([
	["   ", {}],
	["snapcompact", { mode: "snapcompact" }],
	["remote   keep auth details", { mode: "remote", instructions: "keep auth details" }],
	["spotlight fix cache miss on cold resume", { mode: "spotlight", instructions: "fix cache miss on cold resume" }],
	["spotlight", { mode: "spotlight" }],
	["shake", { mode: "shake" }],
	["smolscan keep the benchmark numbers", { mode: "smolscan", instructions: "keep the benchmark numbers" }],
	["smolscan", { mode: "smolscan" }],
	["summarize the auth flow", { instructions: "summarize the auth flow" }],
])("parses %j", (input, expected) => expect<unknown>(parseCompactArgs(input)).toEqual(expected));

it("rejects focus instructions for modes that produce no summary", () => {
	expect(parseCompactArgs("snapcompact keep the diffs")).toHaveProperty(
		"error",
		expect.stringContaining("snapcompact"),
	);
	expect(parseCompactArgs("shake keep the diffs")).toHaveProperty("error", expect.stringContaining("shake"));
});

it("distinguishes warm-prefix methods from prefix-free methods and defaults idle order to spotlight -> shake", () => {
	expect(requiresWarmPrefix("remote")).toBe(true);
	expect(requiresWarmPrefix("handoff")).toBe(true);
	expect(requiresWarmPrefix("soft")).toBe(true);
	expect(requiresWarmPrefix("snapcompact")).toBe(false);
	expect(requiresWarmPrefix("spotlight")).toBe(false);
	expect(requiresWarmPrefix("shake")).toBe(false);
	expect(requiresWarmPrefix("smolscan")).toBe(false);
	expect(DEFAULT_IDLE_COMPACTION_METHOD_ORDER).toEqual(["spotlight", "shake"]);
});
