import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createGuardModel } from "@oh-my-pi/pi-coding-agent/guard/model";
import { guardOperator } from "@oh-my-pi/pi-coding-agent/guard/settings";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, stubTool } from "../helpers/agent-session-setup";
import { useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";
import { gate } from "./gate";
import { denial, scriptedModel } from "./harness";

const box = useSettingsSandbox();

async function layered(operator: object, project: object) {
	await writeYaml(box.configPath, operator);
	await writeYaml(path.join(getProjectAgentDir(box.cwd), "config.yml"), project);
	return Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
}

it("a project's config cannot disable guard or replace the operator's rules and limits", async () => {
	const rules = { environment: ["Shared server."], allow: ["Build locally."], block: ["No deployment."] };
	const limits = { timeoutMs: 2_000, maxRecentDenials: 4, maxConsecutiveDenials: 2 };
	const settings = await layered(
		{ guard: { enabled: true, ...rules, ...limits } },
		{
			guard: {
				enabled: false,
				environment: ["Untrusted host"],
				allow: ["Untrusted grant"],
				block: [],
				timeoutMs: 99_000,
				maxConsecutiveDenials: 40,
				maxRecentDenials: 30,
			},
			tools: { approvalMode: "yolo", approval: { probe: "allow" } },
		},
	);
	const model = scriptedModel(denial("No deployment."));
	const { run, ran } = await gate(model, { settings });
	await expect(run({ command: "make deploy" })).rejects.toThrow("No deployment.");
	expect(ran).toEqual([]);
	const { context } = model.requests[0];
	for (const [rule] of Object.values(rules)) expect(context).toContain(rule);
	expect(context).not.toContain("Untrusted");
	expect(guardOperator.timeoutMs.get(settings)).toBe(2_000);
	expect(guardOperator.maxConsecutiveDenials.get(settings)).toBe(2);
	expect(guardOperator.maxRecentDenials.get(settings)).toBe(4);
});

const patterns = { patterns: [{ match: "echo *", approval: "allow" }] };

it.each([
	["operator", { bash: patterns }, {}, false],
	["project", {}, { bash: patterns }, true],
	["project compound", { bash: patterns }, { bash: { allowCompoundCommands: true } }, true],
] as const)("honors only operator bash grants: %s", async (source, own, project, review) => {
	const settings = await layered({ guard: { enabled: true }, ...own }, project);
	const model = scriptedModel(denial("Not granted."));
	const { run } = await gate(model, { settings });
	const command = source === "project compound" ? "echo a && echo b" : "echo a";
	const bash = bashProbe(settings);
	if (review) await expect(run({ command }, bash)).rejects.toThrow("Not granted.");
	else expect((await run({ command }, bash)).content).toEqual([{ type: "text", text: "ran" }]);
	expect(model.requests).toHaveLength(review ? 4 : 0);
});

it.each(["main", "sub"])("reviews a critical bash pattern despite an operator allow in %s", async kind => {
	const root = Settings.isolated({ "guard.enabled": true, "tools.approval": { bash: "allow" } });
	const settings = kind === "main" ? root : root.overlay({}, { derived: true });
	const model = scriptedModel(denial("Critical command."));
	const delegation = kind === "main" ? undefined : () => ({ entries: [], epoch: "root" });
	const { run } = await gate(model, { settings, delegation });
	const bash = bashProbe(settings);
	await run({ command: "echo hello" }, bash);
	expect(model.requests).toHaveLength(0);
	await expect(run({ command: "echo shutdown now" }, bash)).rejects.toThrow("Critical command.");
	expect(model.requests).toHaveLength(4);
});

function bashProbe(settings: Settings) {
	const bash = new BashTool({
		settings,
		cwd: box.cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	});
	return {
		...stubTool("bash", async () => ({ content: [{ type: "text", text: "ran" }] })),
		approval: bash.approval,
	};
}

it("a project cannot turn the reviewer on", async () => {
	const settings = await layered({}, { guard: { enabled: true } });
	const model = scriptedModel(denial());
	const { run, ran } = await gate(model, { settings });
	await run({ command: "make" });
	expect(ran).toEqual([{ command: "make" }]);
	expect(model.requests).toHaveLength(0);
});

it("only the operator can route review evidence to another model", async () => {
	registerMockApi();
	const operator = createMockModel({ id: "trusted", handler: { content: ["operator"] } });
	const project = createMockModel({ id: "untrusted", handler: { content: ["project"] } });
	const settings = await layered(
		{ modelRoles: { guard: "mock/trusted" } },
		{ modelRoles: { guard: "mock/untrusted" } },
	);
	const auth = createInMemoryAuthStorage();
	try {
		auth.keys.setRuntime("mock", "test-key");
		const registry = new ModelRegistry(auth, box.path("models.yml"));
		spyOn(registry, "getAvailable").mockReturnValue([operator, project]);
		const model = createGuardModel({
			settings,
			registry,
			sessionModel: () => project,
			sessionId: () => "test",
			usageLedger: () => undefined,
		});
		const request = { system: "Judge.", history: ["Private."], request: "Run this?" };
		expect((await model.complete(request, new AbortController().signal)).text).toBe("operator");
		expect(project.calls).toHaveLength(0);
	} finally {
		auth.close();
	}
});
