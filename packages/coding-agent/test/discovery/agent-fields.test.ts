import { describe, expect, test } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getPrimaryAgents, parseAgentFields } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { resolveBuiltinToolPlan } from "@oh-my-pi/pi-coding-agent/tools";

const parse = (fields: Record<string, unknown>) => parseAgentFields({ name: "agent", description: "desc", ...fields });

describe("parseAgentFields", () => {
	test.each(["main", " Main ", "sub", " Sub "])("rejects the reserved agent name %p", name => {
		expect(parseAgentFields({ name, description: "desc" })).toBeNull();
	});

	test.each<[string, Record<string, unknown>, unknown]>([
		["blocking", { blocking: true }, true],
		["blocking", { blocking: "false" }, false],
		["blocking", { blocking: "sometimes" }, undefined],
		["thinkingLevel", { thinking: "medium" }, Effort.Medium],
		["thinkingLevel", { thinking: "minimal", thinkingLevel: Effort.High }, Effort.High],
		["thinkingLevel", { thinkingLevel: "auto" }, AUTO_THINKING],
		["thinkingLevel", { thinkingLevel: "turbo" }, undefined],
		["tools", {}, undefined],
		["tools", { tools: null }, undefined],
		["tools", { tools: [] }, []],
		// Malformed declarations become an empty built-in allowlist, never the defaults.
		["tools", { tools: "" }, []],
		["tools", { tools: 42 }, []],
		["tools", { tools: [1, 2] }, []],
		["tools", { tools: [1, "Read", true, "Search"] }, ["read", "grep"]],
		["tools", { tools: ["Find", "Glob", "Search", "Grep"] }, ["find", "glob", "grep"]],
		// `mcp`: absent/`*`/`true` inherit every server; `none`/`false`/`[]` none; malformed grants none, never all.
		["mcp", {}, undefined],
		["mcp", { mcp: "*" }, undefined],
		["mcp", { mcp: true }, undefined],
		["mcp", { mcp: "none" }, []],
		["mcp", { mcp: false }, []],
		["mcp", { mcp: [] }, []],
		["mcp", { mcp: null }, []],
		["mcp", { mcp: 42 }, []],
		["mcp", { mcp: "jira, github" }, ["jira", "github"]],
		["mcp", { mcp: [" jira ", 1, "github"] }, ["jira", "github"]],
		["autoloadSkills", { autoloadSkills: ["skill-a", "skill-b"] }, ["skill-a", "skill-b"]],
		["autoloadSkills", { autoloadSkills: "skill-a, skill-b" }, ["skill-a", "skill-b"]],
		["autoloadSkills", { autoloadSkills: [] }, undefined],
		["autoloadSkills", {}, undefined],
		// Only an absent or null `skills` inherits every parent skill; any other declaration is an allowlist.
		["skills", {}, undefined],
		["skills", { skills: null }, undefined],
		["skills", { skills: [] }, []],
		["skills", { skills: "" }, []],
		["skills", { skills: 42 }, []],
		["skills", { skills: [" review-* ", 1, "lint"] }, ["review-*", "lint"]],
		["skills", { skills: "review-*, lint" }, ["review-*", "lint"]],
		["readSummarize", { readSummarize: false }, false],
		["readSummarize", { readSummarize: true }, true],
		["readSummarize", { readSummarize: "false" }, false],
		["readSummarize", { readSummarize: "nope" }, undefined],
		["readSummarize", {}, undefined],
		["memory", { memory: false }, false],
		["memory", { memory: "false" }, false],
		["memory", {}, undefined],
		["prewalk", { prewalk: true }, true],
		["prewalk", { prewalk: "false" }, false],
		["prewalk", { prewalk: " @smol " }, "@smol"],
		["prewalk", { prewalk: "openai/gpt-5-mini" }, "openai/gpt-5-mini"],
		["prewalk", { prewalk: "  " }, undefined],
		["prewalk", {}, undefined],
		["advisor", { advisor: false }, false],
		["advisor", { advisor: "true" }, true],
		["advisor", { advisor: " moonshot/k3 " }, "moonshot/k3"],
		["advisor", { advisor: "@smol:high" }, "@smol:high"],
		["advisor", { advisor: "  " }, undefined],
		["advisor", {}, undefined],
		["mode", { mode: "primary" }, "primary"],
		["mode", { mode: "subagent" }, "subagent"],
		["mode", { mode: "primary2" }, undefined],
		["mode", {}, undefined],
		["order", { order: 1 }, 1],
		["order", { order: 1.5 }, 1.5],
		["order", { order: "1" }, undefined],
		["order", { order: Number.NaN }, undefined],
		["order", { order: Number.POSITIVE_INFINITY }, undefined],
		["order", {}, undefined],
	])("%s from %j → %j", (key, fields, expected) => {
		const parsed = parse(fields);
		if (!parsed) throw new Error("agent fields did not parse");
		expect(parsed[key as keyof typeof parsed]).toEqual(expected);
	});

	test("gives a malformed tools declaration only the required child yield tool, not default built-ins", async () => {
		const plan = await resolveBuiltinToolPlan(
			{
				cwd: "/tmp",
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "",
				settings: Settings.isolated(),
				taskDepth: 1,
				requireYieldTool: true,
				enableLsp: false,
				skipPythonPreflight: true,
			},
			parse({ tools: 42 })?.tools,
		);
		expect(plan.names).toEqual(["yield"]);
	});

	test("getPrimaryAgents admits only enabled agents with mode exactly primary", () => {
		const base = { description: "desc", systemPrompt: "", source: "bundled" } as const;
		const agents = [
			{ ...base, name: "disabled-primary", mode: "primary" },
			{ ...base, name: "no-mode" },
			{ ...base, name: "enabled-primary", mode: "primary" },
		] as unknown as AgentDefinition[];

		const result = getPrimaryAgents(agents, ["disabled-primary"]);

		expect(result.map(a => a.name)).toEqual(["enabled-primary"]);
	});
});
