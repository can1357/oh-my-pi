import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";

import { cfgAdvisorEnabled } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import {
	cfgTaskAgentAdvisor,
	cfgTaskAgentPrewalk,
	cfgTaskAgentPrewalkAuto,
} from "@oh-my-pi/pi-coding-agent/task/settings";

describe("per-agent settings migrations", () => {
	async function load(config: string): Promise<Settings> {
		await using dir = await TempDir.create("@omp-advisor-migration-");
		await Bun.write(dir.join("config.yml"), config);
		const settings = await Settings.loadReadOnly({ agentDir: dir.path(), cwd: dir.path() });
		return settings;
	}

	it.each([
		["nested true", "advisor:\n  subagents: true\n", "on"],
		["flat true", '"advisor.subagents": true\n', "on"],
		["explicit false", "advisor:\n  subagents: false\n", "off"],
		[
			"new value beats legacy toggle",
			'advisor:\n  subagents: true\ntask:\n  agentAdvisor:\n    task: "off"\n',
			"off",
		],
	] as const)("migrates advisor settings with %s", async (_name, config, task) => {
		expect(cfgTaskAgentAdvisor.get(await load(config))).toEqual({ task });
	});

	it("normalizes boolean per-agent prewalk, prewalk-auto and advisor overrides", async () => {
		const settings = await load(
			"task:\n  agentPrewalk:\n    reviewer: true\n    task: false\n  agentPrewalkAuto:\n    reviewer: true\n    task: false\n  agentAdvisor:\n    reviewer: false\n    task: true\n",
		);
		expect(cfgTaskAgentPrewalk.get(settings)).toEqual({ reviewer: "on", task: "off" });
		expect(cfgTaskAgentPrewalkAuto.get(settings)).toEqual({ reviewer: "on", task: "off" });
		expect(cfgTaskAgentAdvisor.get(settings)).toEqual({ reviewer: "off", task: "on" });
	});
});

describe("createSubagentSettings advisor default", () => {
	it("forces the advisor off for subagents even when the parent has it enabled", () => {
		const parent = Settings.isolated({ "advisor.enabled": true });
		expect(cfgAdvisorEnabled.get(createSubagentSettings(parent))).toBe(false);
	});

	it("lets a per-agent opt-in re-enable the advisor with its own advisor model role", () => {
		const parent = Settings.isolated({ "advisor.enabled": false, modelRoles: { smol: "openai/gpt-5-mini" } });
		const child = createSubagentSettings(parent, {
			"advisor.enabled": true,
			modelRoles: { ...parent.getModelRoles(), advisor: "moonshot/k3" },
		});
		expect(cfgAdvisorEnabled.get(child)).toBe(true);
		expect(child.getModelRole("advisor")).toBe("moonshot/k3");
		// Other roles from the parent snapshot survive the advisor override.
		expect(child.getModelRole("smol")).toBe("openai/gpt-5-mini");
	});
});

function sessionFixtureJsonl(id: string): string {
	const timestamp = "2026-01-01T00:00:00.000Z";
	const entries = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/tmp" },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
	];
	return `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

it("registers nested advisor transcripts under the parent that owns them", async () => {
	await using dir = await TempDir.create("@omp-subagent-advisor-");
	for (const [file, id] of [
		["main.jsonl", "main"],
		["main/__advisor.jsonl", "main-advisor"],
		["main/Sub1.jsonl", "sub1"],
		["main/Sub1/__advisor.jsonl", "sub1-advisor"],
	]) {
		await Bun.write(dir.join(file), sessionFixtureJsonl(id));
	}
	const registry = new AgentRegistry();
	await registerPersistedSubagents(registry, dir.join("main.jsonl"));

	expect(registry.get("Sub1")?.kind).toBe("sub");
	expect(registry.get(`${MAIN_AGENT_ID}/advisor`)).toMatchObject({ kind: "advisor", parentId: MAIN_AGENT_ID });
	expect(registry.get("Sub1/advisor")).toMatchObject({
		kind: "advisor",
		parentId: "Sub1",
		sessionFile: dir.join("main/Sub1/__advisor.jsonl"),
	});
});
