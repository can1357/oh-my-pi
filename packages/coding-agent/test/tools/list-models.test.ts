import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { loadBundledAgents, parseAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ListModelsTool } from "@oh-my-pi/pi-coding-agent/tools/list-models";
import { toolSession } from "../helpers/tcodingagen12";

const fast = createMockModel({ id: "fast" });
const strong = createMockModel({ id: "strong" });
const haiku = createMockModel({ id: "claude-haiku-4-5" });
const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const chat = [strong, fast, haiku];
const registry = {
	getAll: () => [...chat, painter],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, painter]),
	getApiKey: async () => "key",
	getError: () => undefined,
	isBackgroundRefreshPending: () => false,
	awaitBackgroundRefresh: async () => {},
};

function agentFile(filePath: string, name: string, model: string, source: "user" | "project") {
	return parseAgent(
		filePath,
		["---", `name: ${name}`, `description: ${name}`, `model: ${model}`, "---", "Work."].join("\n"),
		source,
	);
}

const userAgents = [
	agentFile("/home/u/.omp/agent/agents/helper.md", "helper", "mock/strong", "user"),
	agentFile("/home/u/.omp/agent/agents/hidden.md", "hidden", "mock/fast", "user"),
];
const projectAgents = [agentFile("/repo/.omp/agents/local.md", "local", "mock/missing-model", "project")];

const ENABLE_PER_CALL =
	"An operator enables it with `task.perCallModel: on` (or `eval`) in the user config (~/.omp/agent/config.yml); project settings cannot.";

async function listModels(settings: Settings) {
	const session = toolSession({
		settings,
		modelRegistry: registry as unknown as ToolSession["modelRegistry"],
		getActiveModel: () => strong,
		getActiveModelString: () => "mock/strong",
	});
	const result = await new ListModelsTool(session).execute("call", {});
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	return { text, details: result.details! };
}

describe("list_models", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function discover() {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [...loadBundledAgents(), ...userAgents, ...projectAgents],
			projectAgentsDir: "/repo/.omp/agents",
		});
	}

	it("lists each spawnable agent with the model it resolves to now", async () => {
		discover();
		const settings = Settings.isolated({ modelRoles: { smol: "mock/fast" }, "task.disabledAgents": ["hidden"] });
		const { text, details } = await listModels(settings);
		const lines = text.split("\n");
		expect(lines[0]).toBe("Your model: mock/strong");
		expect(lines).toContain("  task: your model");
		expect(lines).toContain("  scout: mock/fast (@smol)");
		expect(lines).toContain("  helper [user]: mock/strong");
		// Nothing available matches its configured model, so the spawn falls back to the caller's.
		expect(lines).toContain("  local [project]: your model (configured model unavailable)");
		expect(details.agents.map(agent => agent.name)).not.toContain("hidden");
		expect(details.agents.find(agent => agent.name === "local")).toEqual({
			name: "local",
			source: "project",
			unavailable: true,
		});
	});

	it("resolves an agent's role alias through the role's built-in default when it is unconfigured", async () => {
		discover();
		const { text } = await listModels(Settings.isolated());
		expect(text.split("\n")).toContain("  scout: mock/claude-haiku-4-5 (@smol)");
	});

	it("lists each chat model role, configured or built-in default", async () => {
		discover();
		const settings = Settings.isolated({ modelRoles: { slow: "mock/strong", reviewer: "mock/fast" } });
		const { text, details } = await listModels(settings);
		const lines = text.split("\n");
		expect(lines).toContain("  @slow: mock/strong (configured)");
		expect(lines).toContain("  @smol: mock/claude-haiku-4-5 (built-in default)");
		expect(lines).toContain("  @reviewer: mock/fast (configured)");
		// No kind roles: a subagent needs a chat model.
		expect(details.roles.map(role => role.role)).not.toContain("image");
		expect(details.roles.find(role => role.role === "slow")).toEqual({
			role: "slow",
			model: "mock/strong",
			configured: true,
		});
	});

	it("lists exactly the approved per-call selectors and nothing merely available", async () => {
		discover();
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			modelRoles: { smol: "mock/fast" },
		});
		const { text, details } = await listModels(settings);
		expect(text).toEndWith(
			[
				"Per-call model: task on, eval on (task.perCallModel: on)",
				"Approved per-call `model` values:",
				"  mock/fast (@smol)",
				"  mock/strong (your model)",
				"  the selected bundled or user agent's own model",
			].join("\n"),
		);
		// Available, but no operator setting grants it.
		expect(text).not.toContain("mock/claude-haiku-4-5 (@");
		expect(details).toMatchObject({
			perCallModel: { task: true, eval: true, setting: "on" },
			approved: [{ role: "smol", patterns: ["mock/fast"] }],
			parentModel: "mock/strong",
			allowlist: [],
		});
	});

	it("names the allowlist and withholds the caller's model when the allowlist omits it", async () => {
		discover();
		const settings = Settings.isolated({
			"task.perCallModel": "eval",
			"task.perCallModelAllow": ["mock/fast"],
			modelRoles: { smol: "mock/fast" },
		});
		const { text, details } = await listModels(settings);
		expect(text).toContain("Per-call model: task off, eval on (task.perCallModel: eval)\n");
		expect(text).toEndWith("\nAllowlist (task.perCallModelAllow): mock/fast");
		expect(text).not.toContain("(your model)");
		expect(details.parentModel).toBeUndefined();
	});

	it("says per-call model is off and how an operator enables it", async () => {
		discover();
		const { text, details } = await listModels(Settings.isolated());
		expect(text).toEndWith(`Per-call model: task off, eval off (task.perCallModel: off)\n${ENABLE_PER_CALL}`);
		expect(text).not.toContain("Approved per-call");
		expect(details.perCallModel).toEqual({ task: false, eval: false, setting: "off" });
	});

	it("ignores a project that turns task.perCallModel on", async () => {
		discover();
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-list-models-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await Bun.write(path.join(agentDir, "config.yml"), 'task:\n  perCallModel: "off"\n');
		await Bun.write(path.join(projectDir, ".omp", "config.yml"), 'task:\n  perCallModel: "on"\n');
		const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		try {
			const { text, details } = await listModels(settings);
			expect(details.perCallModel).toEqual({ task: false, eval: false, setting: "off, project: on" });
			expect(text).toEndWith(
				`Per-call model: task off, eval off (task.perCallModel: off, project: on)\n${ENABLE_PER_CALL}`,
			);
		} finally {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
