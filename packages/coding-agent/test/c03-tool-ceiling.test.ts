/**
 * Failure mode: a child widens its own tool list beyond the parent's restriction.
 *
 * The parent session is restricted (`restrictToolNames: true`) and its enabled tools
 * form the ceiling below. The subagent executor rebuilds the child's `toolNames` from
 * the agent definition on every spawn (auto-adding `task` for `spawns`, expanding `exec`
 * to `bash`, and admitting every extension tool for an agent with no `tools` list when
 * the host opts in). The ceiling must be applied to that list, so a definition cannot
 * grant a tool the parent does not have. Regression guard for issue #11032.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { spawnWith, taskAgent } from "./helpers/ucodingagen9";

afterEach(() => {
	vi.restoreAllMocks();
});

// The parent's enabled tools. Note: no `task`, no `bash`, no `web_search`.
const parentCeiling = ["read", "edit", "write", "grep", "glob", "eval", "todo"];

describe("restricted subagent tool ceiling (issue #11032)", () => {
	it("drops web_search and the auto-added task when the parent lacks them", async () => {
		// Depth 3 leaves room for the auto-added `task`, so the branch is exercised.
		const agent: AgentDefinition = { ...taskAgent, tools: ["web_search"], spawns: ["scout"] };

		const { result, forwarded } = await spawnWith({
			agent,
			restrictToolNames: true,
			parentToolCeiling: parentCeiling,
			settings: Settings.isolated({ "task.maxRecursionDepth": 3 }),
		});

		expect(result.exitCode).toBe(0);
		expect(forwarded?.restrictToolNames).toBe(true);
		expect(forwarded?.toolNames).toEqual([]);
	});

	it("keeps the parent's eval and drops bash for an exec agent", async () => {
		const agent: AgentDefinition = { ...taskAgent, tools: ["exec"] };

		const { result, forwarded } = await spawnWith({
			agent,
			restrictToolNames: true,
			parentToolCeiling: parentCeiling,
		});

		expect(result.exitCode).toBe(0);
		expect(forwarded?.toolNames).toEqual(["eval"]);
	});

	it("caps an agent with no tools list at the parent's tools when extension tools are admitted", async () => {
		const { result, forwarded } = await spawnWith({
			agent: taskAgent,
			restrictToolNames: true,
			allowRestrictedExtensionTools: true,
			parentToolCeiling: parentCeiling,
		});

		expect(result.exitCode).toBe(0);
		expect(forwarded?.toolNames).toEqual(parentCeiling);
	});
});
