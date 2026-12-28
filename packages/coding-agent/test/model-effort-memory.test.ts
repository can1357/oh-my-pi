import { afterEach, describe, expect, it, vi } from "bun:test";
import { Effort, streamSimple } from "@oh-my-pi/pi-ai";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/agent-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { rebuildScopedModels } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { BTW_INJECT_MESSAGE_TYPE, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { savedUserLevel } from "@oh-my-pi/pi-coding-agent/session/model-controls";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { type SessionOptions, useSessionHarness } from "./helpers/agent-session-9";
import { bundled, SONNET, turn, useRetryFallbackHarness } from "./helpers/retry-fallback-harness";
import { toolSession } from "./helpers/ucodingagen7";

const GPT = "openai/gpt-5.6";
const OPUS = "anthropic/claude-opus-5-6";
const SONNET_55 = "anthropic/claude-sonnet-5-5";
const SONNET_45 = "anthropic/claude-sonnet-4-5";
/** Ladder ends at `high`. */
const HIGH_ONLY = "anthropic/claude-sonnet-4-6";

describe("effort remembered per model", () => {
	const h = useSessionHarness({ anthropic: "k", openai: "k", local: "k" });
	const retry = useRetryFallbackHarness();
	const dirs: TempDir[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		AgentStorage.close();
		for (const dir of dirs.splice(0)) dir.removeSync();
	});

	function database(): string {
		const dir = TempDir.createSync("pi-effort-memory-");
		dirs.push(dir);
		return dir.join("agent.db");
	}

	/** A session whose settings keep remembered efforts in `db`. */
	async function open(
		db: string,
		thinkingLevel: ConfiguredThinkingLevel,
		options: SessionOptions = {},
	): Promise<AgentSession> {
		const storage = await AgentStorage.open(db);
		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.getStorage = () => storage;
		return h.create({ model: bundled(GPT), settings, thinkingLevel, ...options }).session;
	}

	const go = (session: AgentSession, selector: string) => session.setModelTemporary(bundled(selector));

	it.each([
		{ source: "pick", remembered: true },
		{ source: "typed at launch", launch: true },
		{ source: "typed at launch over a saved pick", launch: true, previous: Effort.XHigh },
		{ source: "typed in selector", remembered: true },
		{ source: "role" },
		{ source: "role on current model" },
		{ source: "scope list" },
		{ source: "extension" },
		{ source: "agent" },
		{ source: "preset" },
		{ source: "resume" },
		{ source: "retry fallback" },
		{ source: "cap" },
	])("effort across switches and restarts: $source", async ({ source, remembered, launch, previous }) => {
		const db = database();
		const storage = await AgentStorage.open(db);
		const low = Effort.Low;
		if (previous) storage.rememberModelEffort(GPT, previous);
		const file = () => SessionManager.create(h.dir.path(), h.dir.path());
		let session = await open(db, launch ? low : Effort.High, {
			launchThinkingLevel: launch ? low : undefined,
			thinkingLevelChosen: launch,
			thinkingLevelCeiling: source === "cap" ? low : undefined,
			sessionManager: source === "resume" ? file() : undefined,
		});
		switch (source) {
			case "pick":
				session.pickThinkingLevel(low);
				break;
			case "typed in selector":
				await go(session, OPUS);
				await session.setModelTemporary(bundled(GPT), low);
				break;
			case "role":
				await go(session, OPUS);
				await session.setModelTemporary(bundled(GPT), low, { fromRole: true });
				break;
			case "role on current model":
				session.applyRoleThinkingLevel(low);
				break;
			case "scope list":
				await go(session, OPUS);
				await rebuildScopedModels(session, { models: [OPUS, `${GPT}:low`] }, h.registry, session.settings);
				await session.cycleModel();
				break;
			case "extension":
				session.setThinkingLevel(low);
				break;
			case "agent":
				await session.applyAgentModelChange({ effort: low });
				break;
			case "preset":
				session.restoreThinkingLevel(low);
				break;
			case "resume": {
				session.restoreThinkingLevel(low);
				const path = session.sessionFile!;
				await session.sessionManager.ensureOnDisk();
				await session.sessionManager.flush();
				session = await open(db, Effort.High, { sessionManager: file() });
				expect(await session.switchSession(path)).toBe(true);
				break;
			}
			case "retry fallback":
				session = retry.fallback({
					chains: [`${GPT}:low`],
					session: { thinkingLevel: Effort.High },
					respond: { [SONNET]: { throw: "overloaded_error: provider returned error 503" } },
				}).session;
				session.settings.getStorage = () => storage;
				await turn(session, "Fall back");
				break;
			case "cap":
				session.setThinkingLevel(Effort.High);
				break;
		}
		expect([session.model?.id, session.thinkingLevel]).toEqual([bundled(GPT).id, low]);
		expect(storage.getModelEffort(GPT)).toBe(remembered ? low : previous);
		await session.setModelTemporary(bundled(OPUS), Effort.Medium);
		await go(session, GPT);
		expect(session.thinkingLevel).toBe(remembered || launch ? low : Effort.Medium);
		AgentStorage.close();
		const restarted = await open(db, Effort.High, { model: bundled(OPUS) });
		await go(restarted, GPT);
		expect(restarted.thinkingLevel).toBe(remembered ? low : (previous ?? Effort.High));
	});

	it("gives each model back the level chosen for it", async () => {
		const session = await open(database(), Effort.High);
		session.pickThinkingLevel(Effort.XHigh);
		await go(session, OPUS);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
		session.pickThinkingLevel(Effort.Medium);

		await go(session, GPT);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
		await go(session, OPUS);
		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it("starts auto over on a model it is typed for, and remembers it there", async () => {
		const session = await open(database(), AUTO_THINKING, { model: bundled(OPUS) });
		vi.spyOn(session.agent, "prompt").mockResolvedValue(undefined);
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Max);
		await session.prompt("Implement a focused parser fix");
		expect(session.agent.state.thinkingLevel).toBe(Effort.Max);

		await session.setModelTemporary(bundled(SONNET_45), AUTO_THINKING);

		expect([session.autoResolvedThinkingLevel(), session.agent.state.thinkingLevel]).toEqual([
			undefined,
			Effort.High,
		]);
		expect<Record<string, unknown>>(session.sessionEfforts).toEqual({ [SONNET_45]: AUTO_THINKING });
		expect(session.settings.getStorage()?.getModelEffort(SONNET_45)).toBe(AUTO_THINKING);
	});

	it("remembers a level picked above a subagent's cap, and runs it when the user, not an agent, switches there", async () => {
		const db = database();
		const capped = { thinkingLevelCeiling: Effort.Medium };
		const child = await open(db, Effort.Low, { ...capped, model: bundled(OPUS) });
		child.pickThinkingLevel(Effort.XHigh);
		expect(child.thinkingLevel).toBe(Effort.XHigh);

		const main = await open(db, Effort.Low);
		await go(main, OPUS);
		expect(main.thinkingLevel).toBe(Effort.XHigh);

		const sibling = await open(db, Effort.Low, capped);
		expect(sibling.thinkingLevelOn(bundled(OPUS))).toBe(Effort.XHigh);
		await go(sibling, OPUS);
		expect(sibling.thinkingLevel).toBe(Effort.XHigh);

		const steered = await open(db, Effort.Low, capped);
		await steered.applyAgentModelChange({ kind: "task", patterns: [OPUS] });
		expect(steered.thinkingLevel).toBe(Effort.Medium);
		// Nothing is remembered for this model, and the user picked no level in this session.
		await go(steered, GPT);
		expect(steered.thinkingLevel).toBe(Effort.Medium);
	});

	it("keeps a capped subagent within its cap when an extension switches to a model with a remembered level", async () => {
		const db = database();
		const main = await open(db, Effort.Low, { model: bundled(OPUS) });
		main.pickThinkingLevel(Effort.XHigh);

		const sessionManager = SessionManager.inMemory(h.dir.path());
		let api: ExtensionAPI | undefined;
		const extensionRunner = await h.extensions(pi => {
			api = pi;
		}, sessionManager);
		const child = await open(db, Effort.Low, {
			thinkingLevelCeiling: Effort.Medium,
			sessionManager,
			extensionRunner,
		});
		await initializeExtensions(child, { reportSendError: vi.fn(), reportRuntimeError: vi.fn() });

		expect(await api?.setModel(bundled(OPUS))).toBe(true);
		expect([child.model?.id, child.thinkingLevel]).toEqual([bundled(OPUS).id, Effort.Medium]);
		expect(await api?.setModel(bundled(OPUS))).toBe(true);
		expect(child.thinkingLevel).toBe(Effort.Medium);
		// The extension's switch does not raise the cap for the user's next one, to a model without a remembered level.
		await go(child, GPT);
		expect(child.thinkingLevel).toBe(Effort.Medium);
	});

	it("records a remembered level as the user's when the session already runs at it", async () => {
		const db = database();
		const main = await open(db, Effort.Low, { model: bundled(OPUS) });
		main.pickThinkingLevel(Effort.High);

		const session = await open(db, Effort.High);
		expect(savedUserLevel(session.sessionManager)).toBeUndefined();
		await go(session, OPUS);

		expect(session.thinkingLevel).toBe(Effort.High);
		expect(savedUserLevel(session.sessionManager)).toBe(Effort.High);
	});

	it("does not remember a level an agent writes, nor persistent effort for a model without it", async () => {
		const session = await open(database(), Effort.Low, { model: bundled(OPUS) });
		await session.applyAgentModelChange({ effort: Effort.High });
		expect<Record<string, unknown>>(session.sessionEfforts).toEqual({});

		session.pickThinkingLevel(Effort.Persistent);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect<Record<string, unknown>>(session.sessionEfforts).toEqual({ [OPUS]: Effort.Medium });
	});

	it("carries the requested level back to the starting model when the user never chose one for it", async () => {
		const session = await open(database(), Effort.XHigh);
		await go(session, OPUS);
		session.pickThinkingLevel(Effort.Medium);

		await go(session, GPT);
		expect(session.thinkingLevel).toBe(Effort.Medium);
	});

	it.each<[string, (session: AgentSession) => Promise<unknown>]>([
		["setModel", session => session.setModel(bundled(OPUS))],
		["setModelTemporary", session => session.setModelTemporary(bundled(OPUS))],
		["cycleModel", session => session.cycleModel()],
		[
			"a scoped cycleModel",
			session => {
				session.setScopedModels([{ model: bundled(GPT) }, { model: bundled(OPUS) }]);
				return session.cycleModel();
			},
		],
	])("keeps a level the user picks while %s settles", async (_name, switchToOpus) => {
		const session = await open(database(), Effort.XHigh, { model: bundled(OPUS) });
		session.pickThinkingLevel(Effort.Medium);
		await go(session, GPT);
		vi.spyOn(h.registry, "getAvailable").mockReturnValue([bundled(GPT), bundled(OPUS)]);
		// The new model is announced once it is live, before the switch has settled.
		const unsubscribe = session.subscribe(event => {
			if (event.type === "model_changed") session.pickThinkingLevel(Effort.High);
		});

		await switchToOpus(session);
		unsubscribe();

		expect(session.model?.id).toBe(bundled(OPUS).id);
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it.each([
		["starting an idle turn", false],
		["joining a running turn", true],
	])("keeps the effort of a chillax aside %s for this session only", async (_name, queued) => {
		const model = SONNET_55;
		const db = database();
		const session = await open(db, Effort.High, { model: bundled(model), agent: { convertToLlm } });
		session.pickThinkingLevel(Effort.High);
		const passOn = () =>
			session.promptCustomMessage(
				{ customType: BTW_INJECT_MESSAGE_TYPE, content: "handle empty input", display: true, attribution: "user" },
				{
					keywordSource: "chillax, and handle empty input",
					...(queued && { streamingBehavior: "steer" as const }),
				},
			);
		let sent = false;
		if (queued) {
			session.agent.setOnBeforeYield(async () => {
				if (sent) return;
				sent = true;
				await passOn();
			});
			await session.prompt("refactor the parser");
		} else await passOn();
		expect(session.thinkingLevel).toBe(Effort.Low);

		expect((await AgentStorage.open(db)).getModelEffort(model)).toBe(Effort.High);
		await session.prompt("the next task");
		await go(session, GPT);
		await go(session, model);
		expect(session.thinkingLevel).toBe(Effort.Low);

		const later = await open(db, Effort.Medium);
		await go(later, model);
		expect(later.thinkingLevel).toBe(Effort.High);
	});

	it.each<{
		name: string;
		stored?: ConfiguredThinkingLevel;
		pick?: ConfiguredThinkingLevel;
		midTask?: boolean;
		back: ConfiguredThinkingLevel;
	}>([
		{ name: "a level never picked", back: Effort.Low },
		{ name: "a level picked in an earlier session", stored: Effort.High, back: Effort.Low },
		// The session starts at a pinned level no pick set, as a role's.
		{ name: "a pinned level over auto picked in an earlier session", stored: AUTO_THINKING, back: Effort.Low },
		{ name: "a pinned level over off picked in an earlier session", stored: "off", back: Effort.Low },
		{ name: "a picked level", pick: Effort.High, back: Effort.Low },
		{ name: "a picked level, while its task still runs", pick: Effort.High, midTask: true, back: Effort.Low },
		{ name: "auto", pick: AUTO_THINKING, back: AUTO_THINKING },
		{ name: "off", pick: "off", back: "off" },
	])("switches back after chillax on $name at $back", async ({ stored, pick, midTask, back }) => {
		const db = database();
		if (stored) (await AgentStorage.open(db)).rememberModelEffort(SONNET_55, stored);
		const session = await open(db, Effort.High, { model: bundled(SONNET_55), agent: { convertToLlm } });
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);
		if (pick) session.pickThinkingLevel(pick);
		let switched = false;
		const thereAndBack = async () => {
			if (switched) return;
			switched = true;
			await go(session, GPT);
			// Another model's level must not follow the session back.
			session.pickThinkingLevel(Effort.XHigh);
			await go(session, SONNET_55);
		};
		if (midTask) session.agent.setOnBeforeYield(thereAndBack);
		await session.prompt("chillax, wrap it up");
		if (!midTask) {
			await session.prompt("the next task");
			await thereAndBack();
		}
		expect(switched).toBe(true);
		expect(session.configuredThinkingLevel()).toBe(back);
		expect<unknown>((await AgentStorage.open(db)).getModelEffort(SONNET_55)).toBe(stored ?? pick);
	});

	it.each<{ entry: string; own: ConfiguredThinkingLevel; back: ConfiguredThinkingLevel; twice?: boolean }>([
		{ entry: "off", own: "off", back: "off" },
		{ entry: "auto", own: AUTO_THINKING, back: AUTO_THINKING },
		{ entry: "auto", own: AUTO_THINKING, back: AUTO_THINKING, twice: true },
		{ entry: "off", own: Effort.High, back: Effort.Low },
	])("returns at $back to a model picked at $own after chillax in a role at $entry", async row => {
		const { entry, own, back, twice } = row;
		const session = await open(database(), Effort.High, { model: bundled(SONNET_55), agent: { convertToLlm } });
		vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);
		session.pickThinkingLevel(own);
		await go(session, GPT);
		session.pickThinkingLevel(Effort.High);
		session.settings.setModelRole("default", GPT);
		session.settings.setModelRole("smol", `${SONNET_55}:${entry}`);
		await session.cycleRoleModels(["default", "smol"]);
		expect(session.configuredThinkingLevel()).toBe(entry as ConfiguredThinkingLevel);
		await session.prompt("chillax, wrap it up");
		if (twice) await session.prompt("chillax, and stop there");

		await go(session, GPT);
		await go(session, SONNET_55);
		expect(session.configuredThinkingLevel()).toBe(back);
	});

	it("returns to a level picked after chillax", async () => {
		const db = database();
		const session = await open(db, Effort.High, { model: bundled(SONNET_55), agent: { convertToLlm } });
		session.pickThinkingLevel(Effort.High);
		await session.prompt("chillax, wrap it up");
		session.pickThinkingLevel(Effort.Medium);
		await go(session, GPT);
		await go(session, SONNET_55);
		expect(session.thinkingLevel).toBe(Effort.Medium);
		expect((await AgentStorage.open(db)).getModelEffort(SONNET_55)).toBe(Effort.Medium);
	});

	async function acpClient(session: AgentSession) {
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async () => {},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const acp = new AcpAgent(connection, async () => session);
		await acp.initialize({ protocolVersion: 1, clientCapabilities: {} });
		const { sessionId } = await acp.newSession({ cwd: h.dir.path(), mcpServers: [] });
		return { acp, sessionId };
	}

	it.each([
		["once", false],
		["again after the plan role was set below it", true],
	])(
		"returns to the picked level after an ACP client leaves the plan mode chillax was said in %s",
		async (_, again) => {
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"plan.enabled": true,
				modelRoles: { plan: `${OPUS}:medium` },
			});
			const { session } = h.create({
				model: bundled(OPUS),
				settings,
				thinkingLevel: Effort.Medium,
				agent: { convertToLlm },
				sessionManager: SessionManager.inMemory(h.dir.path()),
			});
			session.pickThinkingLevel(Effort.High);
			const { acp, sessionId } = await acpClient(session);
			try {
				await acp.setSessionMode({ sessionId, modeId: "plan" });
				expect(session.thinkingLevel).toBe(Effort.Medium);
				await session.prompt("chillax, plan the change");
				expect(session.thinkingLevel).toBe(Effort.Low);
				if (again) {
					// What a plan role edited to `:minimal` does to the running model.
					session.restoreThinkingLevel(Effort.Minimal);
					await session.prompt("chillax, plan the rest");
				}
				await acp.setSessionMode({ sessionId, modeId: "default" });
				expect(session.selectedThinkingLevel()).toBe(Effort.High);

				await go(session, GPT);
				session.pickThinkingLevel(Effort.XHigh);
				await go(session, OPUS);
				expect(session.thinkingLevel).toBe(Effort.High);
			} finally {
				await acp.dispose();
			}
		},
	);

	it("returns at auto to a model chillax was said on before, in and after plan mode", async () => {
		const { session } = h.create({
			model: bundled(SONNET_55),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"plan.enabled": true,
				modelRoles: { default: GPT, smol: `${SONNET_55}:auto`, plan: `${SONNET_55}:medium` },
			}),
			thinkingLevel: Effort.High,
			agent: { convertToLlm },
			sessionManager: SessionManager.inMemory(h.dir.path()),
		});
		session.pickThinkingLevel(AUTO_THINKING);
		await go(session, GPT);
		session.pickThinkingLevel(Effort.High);
		await session.cycleRoleModels(["default", "smol"]);
		const { acp, sessionId } = await acpClient(session);
		try {
			await session.prompt("chillax, wrap it up");
			await acp.setSessionMode({ sessionId, modeId: "plan" });
			expect(session.selectedThinkingLevel()).toBe(Effort.Medium);
			await session.prompt("chillax, plan the change");
			await acp.setSessionMode({ sessionId, modeId: "default" });
			await session.prompt("chillax, and stop there");

			await go(session, GPT);
			await go(session, SONNET_55);
			expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
		} finally {
			await acp.dispose();
		}
	});

	it("returns at the lowest level to an ACP plan model whose role names it, also after an earlier chillax", async () => {
		const { session } = h.create({
			model: bundled(SONNET_55),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"plan.enabled": true,
				modelRoles: { default: GPT, smol: `${SONNET_55}:auto`, plan: `${SONNET_55}:low` },
			}),
			thinkingLevel: Effort.High,
			agent: { convertToLlm },
			sessionManager: SessionManager.inMemory(h.dir.path()),
		});
		session.pickThinkingLevel(AUTO_THINKING);
		await go(session, GPT);
		session.pickThinkingLevel(Effort.High);
		await session.cycleRoleModels(["default", "smol"]);
		const { acp, sessionId } = await acpClient(session);
		try {
			await session.prompt("chillax, wrap it up");
			await go(session, GPT);
			await acp.setSessionMode({ sessionId, modeId: "plan" });
			expect([session.model?.id, session.selectedThinkingLevel()]).toEqual([bundled(SONNET_55).id, Effort.Low]);
			await session.prompt("chillax, plan the change");
			await acp.setSessionMode({ sessionId, modeId: "default" });
			expect(session.model?.id).toBe(bundled(GPT).id);

			await go(session, SONNET_55);
			expect(session.configuredThinkingLevel()).toBe(Effort.Low);
		} finally {
			await acp.dispose();
		}
	});

	it("cycles a model scope to the chosen level, unless the scope entry names one", async () => {
		const registry = h.registry;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			defaultThinkingLevel: Effort.High,
			enabledModels: [GPT, OPUS, `${SONNET}:low`],
		});
		const { session } = h.create({ model: bundled(OPUS), settings, thinkingLevel: Effort.High });
		await rebuildScopedModels(session, parseArgs([]), registry, settings);
		expect(session.scopedModels).toHaveLength(3);
		session.pickThinkingLevel(Effort.Medium);
		await go(session, GPT);
		session.pickThinkingLevel(Effort.XHigh);

		await session.cycleModel();
		expect([session.model?.id, session.thinkingLevel]).toEqual([bundled(OPUS).id, Effort.Medium]);
		await session.cycleModel();
		expect([session.model?.id, session.thinkingLevel]).toEqual([bundled(SONNET).id, Effort.Low]);
	});

	it("runs a scope entry at the level it names after a model remembered on auto", async () => {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			defaultThinkingLevel: Effort.High,
			enabledModels: [OPUS, GPT, `${SONNET}:low`],
		});
		const { session } = h.create({ model: bundled(GPT), settings, thinkingLevel: Effort.High });
		await rebuildScopedModels(session, parseArgs([]), h.registry, settings);
		session.pickThinkingLevel(AUTO_THINKING);
		await session.setModelTemporary(bundled(OPUS), Effort.High);

		await session.cycleModel();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(GPT).id, AUTO_THINKING]);
		await session.cycleModel();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(SONNET).id, Effort.Low]);
	});

	it.each([
		{ names: "an exact selector", entry: `${GPT}:auto` },
		{ names: "a glob", entry: "openai/gpt-5.[6]:auto" },
		{ names: "a role", entry: "@smol" },
	])("cycles to auto over the remembered level when $names in the scope names it", async ({ entry }) => {
		const session = await open(database(), Effort.High);
		session.pickThinkingLevel(Effort.Medium);
		await go(session, OPUS);
		session.settings.setModelRole("smol", `${GPT}:auto`);
		await rebuildScopedModels(session, { models: [OPUS, entry] }, h.registry, session.settings);

		await session.cycleModel();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(GPT).id, AUTO_THINKING]);
	});

	it.each([
		{ entry: `${OPUS}:inherit`, remembered: Effort.Medium, runs: Effort.Medium },
		{ entry: `${OPUS}:inherit`, remembered: undefined, runs: AUTO_THINKING },
		{ entry: "anthropic/claude-opus-5-[6]:inherit", remembered: Effort.Medium, runs: Effort.Medium },
		{ entry: "@smol", remembered: Effort.Medium, runs: Effort.Medium },
	])("cycles from auto to the scope entry $entry, remembered at $remembered, at $runs", async row => {
		const db = database();
		if (row.remembered) (await AgentStorage.open(db)).rememberModelEffort(OPUS, row.remembered);
		const session = await open(db, AUTO_THINKING);
		session.settings.setModelRole("smol", `${OPUS}:inherit`);
		await rebuildScopedModels(session, { models: [GPT, row.entry] }, h.registry, session.settings);

		await session.cycleModel();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(OPUS).id, row.runs]);
		// The next entry starts from what was asked for on this one.
		await session.cycleModel();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(GPT).id, row.runs]);
	});

	it("cycles to a scope entry @role:inherit at the role's own level", async () => {
		const session = await open(database(), AUTO_THINKING);
		session.settings.setModelRole("smol", `${OPUS}:low`);
		await rebuildScopedModels(session, { models: [GPT, "@smol:inherit"] }, h.registry, session.settings);

		await session.cycleModel();
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(OPUS).id, Effort.Low]);
	});

	it("cycles to a role whose selector ends in :inherit at the remembered level", async () => {
		const session = await open(database(), Effort.High, { model: bundled(OPUS) });
		session.pickThinkingLevel(Effort.Medium);
		await go(session, GPT);
		session.setThinkingLevel(AUTO_THINKING);
		session.settings.setModelRole("default", GPT);
		session.settings.setModelRole("smol", `${OPUS}:inherit`);

		await session.cycleRoleModels(["default", "smol"]);
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(OPUS).id, Effort.Medium]);
	});

	it.each([
		{ model: `${OPUS}:low`, own: Effort.Medium, remembered: Effort.XHigh, runs: Effort.Low },
		{ model: OPUS, own: Effort.Medium, remembered: Effort.XHigh, runs: Effort.Medium },
		{ model: OPUS, own: undefined, remembered: Effort.XHigh, runs: Effort.XHigh },
		{ model: OPUS, own: undefined, remembered: undefined, runs: AUTO_THINKING },
	])("moves an agent on auto to the kind $model, own level $own, written with :inherit, at $runs", async row => {
		const db = database();
		if (row.remembered) (await AgentStorage.open(db)).rememberModelEffort(OPUS, row.remembered);
		const session = await open(db, AUTO_THINKING);
		const agentRegistry = new AgentRegistry();
		agentRegistry.register({ id: "Worker", displayName: "Worker", kind: "sub", session });
		const caller = toolSession(h.dir.path(), {
			settings: session.settings,
			agentRegistry,
			getAgentId: () => "Worker",
			getAgentSession: () => session,
			getSessionSpawns: () => "*",
			getSessionAgents: () => [
				{
					name: "helper",
					description: "Helper",
					systemPrompt: "Help",
					source: "user",
					model: [row.model],
					thinkingLevel: row.own,
				},
			],
		});

		await new AgentProtocolHandler().write(parseInternalUrl("agent://Worker/model"), "helper:inherit", {
			session: caller,
		});
		expect([session.model?.id, session.configuredThinkingLevel()]).toEqual([bundled(OPUS).id, row.runs]);
	});

	it("sends each routed model its own level", async () => {
		const bodies: Array<Record<string, unknown>> = [];
		using server = Bun.serve({
			port: 0,
			async fetch(request) {
				bodies.push((await request.json()) as Record<string, unknown>);
				return new Response('{"error":{"message":"stop"}}', { status: 400 });
			},
		});
		const row = (id: string) =>
			`      - { id: "${id}", reasoning: true, contextWindow: 200000, maxTokens: 32000, input: [text], thinking: { mode: effort, efforts: [low, medium, high, xhigh] } }\n`;
		const file = h.dir.join("routed.yml");
		await Bun.write(
			file,
			`providers:\n  local:\n    baseUrl: http://127.0.0.1:${server.port}/v1\n    api: openai-completions\n    apiKey: k\n    models:\n${row("gw/anthropic/claude-opus-5-6")}${row("gw/openai/gpt-5.6")}`,
		);
		const modelRegistry = new ModelRegistry(h.auth, file);
		const opus = modelRegistry.find("local", "gw/anthropic/claude-opus-5-6")!;
		const gpt = modelRegistry.find("local", "gw/openai/gpt-5.6")!;
		const session = await open(database(), Effort.High, { model: gpt, modelRegistry });
		session.pickThinkingLevel(Effort.XHigh);
		await session.setModelTemporary(opus);
		session.pickThinkingLevel(Effort.Medium);
		for (const target of [gpt, opus]) {
			await session.setModelTemporary(target);
			const stream = streamSimple(
				session.model!,
				{ systemPrompt: ["t"], messages: [{ role: "user", content: "hi", timestamp: 1 }] },
				{ apiKey: "k", reasoning: session.agent.state.thinkingLevel },
			);
			for await (const _ of stream);
		}

		expect(bodies.map(body => [body.model, body.reasoning_effort])).toEqual([
			["gw/openai/gpt-5.6", "xhigh"],
			["gw/anthropic/claude-opus-5-6", "medium"],
		]);
	});

	it("remembers a choice after a restart, in a session that runs on auto", async () => {
		const db = database();
		const first = await open(db, Effort.XHigh, { model: bundled(OPUS) });
		first.pickThinkingLevel(Effort.Medium);
		await first.dispose();
		AgentStorage.close();

		const second = await open(db, AUTO_THINKING);
		// Never chosen anywhere: stays on what the session asks for.
		await go(second, SONNET);
		expect(second.configuredThinkingLevel()).toBe(AUTO_THINKING);
		await go(second, OPUS);
		expect(second.configuredThinkingLevel()).toBe(Effort.Medium);
	});

	describe("in a session without a model", () => {
		async function openAfterOpusAtMedium(): Promise<AgentSession> {
			const db = database();
			const earlier = await open(db, Effort.High, { model: bundled(OPUS) });
			earlier.pickThinkingLevel(Effort.Medium);
			const session = await open(db, Effort.High, { agent: { initialState: { model: undefined } } });
			expect(session.model).toBeUndefined();
			return session;
		}

		it("starts the first model the user picks at its remembered level, as the picker shows", async () => {
			const session = await openAfterOpusAtMedium();
			expect(session.thinkingLevelOn(bundled(OPUS))).toBe(Effort.Medium);
			await go(session, OPUS);
			expect(session.thinkingLevel).toBe(Effort.Medium);
		});

		it("starts the default model a sign-in brings at the session's level", async () => {
			const session = await openAfterOpusAtMedium();
			session.settings.setModelRole("default", OPUS);
			vi.spyOn(h.registry, "refreshProvider").mockResolvedValue(undefined);
			await session.refreshAfterLogin("anthropic");
			expect([session.model?.id, session.thinkingLevel]).toEqual([bundled(OPUS).id, Effort.High]);
		});
	});

	it("starts a switch out of a detour at the remembered level, else at the one from before it", async () => {
		const session = await open(database(), Effort.XHigh, { model: bundled(OPUS) });
		session.pickThinkingLevel(Effort.Medium);
		// A role that runs the same model at its own level, then the model picked without one.
		session.applyRoleThinkingLevel(Effort.Low);
		await session.setModelTemporary(bundled(OPUS), undefined, { startFromThinkingLevel: Effort.Max });
		expect(session.thinkingLevel).toBe(Effort.Medium);
		await session.setModelTemporary(bundled(GPT), undefined, { startFromThinkingLevel: Effort.High });
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it("keeps each open session's own choice, and gives the newest one to the next session", async () => {
		const db = database();
		const a = await open(db, Effort.High);
		const b = await open(db, Effort.High);
		await go(a, OPUS);
		a.pickThinkingLevel(Effort.Medium);
		await go(b, OPUS);
		b.pickThinkingLevel(Effort.Max);

		await go(a, GPT);
		await go(a, OPUS);
		expect(a.thinkingLevel).toBe(Effort.Medium);
		const c = await open(db, Effort.High);
		await go(c, OPUS);
		expect(c.thinkingLevel).toBe(Effort.Max);
	});

	it("does not remember a level nobody chose for the model", async () => {
		const db = database();
		const first = await open(db, Effort.High);
		await first.setModelTemporary(bundled(OPUS), Effort.Low, { fromRole: true });
		first.setThinkingLevel(Effort.Max);

		const second = await open(db, Effort.High);
		await go(second, OPUS);
		expect(second.thinkingLevel).toBe(Effort.High);
	});

	it("fits a remembered level the model does not support and still remembers it as chosen", async () => {
		const db = database();
		const session = await open(db, Effort.Low);
		await session.setModelTemporary(bundled(HIGH_ONLY), Effort.XHigh);
		await go(session, GPT);
		await go(session, HIGH_ONLY);

		expect(session.thinkingLevel).toBe(Effort.High);
		expect(session.requestedThinkingLevel()).toBe(Effort.XHigh);
	});

	it("resumes at the saved and requested levels, then takes the newest choice from any session", async () => {
		const db = database();
		const file = () => SessionManager.create(h.dir.path(), h.dir.path());
		const saved = await open(db, Effort.High, { model: bundled(HIGH_ONLY), sessionManager: file() });
		await saved.setModelTemporary(bundled(OPUS), Effort.Medium);
		await saved.setModelTemporary(bundled(HIGH_ONLY), Effort.Max);
		await saved.setModelTemporary(bundled(SONNET), Effort.High);
		// Runs at high before and after: only the request changes, and the session file has to say so.
		await go(saved, HIGH_ONLY);
		expect([saved.thinkingLevel, saved.requestedThinkingLevel()]).toEqual([Effort.High, Effort.Max]);
		const path = saved.sessionFile!;
		await saved.sessionManager.ensureOnDisk();
		await saved.sessionManager.flush();
		const other = await open(db, Effort.High, { model: bundled(OPUS) });
		other.pickThinkingLevel(Effort.XHigh);

		const resumed = await open(db, Effort.Low, { sessionManager: file() });
		expect(await resumed.switchSession(path)).toBe(true);
		expect(resumed.model?.id).toBe(bundled(HIGH_ONLY).id);
		expect([resumed.thinkingLevel, resumed.requestedThinkingLevel()]).toEqual([Effort.High, Effort.Max]);
		expect(resumed.sessionEfforts).toEqual({});
		// Nobody chose a level for GPT, so it starts from the restored request.
		await go(resumed, GPT);
		expect(resumed.requestedThinkingLevel()).toBe(Effort.Max);
		await go(resumed, OPUS);
		expect(resumed.thinkingLevel).toBe(Effort.XHigh);
	});

	it("keeps the current level when the current model is picked again", async () => {
		const session = await open(database(), Effort.High, { model: bundled(OPUS) });
		session.pickThinkingLevel(Effort.Medium);
		session.setThinkingLevel(Effort.XHigh);
		await go(session, OPUS);
		expect(session.thinkingLevel).toBe(Effort.XHigh);
	});

	it("predicts for a picker the level the switch then applies", async () => {
		const session = await open(database(), Effort.XHigh);
		await go(session, OPUS);
		session.pickThinkingLevel(Effort.Medium);
		for (const selector of [GPT, OPUS, SONNET]) {
			const shown = session.thinkingLevelOn(bundled(selector));
			await go(session, selector);
			expect(session.configuredThinkingLevel()).toBe(shown);
		}
	});
});

describe("effort memory and retry fallbacks", () => {
	const h = useRetryFallbackHarness();

	it("does not take a fallback's own level for the user's choice", async () => {
		const { session } = h.fallback({
			chains: [`${GPT}:low`],
			session: { thinkingLevel: Effort.High },
			respond: { [SONNET]: { throw: "overloaded_error: provider returned error 503" } },
		});
		await turn(session, "Fall back");
		expect(session.thinkingLevel).toBe(Effort.Low);

		await session.setModelTemporary(bundled(OPUS));
		await session.setModelTemporary(bundled(GPT));
		expect(session.thinkingLevel).toBe(Effort.High);
	});

	it.each([
		{ chosen: undefined, returnsAt: Effort.Max, remembered: {} },
		{ chosen: Effort.Low, returnsAt: Effort.Low, remembered: { [HIGH_ONLY]: Effort.Low } },
	])("remembers only the level picked on a fallback ($chosen), not the one its return restores", async row => {
		const { session, requested } = h.fallback({
			model: OPUS,
			chains: [HIGH_ONLY],
			session: { thinkingLevel: Effort.Max },
			respond: { [OPUS]: [{ throw: "rate limit exceeded retry-after-ms=200" }] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await turn(session, "Fall back");
		expect(requested.at(-1)).toBe(HIGH_ONLY);
		if (row.chosen) session.pickThinkingLevel(row.chosen);

		now += 60_000;
		await turn(session, "Return");
		expect([requested.at(-1), session.configuredThinkingLevel()]).toEqual([OPUS, row.returnsAt]);
		expect<Record<string, unknown>>(session.sessionEfforts).toEqual(row.remembered);
	});

	it.each([
		{ returned: true, fallbackLevel: Effort.High },
		{ returned: false, fallbackLevel: Effort.High },
		// Already at the lowest level, so chillax changes nothing there.
		{ returned: false, fallbackLevel: Effort.Low },
	])(
		"lowers only the fallback chillax was said on, picked at $fallbackLevel (primary returned: $returned)",
		async ({ returned, fallbackLevel }) => {
			const { session, requested } = h.fallback({
				model: HIGH_ONLY,
				chains: [OPUS],
				session: { thinkingLevel: Effort.Medium },
				respond: { [HIGH_ONLY]: [{ throw: "rate limit exceeded retry-after-ms=200" }] },
			});
			await session.setModelTemporary(bundled(OPUS));
			session.pickThinkingLevel(fallbackLevel);
			await session.setModelTemporary(bundled(HIGH_ONLY));
			session.pickThinkingLevel(Effort.High);
			let now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now);
			await turn(session, "Fall back");
			await turn(session, "chillax, wrap it up");
			expect([requested.at(-1), session.thinkingLevel]).toEqual([OPUS, Effort.Low]);
			if (returned) {
				now += 60_000;
				await turn(session, "Return");
				// The request stays lowered, and the primary returns at it.
				expect([requested.at(-1), session.thinkingLevel]).toEqual([HIGH_ONLY, Effort.Low]);
			} else await turn(session, "The next task");

			await session.setModelTemporary(bundled(GPT));
			await session.setModelTemporary(bundled(HIGH_ONLY));
			expect(session.thinkingLevel).toBe(Effort.High);
			await session.setModelTemporary(bundled(OPUS));
			expect(session.thinkingLevel).toBe(Effort.Low);
		},
	);

	it.each<ConfiguredThinkingLevel>(["off", AUTO_THINKING])(
		"keeps %s picked on a fallback that chillax lowered at the primary's request",
		async own => {
			const { session, requested } = h.fallback({
				model: HIGH_ONLY,
				chains: [SONNET_55],
				session: { thinkingLevel: Effort.Medium },
				respond: { [HIGH_ONLY]: [{ throw: "rate limit exceeded retry-after-ms=200" }] },
			});
			await session.setModelTemporary(bundled(SONNET_55));
			session.pickThinkingLevel(own);
			await session.setModelTemporary(bundled(HIGH_ONLY));
			session.pickThinkingLevel(Effort.High);
			await turn(session, "Fall back");
			expect(requested.at(-1)).toBe(SONNET_55);
			await turn(session, "chillax, wrap it up");
			expect(session.requestedThinkingLevel()).toBe(Effort.Low);

			await session.setModelTemporary(bundled(GPT));
			await session.setModelTemporary(bundled(SONNET_55));
			expect(session.requestedThinkingLevel()).toBe(own);
		},
	);

	it("keeps a level chillax lowered on a model whose fallback chain came back to it at another level", async () => {
		const limited = { throw: "rate limit exceeded retry-after-ms=200" };
		const { session, requested } = h.fallback({
			model: SONNET_55,
			chains: [OPUS, `${SONNET_55}:medium`],
			settings: { "retry.fallbackRevertPolicy": "never" },
			session: { thinkingLevel: Effort.High },
			respond: { [SONNET_55]: [limited], [OPUS]: [{ content: ["ok"] }, limited] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		session.pickThinkingLevel(AUTO_THINKING);
		// An extension pins the level: auto stays the user's pick for the model.
		session.setThinkingLevel(Effort.High);
		await turn(session, "Fall back");
		expect(requested.at(-1)).toBe(OPUS);
		now += 60_000;
		await turn(session, "Fall back again");
		expect([requested.at(-1), session.thinkingLevel]).toEqual([SONNET_55, Effort.Medium]);
		await turn(session, "chillax, wrap it up");

		await session.setModelTemporary(bundled(GPT));
		await session.setModelTemporary(bundled(SONNET_55));
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it("keeps a level chillax lowered on the primary itself through a pick on its fallback", async () => {
		const { session, requested } = h.fallback({
			model: SONNET_55,
			chains: [OPUS],
			session: { thinkingLevel: Effort.Medium },
			respond: { [SONNET_55]: [{ content: ["ok"] }, { throw: "rate limit exceeded retry-after-ms=200" }] },
		});
		session.pickThinkingLevel(Effort.High);
		await turn(session, "chillax, wrap it up");
		await turn(session, "Fall back");
		expect([requested.at(-1), session.thinkingLevel]).toEqual([OPUS, Effort.Low]);
		session.pickThinkingLevel(Effort.Medium);

		await session.setModelTemporary(bundled(GPT));
		await session.setModelTemporary(bundled(SONNET_55));
		expect(session.thinkingLevel).toBe(Effort.Low);
	});

	it("lowers a model again when its fallback chain came back to it at an entry naming the lowest level", async () => {
		const limited = { throw: "rate limit exceeded retry-after-ms=200" };
		const { session, requested } = h.fallback({
			model: SONNET_55,
			// Runs at `low`, the lowest level the model has.
			chains: [OPUS, `${SONNET_55}:minimal`],
			settings: { "retry.fallbackRevertPolicy": "never" },
			session: { thinkingLevel: Effort.Medium },
			respond: { [SONNET_55]: [{ content: ["ok"] }, limited], [OPUS]: [{ content: ["ok"] }, limited] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		session.pickThinkingLevel(AUTO_THINKING);
		await session.setModelTemporary(bundled(GPT));
		session.pickThinkingLevel(Effort.High);
		session.settings.setModelRole("default", GPT);
		session.settings.setModelRole("smol", `${SONNET_55}:auto`);
		await session.cycleRoleModels(["default", "smol"]);
		await turn(session, "chillax, wrap it up");
		await turn(session, "Fall back");
		expect(requested.at(-1)).toBe(OPUS);
		now += 60_000;
		await turn(session, "Fall back again");
		expect([requested.at(-1), session.selectedThinkingLevel()]).toEqual([SONNET_55, Effort.Low]);
		await turn(session, "chillax, and stop there");

		await session.setModelTemporary(bundled(GPT));
		await session.setModelTemporary(bundled(SONNET_55));
		expect(session.configuredThinkingLevel()).toBe(Effort.Low);
	});

	it("returns at auto to a model chillax was said on before and after a retry fallback", async () => {
		const { session, requested } = h.fallback({
			model: SONNET_55,
			chains: [OPUS],
			session: { thinkingLevel: Effort.Medium },
			respond: { [SONNET_55]: [{ content: ["ok"] }, { throw: "rate limit exceeded retry-after-ms=200" }] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		session.pickThinkingLevel(AUTO_THINKING);
		await session.setModelTemporary(bundled(GPT));
		session.pickThinkingLevel(Effort.High);
		session.settings.setModelRole("default", GPT);
		session.settings.setModelRole("smol", `${SONNET_55}:auto`);
		await session.cycleRoleModels(["default", "smol"]);
		await turn(session, "chillax, wrap it up");
		await turn(session, "Fall back");
		expect(requested.at(-1)).toBe(OPUS);
		now += 60_000;
		await turn(session, "chillax, and stop there");
		expect(requested.at(-1)).toBe(SONNET_55);

		await session.setModelTemporary(bundled(GPT));
		await session.setModelTemporary(bundled(SONNET_55));
		expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});
});
