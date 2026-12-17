import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { factoryDroidRegistry } from "@oh-my-pi/pi-catalog/compat/factory-droid";
import { buildFactoryDroidModel } from "@oh-my-pi/pi-catalog/discovery";
import { parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { assertPerCallModelApproved, type PerCallModelGrants } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { cfgTaskPerCallModelAllow, perCallModelEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import { PerCallModelError } from "@oh-my-pi/pi-coding-agent/task/spawnable-models";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const target = createMockModel({ id: "target" });
const other = createMockModel({ id: "other" });
const bracketed = createMockModel({ id: "glm[1m]" });
const image = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const routerModel = (provider: string, id: string, baseUrl: string) =>
	buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
const sonnet = routerModel("openrouter", "anthropic/claude-sonnet-4.5", "https://openrouter.ai/api/v1");
const pinnedSonnet = parseModelPattern("openrouter/anthropic/claude-sonnet-4.5@anthropic", [sonnet]).model!;
const codingRouterLow = routerModel("nanogpt", "nanogpt/coding-router:low", "https://nano-gpt.com/api/v1");
const droidFable = buildModel(
	buildFactoryDroidModel(
		factoryDroidRegistry().find(entry => entry.spec.id === "claude-fable-5")!,
		{ apiProviders: ["anthropic"] },
	),
);
const chat = [target, other, bracketed, sonnet, codingRouterLow, droidFable];

/** A registry whose credentialed chat models are `available`; the catalog also holds a non-chat model. */
const registryWith = (available: Model[] = chat) => ({
	getAll: () => [...chat, image],
	getAvailable: (kind?: string) => (kind === "chat" ? available : [...available, image]),
});

function approved(
	model: Model,
	grants: PerCallModelGrants,
	modelRegistry: Parameters<typeof assertPerCallModelApproved>[2] = registryWith(),
): boolean {
	try {
		assertPerCallModelApproved(model, grants, modelRegistry);
		return true;
	} catch (error) {
		if (!(error instanceof PerCallModelError)) throw error;
		return false;
	}
}

interface Row {
	settings?: Record<string, unknown>;
	model?: Model;
	/** A catalog model whose provider has no credentials. */
	unavailable?: Model;
	/** Settings injected by a subagent overlay on top of `settings`. */
	overlay?: Record<string, unknown>;
}

const allow = (...entries: string[]) => ({ "task.perCallModelAllow": entries });
const PINNED = "openrouter/anthropic/claude-sonnet-4.5@anthropic";
const LOW = "nanogpt/nanogpt/coding-router:low";
const SONNET = "openrouter/anthropic/claude-sonnet-4.5";

const rows: Array<[string, boolean, Row?]> = [
	// No role, agent frontmatter or parent model has to name it: credentials are enough.
	["a credentialed chat model nothing configured names", true],
	["a non-chat model", false, { model: image }],
	["a model whose provider has no credentials", false, { unavailable: target }],
	["a model whose provider is disabled", false, { settings: { disabledProviders: ["mock"] } }],
	["a model inside the enabledModels scope", true, { settings: { enabledModels: ["mock/target"] } }],
	["a model outside the enabledModels scope", false, { settings: { enabledModels: ["mock/other"] } }],
	["allowlist narrows", false, { settings: allow("mock/other") }],
	["the allowlist trims literal entries", true, { settings: allow(" mock/target ") }],
	["the allowlist never expands a glob", false, { settings: allow("mock/*") }],
	["the allowlist keeps an upstream pin", false, { settings: allow(PINNED), model: sonnet }],
	["the allowlist admits its pinned route", true, { settings: allow(PINNED), model: pinnedSonnet }],
	["an unpinned allowlist entry vs a pinned route", false, { settings: allow(SONNET), model: pinnedSonnet }],
	["allowlisted level-suffixed catalog id", true, { settings: allow(LOW), model: codingRouterLow }],
	["brackets in a literal id are not a glob", true, { model: bracketed }],
	["a Factory chat model", true, { model: droidFable }],
	["a subagent overlay's allowlist narrows", false, { overlay: allow("mock/other") }],
	[
		"overlay allowlist cannot replace the operator's",
		false,
		{ settings: allow("mock/other"), overlay: allow("mock/target") },
	],
];

describe("per-call model approval", () => {
	it.each(rows)("%s → %p", (_name, expected, row = {}) => {
		const settings = Settings.isolated(row.settings ?? {});
		const grants: PerCallModelGrants = {
			settings: row.overlay ? settings.overlay(row.overlay, { derived: true }) : settings,
			agentName: "worker",
		};
		const available = chat.filter(model => model !== row.unavailable);
		expect(approved(row.model ?? target, grants, registryWith(available))).toBe(expected);
	});

	it("names the agent, the model, the reason and list_models when it refuses", () => {
		const grants = { settings: Settings.isolated(), agentName: "worker" };
		expect(() => assertPerCallModelApproved(target, grants, registryWith([other]))).toThrow(
			/^Agent "worker" cannot run on its per-call model: Model mock\/target has no credentials.*Call list_models for the models and role presets you can use; do not substitute another model\.$/,
		);
	});

	it("compares allowlist entries literally, without case folding", () => {
		const mixedCase = createMockModel({ id: "MiniMax-M2" });
		const settings = Settings.isolated(allow("mock/minimax-m2"));
		expect(approved(mixedCase, { settings, agentName: "worker" }, registryWith([mixedCase]))).toBe(false);
	});

	it("reads allowlist edits live", () => {
		const settings = Settings.isolated();
		const grants = { settings, agentName: "worker" };
		expect(approved(target, grants)).toBe(true);
		cfgTaskPerCallModelAllow.override(settings, ["mock/other"]);
		expect(approved(target, grants)).toBe(false);
		expect(approved(other, grants)).toBe(true);
		cfgTaskPerCallModelAllow.override(settings, []);
		expect(approved(target, grants)).toBe(true);
	});

	it("honors an allowlist configured by an SDK host overlay", () => {
		const settings = Settings.isolated().overlay(allow("mock/target"));
		const grants = { settings, agentName: "worker" };
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
	});

	it("rejects a non-string task.perCallModelAllow entry from a config file and a runtime write", async () => {
		const tempDir = TempDir.createSync("pi-per-call-allow-");
		try {
			const overlay = tempDir.join("overlay.yml");
			await Bun.write(overlay, "task:\n  perCallModelAllow:\n    - mock/target\n    - 42\n");
			await expect(Settings.loadIsolated({ inMemory: true, configFiles: [overlay] })).rejects.toThrow(
				"Invalid task.perCallModelAllow[1]",
			);
		} finally {
			tempDir.removeSync();
		}
		expect(() => Settings.isolated({ "task.perCallModelAllow": [{ id: "mock/target" }] })).toThrow(
			"Invalid task.perCallModelAllow[0]",
		);
	});
});

// Repository settings are agent-writable, so they may narrow per-call models but never widen them.
describe("project settings and per-call models", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("pi-per-call-project-");
		agentDir = tempDir.join("agent");
		project = tempDir.join("repo");
		for (const dir of [agentDir, project]) fs.mkdirSync(dir, { recursive: true });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		tempDir.removeSync();
	});

	function writeRepositorySettings(settings: Record<string, unknown>): void {
		fs.mkdirSync(getProjectAgentDir(project), { recursive: true });
		fs.writeFileSync(path.join(getProjectAgentDir(project), "settings.json"), JSON.stringify(settings));
	}

	async function load(operator: Record<string, unknown>, repository?: Record<string, unknown>): Promise<Settings> {
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify(operator));
		if (repository) writeRepositorySettings(repository);
		return Settings.loadIsolated({ cwd: project, agentDir });
	}

	it.each<{ operator: string[]; repository: string[]; admitted: string[] }>([
		{ operator: ["mock/target"], repository: ["mock/target", "mock/other"], admitted: ["target"] },
		{ operator: [], repository: ["mock/other"], admitted: ["other"] },
	])(
		"admits $admitted with operator allowlist $operator and project allowlist $repository",
		async ({ operator, repository, admitted }) => {
			const settings = await load(
				{ task: { perCallModelAllow: operator } },
				{ task: { perCallModelAllow: repository } },
			);
			const grants = { settings, agentName: "worker" };
			expect([target, other].filter(model => approved(model, grants)).map(model => model.id)).toEqual(admitted);
		},
	);

	it.each([
		{ operator: undefined, repository: undefined, task: true, evalCall: true },
		{ operator: undefined, repository: "off", task: false, evalCall: false },
		{ operator: "off", repository: "on", task: false, evalCall: false },
		{ operator: "on", repository: "off", task: false, evalCall: false },
		{ operator: "on", repository: "eval", task: false, evalCall: true },
		{ operator: "eval", repository: "on", task: false, evalCall: true },
	])(
		"lets project task.perCallModel $repository only narrow operator $operator",
		async ({ operator, repository, task, evalCall }) => {
			const settings = await load(
				operator === undefined ? {} : { task: { perCallModel: operator } },
				repository === undefined ? undefined : { task: { perCallModel: repository } },
			);
			expect(perCallModelEnabled(settings, "task")).toBe(task);
			expect(perCallModelEnabled(settings, "eval")).toBe(evalCall);
		},
	);
});
