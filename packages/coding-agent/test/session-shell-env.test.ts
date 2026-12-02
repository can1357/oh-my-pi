import { describe, expect, test } from "bun:test";
import { sessionShellEnv } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";

describe("sessionShellEnv parent linkage", () => {
	test("a subagent names its direct parent", () => {
		expect(sessionShellEnv({ id: "child", file: "/c.jsonl", parentId: "parent" })).toEqual({
			PI_SESSION_ID: "child",
			PI_SESSION_FILE: "/c.jsonl",
			PI_PARENT_SESSION_ID: "parent",
		});
	});

	test("a top-level session sets an empty parent so an inherited value is overwritten", () => {
		expect(sessionShellEnv({ id: "top" }).PI_PARENT_SESSION_ID).toBe("");
	});

	test("a depth-2 subagent names its direct parent, not the root", () => {
		// The spawner passes its own session id as the child's parentId, so grandparents never appear.
		const depth1 = sessionShellEnv({ id: "d1", parentId: "root" });
		const depth2 = sessionShellEnv({ id: "d2", parentId: depth1.PI_SESSION_ID });
		expect(depth2.PI_PARENT_SESSION_ID).toBe("d1");
	});
});
