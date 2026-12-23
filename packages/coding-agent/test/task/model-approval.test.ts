import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getModelMatchPreferences, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { Agent } from "@oh-my-pi/pi-agent-core";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools, type SessionToolsHost } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { parseAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import {
	assertPerCallModelApproved,
	getPerCallModelAdvertisement,
	modelGrantAdvertisementNeedsCatalog,
	parentModelGrantPattern,
	type PerCallModelAdvertisement,
	PerCallModelError,
	type PerCallModelGrants,
} from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { cfgTaskPerCallModelAllow, perCallModelEnabled } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentSource } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const target = createMockModel({ id: "target" });
const other = createMockModel({ id: "other" });
const bracketed = createMockModel({ id: "glm[1m]" });
const bracketImposter = createMockModel({ id: "glm1" });
const wildcardLiteral = createMockModel({ id: "target*" });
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
// Separate catalog models: the base costs 8x the `:low` variant's input price.
const codingRouter = routerModel("nanogpt", "nanogpt/coding-router", "https://nano-gpt.com/api/v1");
const codingRouterLow = routerModel("nanogpt", "nanogpt/coding-router:low", "https://nano-gpt.com/api/v1");
const chat = [target, other, bracketed, bracketImposter, wildcardLiteral, sonnet, codingRouter, codingRouterLow];
const registry = {
	getAll: () => [...chat, image],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, image]),
};

function approved(
	model: Model,
	grants: PerCallModelGrants,
	modelRegistry: Parameters<typeof assertPerCallModelApproved>[2] = registry,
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
	agentSource?: AgentSource;
	agentModel?: string[];
	agentRemoved?: boolean;
	parentModelPattern?: string;
	model?: Model;
	unavailable?: Model;
	/** Settings injected by a subagent overlay on top of `settings`. */
	overlay?: Record<string, unknown>;
}

/** Row whose operator settings set the `review` role to `review`, plus `extra` settings. */
const review = (value: string, extra: Record<string, unknown> = {}, row: Row = {}): Row => ({
	...row,
	settings: { modelRoles: { review: value }, ...extra },
});
const allow = (...entries: string[]) => ({ "task.perCallModelAllow": entries });
const userAgent = (row: Row = {}): Row => ({ agentSource: "user", agentModel: ["mock/target"], ...row });
const PINNED = "openrouter/anthropic/claude-sonnet-4.5@anthropic";
const LOW = "nanogpt/nanogpt/coding-router:low";

const SONNET = "openrouter/anthropic/claude-sonnet-4.5";
const rows: Array<[string, boolean, Row?]> = [
	["nothing configured", false],
	["configured chat role value", true, review("mock/target")],
	["role value with a level", true, review("mock/target:high")],
	["one candidate of a role list", true, review("mock/other,mock/target")],
	// Globs route a role but never grant: the operator must name each per-call model.
	["a provider glob role value", false, review("mock/*")],
	["a bare-id glob role value", false, review("tar?et")],
	["a glob agent frontmatter model", false, { agentSource: "bundled", agentModel: ["mock/*"] }],
	["a mixed role keeps its concrete grant without broadening through its glob", false, review("mock/*, mock/other")],
	[
		"a mixed frontmatter value keeps its concrete grant",
		true,
		{ agentSource: "bundled", agentModel: ["mock/*", "mock/target"] },
	],
	[
		"a catalog literal containing a wildcard is never a role grant",
		false,
		review("mock/target*", {}, { model: wildcardLiteral }),
	],
	[
		"a catalog literal containing a wildcard is never a frontmatter grant",
		false,
		userAgent({ agentModel: ["mock/target*"], model: wildcardLiteral }),
	],
	["non-chat role value", false, { settings: { modelRoles: { image: "mock/target" } } }],
	["role alias is not expanded into defaults", false, review("@smol")],
	["bare * is @default, not a glob", false, review("*")],
	["parent's live model", true, { parentModelPattern: "mock/target" }],
	["bundled agent frontmatter", true, userAgent({ agentSource: "bundled" })],
	["user agent frontmatter", true, userAgent()],
	["project agent frontmatter", false, userAgent({ agentSource: "project" })],
	["removed agent's frontmatter", false, userAgent({ agentRemoved: true })],
	["disabled agent's frontmatter", false, userAgent({ settings: { "task.disabledAgents": ["worker"] } })],
	["agent override entry", false, { settings: { "task.agentModelOverrides": { worker: "mock/target" } } }],
	["retry fallback chain entry", false, review("mock/other", { "retry.fallbackChains": { review: ["mock/target"] } })],
	["allowlist narrows a granted model", false, review("mock/target", allow("mock/other"))],
	["a scoped allowlist glob alone grants nothing", false, { settings: allow("mock/*") }],
	["the allowlist trims literal entries", true, review("mock/target", allow(" mock/target "))],
	["allowlist alone grants nothing", false, { settings: allow("mock/target") }],
	[
		"allowlist role entry admits what the role grants",
		true,
		{ settings: { modelRoles: { review: "mock/target", smol: "mock/other" }, ...allow("@review") } },
	],
	[
		"allowlist role entry excludes another role's model",
		false,
		{ settings: { modelRoles: { review: "mock/other", smol: "mock/target" }, ...allow("@review") } },
	],
	["allowlist entry for an unconfigured role admits nothing", false, review("mock/target", allow("@smol"))],
	[
		"allowlist entry for an alias role admits the aliased role's model",
		true,
		{ settings: { modelRoles: { review: "@smol", smol: "mock/target" }, ...allow("@review") } },
	],
	[
		"allowlist entry for an alias role excludes models outside the aliased role",
		false,
		{ settings: { modelRoles: { review: "@smol", smol: "mock/other", slow: "mock/target" }, ...allow("@review") } },
	],
	[
		"allowlist entry for an alias role does not borrow the default role's model",
		false,
		{ settings: { modelRoles: { review: "@default", default: "mock/target" }, ...allow("@review") } },
	],
	[
		"allowlist entry for the default role admits its own model",
		true,
		{ settings: { modelRoles: { default: "mock/target" }, ...allow("@default") } },
	],
	[
		"allowlist entry for a role in an alias cycle keeps the cycle's concrete model",
		true,
		{ settings: { modelRoles: { review: "@smol", smol: "@review, mock/target" }, ...allow("@review") } },
	],
	["allowlist glob entry", true, review("mock/target", allow("mock/t*"))],
	["allowlist `?` matches one character", true, review("mock/target", allow("mock/t*g?t"))],
	["allowlist `?` never matches an empty run", false, review("mock/target", allow("mock/targe?t"))],
	["brackets in a literal id are not a glob", true, review("mock/glm[1m]", {}, { model: bracketed })],
	[
		"unavailable bracketed literal",
		false,
		review("mock/glm[1m]", {}, { unavailable: bracketed, model: bracketImposter }),
	],
	["a non-chat model never qualifies", false, review("mock/painter", {}, { model: image })],
	["upstream-pinned role vs the unpinned model", false, review(PINNED, {}, { model: sonnet })],
	["upstream-pinned role vs its pinned route", true, review(PINNED, {}, { model: pinnedSonnet })],
	["unpinned role vs a pinned route", false, review(SONNET, {}, { model: pinnedSonnet })],
	["the allowlist keeps an upstream pin", false, review(SONNET, allow(PINNED), { model: sonnet })],
	["catalog id with a level-shaped suffix", true, review(LOW, {}, { model: codingRouterLow })],
	[
		"unavailable level-suffixed literal",
		false,
		review(LOW, {}, { unavailable: codingRouterLow, model: codingRouter }),
	],
	[
		"unavailable bare level-suffixed literal",
		false,
		review("nanogpt/coding-router:low", {}, { unavailable: codingRouterLow, model: codingRouter }),
	],
	["allowlisted level-suffixed catalog id", true, review(LOW, allow(LOW), { model: codingRouterLow })],
	["a subagent overlay's injected role", false, { overlay: { modelRoles: { advisor: "mock/target" } } }],
	[
		"operator role through a child overlay",
		true,
		review("mock/target", {}, { overlay: { modelRoles: { advisor: "x/y" } } }),
	],
	["a subagent overlay's allowlist narrows", false, review("mock/target", {}, { overlay: allow("mock/other") })],
	[
		"overlay allowlist cannot replace the operator's",
		false,
		review("mock/target", allow("mock/other"), { overlay: allow("mock/target") }),
	],
	[
		"a derived allowlisted role expands through operator values, not injected values",
		true,
		review("mock/target", allow("mock/*"), {
			overlay: { modelRoles: { review: "mock/other" }, ...allow("@review") },
		}),
	],
	[
		"operator and derived role allowlists must both admit the model",
		false,
		{
			settings: { modelRoles: { review: "mock/target", smol: "mock/other" }, ...allow("@smol") },
			overlay: allow("mock/*", "@review"),
		},
	],
];

/** A minimal session host whose prompt surface reads `settings` and `modelRegistry`. */
function sessionToolsHost(settings: Settings, modelRegistry: typeof registry): SessionToolsHost {
	return {
		agent: {
			state: { tools: [], messages: [], systemPrompt: [] },
			setSystemPrompt: () => {},
			setTools: () => {},
			setStandbyTools: () => {},
			commitWireTools: () => undefined,
		} as unknown as Agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		effectiveExtensionRoots: () => ({}) as never,
		modelRegistry: modelRegistry as never,
		extensionRunner: () => undefined,
		clientBridge: () => undefined,
		agentKind: () => "main",
		isDisposed: () => false,
		isStreaming: () => false,
		steeringArrivalSignal: () => new AbortController().signal,
		steeringArrivalPromote: () => false,
		queuedMessageCount: () => 0,
		planModeEnabled: () => false,
		model: () => undefined,
		memoryBackendSession: () => ({}) as never,
		forcedSeq: () => 0,
		headFoldAllowed: () => true,
		onHeadFolded: () => {},
		persistedHead: () => undefined,
		clearMemoryPromotionSnapshot: () => {},
		captureMemoryPromotionSnapshot: () => {},
		emitNotice: () => {},
		mcpStartupMount: () => false,
		notifyCommandMetadataChanged: () => {},
		localProtocolOptions: () => ({}),
		evalPreludes: () => [],
		sessionAgents: () => [],
		waitForUser: dialog => dialog(),
	};
}

describe("per-call model advertisement", () => {
	it("advertises no built-in role defaults", () => {
		expect(getPerCallModelAdvertisement(Settings.isolated())).toEqual({
			roles: [],
			allowlist: [],
			parentModelWithheld: false,
		});
	});

	it.each([
		{ allowlist: [], expected: true },
		{ allowlist: ["mock/target"], expected: true },
		{ allowlist: ["mock/other"], expected: false },
	])(
		"keeps the configured default value as a grant without advertising its alias for $allowlist",
		({ allowlist, expected }) => {
			const settings = Settings.isolated({
				modelRoles: { default: "mock/target" },
				"task.perCallModelAllow": allowlist,
			});
			expect(approved(target, { settings, agentName: "worker" })).toBe(expected);
			expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([]);
		},
	);

	it("keeps configured role order and selectors while filtering and deduplicating grants", () => {
		const settings = Settings.isolated({
			modelRoles: {
				smol: "anthropic/claude-haiku-4-5",
				image: "image/provider",
				judge: "judge/provider",
				web: "web/provider",
				alias: "@smol",
				legacyAlias: "pi/slow",
				defaulted: "default",
				inherited: "inherit",
				starAlias: "*",
				slow: "unavailable/model@upstream:high",
				custom: "anthropic/*, @slow, default, mock/target, anthropic/*, inherit",
			},
			"task.perCallModelAllow": ["mock/target", " mock/target ", "unavailable/model@upstream"],
		});
		// The allowlist narrows the advertisement: a role is listed only while an entry could admit it.
		expect(getPerCallModelAdvertisement(settings)).toEqual({
			roles: [
				{ role: "slow", patterns: ["unavailable/model@upstream:high"] },
				{ role: "custom", patterns: ["mock/target"] },
			],
			allowlist: ["mock/target", "unavailable/model@upstream"],
			parentModelWithheld: false,
		});
	});

	it.each([{ allowlist: [] }, { allowlist: ["mock/target"] }])(
		"advertises a bare role as an exact selector with allowlist $allowlist",
		({ allowlist }) => {
			const settings = Settings.isolated({
				modelRoles: { review: "target" },
				"task.perCallModelAllow": allowlist,
			});
			expect(approved(target, { settings, agentName: "worker" })).toBe(true);
			expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([
				{ role: "review", patterns: ["mock/target"] },
			]);
		},
	);

	it("uses the dispatch allowlist's literal case comparison in advertisements", () => {
		const mixedCase = createMockModel({ id: "MiniMax-M2" });
		const modelRegistry = { getAll: () => [mixedCase], getAvailable: () => [mixedCase] };
		const settings = Settings.isolated({
			modelRoles: { review: "mock/MiniMax-M2" },
			"task.perCallModelAllow": ["mock/minimax-m2"],
		});
		expect(approved(mixedCase, { settings, agentName: "worker" }, modelRegistry)).toBe(false);
		expect(getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles).toEqual([]);
	});

	it("withholds the own-model clause for unrepresentable routing or a parent the allowlist omits", () => {
		const withheld = (settings: Record<string, unknown>, model?: Model) =>
			getPerCallModelAdvertisement(Settings.isolated(settings), model).parentModelWithheld;
		const routing = { only: ["anthropic", "google-vertex"] };
		const multiRoute = { ...sonnet, compat: { ...sonnet.compat, openRouterRouting: routing } } as Model;
		expect(withheld({ modelRoles: { smol: "mock/target" } }, multiRoute)).toBe(true);
		expect(withheld({ modelRoles: { smol: "mock/target" } }, sonnet)).toBe(false);
		expect(withheld({ modelRoles: { smol: "mock/target" } })).toBe(false);
		expect(withheld(allow("openrouter/anthropic/claude-sonnet-4.5"), sonnet)).toBe(false);
		expect(withheld(allow("mock/target"), sonnet)).toBe(true);
	});

	it("reads live grant authority: derived settings never grant, host overlays do", () => {
		const root = Settings.isolated({
			modelRoles: { smol: "mock/target" },
			"task.perCallModelAllow": ["mock/target"],
		});
		const child = root.overlay({ modelRoles: { slow: "mock/other" } }, { derived: true });
		expect(getPerCallModelAdvertisement(child)).toEqual(getPerCallModelAdvertisement(root));
		root.setModelRole("smol", "mock/edited");
		cfgTaskPerCallModelAllow.override(root, ["mock/edited"]);
		expect(getPerCallModelAdvertisement(child)).toEqual({
			roles: [{ role: "smol", patterns: ["mock/edited"] }],
			allowlist: ["mock/edited"],
			parentModelWithheld: false,
		});

		const host = root.overlay({
			modelRoles: { slow: "host/model" },
			"task.perCallModelAllow": ["host/model"],
		});
		expect(getPerCallModelAdvertisement(host)).toEqual({
			roles: [{ role: "slow", patterns: ["host/model"] }],
			allowlist: ["host/model"],
			parentModelWithheld: false,
		});
	});

	it("advertises only what both the operator's and a derived allowlist admit", () => {
		const root = Settings.isolated({
			modelRoles: { smol: "mock/target", slow: "mock/other" },
			"task.perCallModelAllow": ["mock/target", "mock/other"],
		});
		const child = root.overlay({ "task.perCallModelAllow": ["mock/other", "mock/extra"] }, { derived: true });
		expect(getPerCallModelAdvertisement(child)).toEqual({
			roles: [{ role: "slow", patterns: ["mock/other"] }],
			allowlist: ["mock/other"],
			parentModelWithheld: false,
		});
	});

	it.each<{ mode: string; advertised: PerCallModelAdvertisement["roles"] | undefined }>([
		{ mode: "off", advertised: undefined },
		{ mode: "eval", advertised: [{ role: "slow", patterns: ["mock/target:high"] }] },
	])(
		"reads the catalog for a suffixed provider-qualified role value only while task.perCallModel is $mode",
		({ mode, advertised }) => {
			const settings = Settings.isolated({ "task.perCallModel": mode, modelRoles: { slow: "mock/target:high" } });
			const getAll = vi.fn(registry.getAll);
			const surface = new SessionTools(sessionToolsHost(settings, { ...registry, getAll }), {
				baseSystemPrompt: [],
			});
			expect(surface.advertisedPerCallModel?.roles).toEqual(advertised);
			const readsCatalog = mode !== "off";
			expect(getAll.mock.calls.length > 0).toBe(readsCatalog);
			// Startup defers the catalog only when the prompt surface will not read it synchronously.
			expect(modelGrantAdvertisementNeedsCatalog(settings)).toBe(readsCatalog);
		},
	);

	it("keeps the rendered task and eval descriptions byte-stable across a role edit", async () => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [], projectAgentsDir: null });
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			modelRoles: { review: "mock/target", slow: "mock/other" },
		});
		const host = sessionToolsHost(settings, registry);
		const surface = new SessionTools(host, {
			baseSystemPrompt: [],
			rebuildSystemPrompt: async () => ({ systemPrompt: ["base"] }),
		});
		const toolSession = {
			cwd: "/tmp/omp-percallmodel-freeze",
			hasUI: false,
			settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			isToolActive: () => false,
			advertisedPerCallModel: () => surface.advertisedPerCallModel,
		} as unknown as ToolSession;
		const taskTool = await TaskTool.create(toolSession);
		const evalTool = new EvalTool(toolSession);

		// Prime the applied signature so the later reapply exercises the
		// steady-state path instead of a first-ever apply, which always builds.
		await surface.applyActiveToolsByName(surface.getActiveToolNames());

		const frozen = surface.advertisedPerCallModel;
		expect(frozen?.roles).toEqual([
			{ role: "review", patterns: ["mock/target"] },
			{ role: "slow", patterns: ["mock/other"] },
		]);
		const taskDescription = taskTool.description;
		const evalDescription = evalTool.description;
		expect(taskDescription).toContain("`@review` → `mock/target`");
		expect(evalDescription).toContain("`@review` → `mock/target`");

		// A second omp instance rewrites the shared config.yml; this session
		// reloads it, but the frozen surface must not follow.
		settings.setModelRole("review", "mock/edited");
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([
			{ role: "review", patterns: ["mock/edited"] },
			{ role: "slow", patterns: ["mock/other"] },
		]);
		expect(surface.advertisedPerCallModel).toBe(frozen);
		expect(taskTool.description).toBe(taskDescription);
		expect(evalTool.description).toBe(evalDescription);

		// An ordinary tool reapply after a config reload must not rebuild the
		// base prompt or move the descriptions either.
		await surface.applyActiveToolsByName(surface.getActiveToolNames());
		expect(surface.advertisedPerCallModel).toBe(frozen);
		expect(taskTool.description).toBe(taskDescription);
		expect(evalTool.description).toBe(evalDescription);

		// A real base-prompt rebuild is what absorbs the edit.
		await surface.proposeHeadRefresh();
		expect(surface.advertisedPerCallModel?.roles).toEqual([
			{ role: "review", patterns: ["mock/edited"] },
			{ role: "slow", patterns: ["mock/other"] },
		]);
		expect(taskTool.description).not.toBe(taskDescription);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});
});

describe("per-call model grants", () => {
	it.each(rows)("%s → %p", (_name, expected, row = {}) => {
		const settings = Settings.isolated(row.settings ?? {});
		const { agentSource, agentModel, agentRemoved, parentModelPattern } = row;
		const grants: PerCallModelGrants = {
			settings: row.overlay ? settings.overlay(row.overlay, { derived: true }) : settings,
			agentName: "worker",
			agentSource,
			agentModel,
			agentRemoved,
			parentModelPattern,
		};
		const available = chat.filter(model => model !== row.unavailable);
		expect(approved(row.model ?? target, grants, { ...registry, getAvailable: () => available })).toBe(expected);
	});

	it.each([
		["openai/*", true],
		["openai/*:high", false],
		["@scope", true],
	] as const)("keeps the allowlist %s provider-scoped without splitting its suffix", (allow, expectedDirect) => {
		const direct = createMockModel({ provider: "openai", id: "gpt-5" });
		const routed = createMockModel({ provider: "openrouter", id: "openai/gpt-5" });
		const models = [direct, routed];
		const modelRegistry = { getAll: () => models, getAvailable: () => models };
		const settings = Settings.isolated({
			modelRoles: { review: "openrouter/openai/gpt-5", fast: "openai/gpt-5", scope: "openai/gpt-5" },
			"task.perCallModelAllow": [allow],
		});
		const grants = { settings, agentName: "worker" };
		expect(approved(routed, grants, modelRegistry)).toBe(false);
		expect(approved(direct, grants, modelRegistry)).toBe(expectedDirect);
		expect(getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles).not.toContainEqual({
			role: "review",
			patterns: ["openrouter/openai/gpt-5"],
		});
	});

	it("matches allowlist globs in linear time", () => {
		const long = createMockModel({ id: "a".repeat(40) });
		const models = [long];
		const modelRegistry = { getAll: () => models, getAvailable: () => models };
		const settings = Settings.isolated({
			modelRoles: { review: `mock/${long.id}` },
			"task.perCallModelAllow": [`mock/${"*a".repeat(12)}*b`, `mock/${"*a".repeat(12)}*`],
		});
		const started = performance.now();
		expect(approved(long, { settings, agentName: "worker" }, modelRegistry)).toBe(true);
		expect(performance.now() - started).toBeLessThan(1000);
	});

	it("does not advertise a suffixed catalog literal through its base's exact grant", () => {
		const base = createMockModel({ id: "worker" });
		const literal = createMockModel({ id: "worker:max" });
		const models = [base, literal];
		const modelRegistry = { getAll: () => models, getAvailable: () => models };
		const settings = Settings.isolated({
			modelRoles: { review: "mock/worker:max" },
			"task.perCallModelAllow": ["mock/worker"],
		});
		expect(approved(literal, { settings, agentName: "worker" }, modelRegistry)).toBe(false);
		expect(getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles).toEqual([]);
	});

	it.each([
		{ name: "with a registry", modelRegistry: registry },
		{ name: "without a registry", modelRegistry: undefined },
	])("advertises what an allowlisted alias role admits $name", ({ modelRegistry }) => {
		const settings = Settings.isolated({
			modelRoles: { review: "@smol:low", smol: "mock/target:high", slow: "mock/other" },
			"task.perCallModelAllow": ["@review"],
		});
		expect(getPerCallModelAdvertisement(settings, undefined, modelRegistry)).toEqual({
			roles: [{ role: "smol", patterns: ["mock/target:high"] }],
			allowlist: ["@review"],
			parentModelWithheld: false,
		});
		// A project glob must overlap the alias role's models, not the alias text.
		const narrowed = settings.overlay({ "task.perCallModelAllow": ["mock/t*"] }, { derived: true });
		expect(getPerCallModelAdvertisement(narrowed, undefined, modelRegistry).allowlist).toEqual(["@review"]);
	});

	it("never expands a glob-valued allowlisted role, even with an independent literal grant", () => {
		const settings = Settings.isolated({
			modelRoles: { review: "mock/target", scope: "mock/*" },
			"task.perCallModelAllow": ["@scope"],
		});
		expect(approved(target, { settings, agentName: "worker" })).toBe(false);
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([]);
	});

	it("keeps brackets literal in an exact allowlist", () => {
		const settings = Settings.isolated({
			modelRoles: { review: "mock/glm[1m], mock/glm1" },
			"task.perCallModelAllow": ["mock/glm[1m]"],
		});
		const grants = { settings, agentName: "worker" };
		expect(approved(bracketed, grants)).toBe(true);
		expect(approved(bracketImposter, grants)).toBe(false);
	});

	it("retains upstream pins when an allowlist expands a configured role", () => {
		const settings = Settings.isolated({
			modelRoles: {
				review: "openrouter/anthropic/claude-sonnet-4.5@anthropic:high",
				unpinned: "openrouter/anthropic/claude-sonnet-4.5",
			},
			"task.perCallModelAllow": ["@review"],
		});
		const grants = { settings, agentName: "worker" };
		expect(approved(pinnedSonnet, grants)).toBe(true);
		expect(approved(sonnet, grants)).toBe(false);
		expect(getPerCallModelAdvertisement(settings, undefined, registry).roles).toEqual([
			{ role: "review", patterns: ["openrouter/anthropic/claude-sonnet-4.5@anthropic:high"] },
		]);
	});

	it("invalidates approval and advertisement caches when role allowlist resolution changes", () => {
		const first = createMockModel({ id: "worker" });
		const second = createMockModel({ id: "worker:low" });
		let catalog = [first];
		const modelRegistry = { getAll: () => catalog, getAvailable: () => catalog };
		const settings = Settings.isolated({
			modelRoles: { review: "mock/worker, mock/worker:low", scope: "mock/worker:low" },
			"task.perCallModelAllow": ["@scope"],
		});
		const grants = { settings, agentName: "worker" };
		expect(approved(first, grants, modelRegistry)).toBe(true);
		expect(
			getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles.find(({ role }) => role === "review")
				?.patterns,
		).toEqual(["mock/worker", "mock/worker:low"]);

		// Every value is qualified: only the allowlist's full-catalog literal check adds this dependency.
		catalog = [second];
		expect(approved(first, grants, modelRegistry)).toBe(false);
		expect(approved(second, grants, modelRegistry)).toBe(true);
		expect(
			getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles.find(({ role }) => role === "review")
				?.patterns,
		).toEqual(["mock/worker:low"]);

		settings.setModelRole("scope", "mock/worker");
		expect(approved(second, grants, modelRegistry)).toBe(false);
		expect(getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles).toEqual([]);
		cfgTaskPerCallModelAllow.override(settings, ["mock/w*"]);
		expect(approved(second, grants, modelRegistry)).toBe(true);
		expect(
			getPerCallModelAdvertisement(settings, undefined, modelRegistry).roles.find(({ role }) => role === "review")
				?.patterns,
		).toContain("mock/worker:low");
	});

	it("a role removed from the operator's settings stops granting even when a child snapshotted it", () => {
		const root = Settings.isolated({ modelRoles: { review: "mock/target" } });
		// Spawn-time snapshot: the child copies the root's roles into its own overrides.
		const child = root.overlay({ modelRoles: { ...root.getModelRoles(), advisor: "mock/other" } }, { derived: true });
		root.setModelRole("review", undefined);
		const grandchild = child.overlay({}, { derived: true });
		expect(approved(target, { settings: grandchild, agentName: "worker" })).toBe(false);
	});

	it("honors roles and allowlists configured by an SDK host overlay", () => {
		const settings = Settings.isolated().overlay({
			modelRoles: { review: "mock/target, mock/other" },
			"task.perCallModelAllow": ["mock/target"],
		});
		const grants = { settings, agentName: "worker" };
		expect(approved(target, grants)).toBe(true);
		expect(approved(other, grants)).toBe(false);
	});

	it("resolves grants against spawn-time preferences while role and allowlist edits remain live", () => {
		const first = createMockModel({ id: "worker-a" });
		const second = createMockModel({ id: "worker-b" });
		const usageOrder = ["mock/worker-a", "mock/worker-b"];
		const settings = Settings.isolated(
			{ modelRoles: { review: "worker" } },
			{ storage: { getModelUsageOrder: () => usageOrder } as AgentStorage },
		);
		const grants: PerCallModelGrants = {
			settings,
			agentName: "worker",
			matchPreferences: structuredClone(getModelMatchPreferences(settings)),
		};
		const catalog = [first, second];
		const modelRegistry = { getAll: () => catalog, getAvailable: () => catalog };
		expect(approved(first, grants, modelRegistry)).toBe(true);
		usageOrder.reverse();
		expect(approved(first, grants, modelRegistry)).toBe(true);
		expect(approved(second, grants, modelRegistry)).toBe(false);
		cfgTaskPerCallModelAllow.override(settings, ["mock/worker-b"]);
		expect(approved(first, grants, modelRegistry)).toBe(false);
		cfgTaskPerCallModelAllow.override(settings, []);
		settings.setModelRole("review", undefined);
		expect(approved(first, grants, modelRegistry)).toBe(false);
	});

	it.each([
		{ only: ["anthropic", "google-vertex"] },
		{ order: ["anthropic", "google-vertex"] },
		{ only: ["anthropic"], allowFallbacks: true },
	])("does not collapse a parent's routing policy into a grant: %j", routing => {
		const model = { ...sonnet, compat: { ...sonnet.compat, openRouterRouting: routing } } as Model;
		expect(parentModelGrantPattern(model)).toBeUndefined();
	});

	it("captures a faithfully representable parent upstream pin", () => {
		expect(parentModelGrantPattern(pinnedSonnet)).toBe("openrouter/anthropic/claude-sonnet-4.5@anthropic");
	});

	it("treats an OpenRouter route variant and its base as separate grants", () => {
		const nitro = parseModelPattern("openrouter/anthropic/claude-sonnet-4.5:nitro", [sonnet]).model!;
		const nitroRole = Settings.isolated({ modelRoles: { fast: "openrouter/anthropic/claude-sonnet-4.5:nitro" } });
		const baseRole = Settings.isolated({ modelRoles: { fast: "openrouter/anthropic/claude-sonnet-4.5" } });
		expect(nitro.id).toBe("anthropic/claude-sonnet-4.5:nitro");
		expect(approved(nitro, { settings: nitroRole, agentName: "worker" })).toBe(true);
		expect(approved(sonnet, { settings: nitroRole, agentName: "worker" })).toBe(false);
		expect(approved(nitro, { settings: baseRole, agentName: "worker" })).toBe(false);
		expect(approved(sonnet, { settings: baseRole, agentName: "worker" })).toBe(true);
	});

	it("never trusts a project agent file that claims a user source", () => {
		const agent = parseAgent(
			"/project/.omp/agents/worker.md",
			["---", "name: worker", "description: Worker", "source: user", "model: mock/target", "---", "Work."].join(
				"\n",
			),
			"project",
		);
		const grants = {
			settings: Settings.isolated(),
			agentName: agent.name,
			agentModel: agent.model,
			agentSource: agent.source,
		};
		expect(approved(target, grants)).toBe(false);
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

// Repository settings are agent-writable, so they may narrow per-call grants but never widen them.
describe("project settings and per-call grants", () => {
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

	it("never grants through a project role, including one written mid-session", async () => {
		const settings = await load({ modelRoles: { review: "mock/target" } });
		writeRepositorySettings({ modelRoles: { smol: "mock/other", review: "mock/other" } });
		// Preflight reloads settings before every spawn.
		await settings.reloadFromDisk();
		expect(settings.getModelRole("smol")).toBe("mock/other");
		const grants = { settings, agentName: "worker" };
		expect(approved(other, grants)).toBe(false);
		// The operator's own value still grants beneath a project override of the same role.
		expect(approved(target, grants)).toBe(true);
		expect(getPerCallModelAdvertisement(settings).roles).toEqual([{ role: "review", patterns: ["mock/target"] }]);
	});

	it.each<{ operator: string[]; repository: string[]; admitted: string[] }>([
		{ operator: ["mock/target"], repository: ["mock/target", "mock/other"], admitted: ["target"] },
		{ operator: [], repository: ["mock/other"], admitted: ["other"] },
	])(
		"admits $admitted with operator allowlist $operator and project allowlist $repository",
		async ({ operator, repository, admitted }) => {
			const settings = await load(
				{ modelRoles: { review: "mock/target, mock/other" }, task: { perCallModelAllow: operator } },
				{ task: { perCallModelAllow: repository } },
			);
			const grants = { settings, agentName: "worker" };
			expect([target, other].filter(model => approved(model, grants)).map(model => model.id)).toEqual(admitted);
		},
	);

	it.each([
		{ operator: "off", repository: "on", task: false, evalCall: false },
		{ operator: "on", repository: "off", task: false, evalCall: false },
		{ operator: "on", repository: "eval", task: false, evalCall: true },
		{ operator: "eval", repository: "on", task: false, evalCall: true },
	])(
		"lets project task.perCallModel $repository only narrow operator $operator",
		async ({ operator, repository, task, evalCall }) => {
			const settings = await load({ task: { perCallModel: operator } }, { task: { perCallModel: repository } });
			expect(perCallModelEnabled(settings, "task")).toBe(task);
			expect(perCallModelEnabled(settings, "eval")).toBe(evalCall);
		},
	);

	it("drops the frontmatter grant of an agent the project disables", async () => {
		const settings = await load({}, { task: { disabledAgents: ["worker"] } });
		const grants = { settings, agentName: "worker", agentSource: "user" as const, agentModel: ["mock/target"] };
		expect(approved(target, grants)).toBe(false);
	});
});
