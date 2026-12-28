/**
 * Per-agent prewalk resolution in `runSubprocess`: the agent definition's
 * `prewalk` frontmatter and the `task.agentPrewalk` settings override decide
 * whether the spawned session gets a `prewalk` hand-off config, which target
 * model it resolves to, and when the hand-off is skipped.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import type { PrewalkRoute } from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentPrewalk, cfgTaskPrewalk } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import {
	bundledModel,
	executorOptions,
	fakeModelRegistry,
	fakeSession,
	mockCreateAgentSession,
	selectorOf,
	spawnWith,
	taskAgent,
	yieldEnd,
	yieldingSession,
} from "../helpers/ucodingagen9";

const primary = bundledModel("anthropic", "claude-sonnet-4-5");
const target = bundledModel("anthropic", "claude-sonnet-4-6");
const P = selectorOf(primary);
const T = selectorOf(target);

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runSubprocess per-agent prewalk", () => {
	function spawn(agent: Partial<AgentDefinition>, settings = Settings.isolated(), fake = yieldingSession()) {
		return spawnWith(
			{
				settings,
				modelRegistry: fakeModelRegistry([primary, target]),
				agent: { ...taskAgent, model: [P], ...agent },
			},
			fake,
		);
	}
	const withSmol = (configure?: (settings: Settings) => void) => {
		const settings = Settings.isolated();
		settings.setModelRole("smol", T);
		configure?.(settings);
		return settings;
	};

	const withTools = (tools: string[]): Partial<AgentDefinition> => ({ prewalk: T, tools });

	it.each([
		{
			name: "resolves a frontmatter pattern",
			agent: { prewalk: T },
			settings: () => Settings.isolated(),
			armed: true,
		},
		{
			name: "resolves prewalk: true through the smol role",
			agent: { prewalk: true },
			settings: () => withSmol(),
			armed: true,
		},
		{
			name: "task.agentPrewalk 'off' disables a frontmatter prewalk",
			agent: { prewalk: T },
			settings: () => {
				const settings = Settings.isolated();
				cfgTaskAgentPrewalk.set(settings, { task: "off" });
				return settings;
			},
			armed: false,
		},
		{
			name: "task.agentPrewalk 'on' enables it without frontmatter",
			agent: {},
			settings: () => withSmol(s => cfgTaskAgentPrewalk.set(s, { task: "on" })),
			armed: true,
		},
		{
			name: "task.prewalk arms the generic task agent",
			agent: {},
			settings: () => withSmol(s => cfgTaskPrewalk.set(s, true)),
			armed: true,
		},
		{ name: "task.prewalk defaults off", agent: {}, settings: () => withSmol(), armed: false },
		{
			name: "task.prewalk leaves other bundled agents alone",
			agent: { name: "sonic" },
			settings: () => withSmol(s => cfgTaskPrewalk.set(s, true)),
			armed: false,
		},
		{
			name: "skips an agent whose tools cannot reach the hand-off",
			agent: withTools(["read", "grep", "web_search"]),
			settings: () => Settings.isolated(),
			armed: false,
		},
		{
			name: "arms an agent whose tools can reach the hand-off through bash",
			agent: withTools(["read", "bash"]),
			settings: () => Settings.isolated(),
			armed: true,
		},
		{
			name: "skips a target equal to the starting model",
			agent: { prewalk: P },
			settings: () => Settings.isolated(),
			armed: false,
		},
	])("$name", async ({ agent, settings, armed }) => {
		const { result, forwarded } = await spawn(agent, settings());

		expect(result.exitCode).toBe(0);
		if (armed) expect(forwarded?.prewalk?.target).toMatchObject({ id: target.id, provider: target.provider });
		else expect(forwarded?.prewalk).toBeUndefined();
	});

	it.each([
		[":inherit", undefined],
		[":low", "low"],
	])("hands off to a target written %s at the level %s", async (suffix, level) => {
		const { forwarded } = await spawn({ prewalk: `${T}${suffix}` });
		expect(forwarded?.prewalk?.target.id).toBe(target.id);
		expect<string | undefined>(forwarded?.prewalk?.thinkingLevel).toBe(level);
	});

	it("waits for background discovery before resolving a configured prewalk target", async () => {
		const modelRegistry = fakeModelRegistry(primary);
		const refreshGate = Promise.withResolvers<void>();
		vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(async () => {
			await refreshGate.promise;
			// Discovery publishes a new catalog snapshot, as the registry does; it never grows an array it already returned.
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([primary, target]);
		});
		const spy = mockCreateAgentSession(yieldingSession().session);
		const run = runSubprocess(executorOptions({ modelRegistry, agent: { ...taskAgent, model: [P], prewalk: T } }));
		expect(spy).not.toHaveBeenCalled();

		refreshGate.resolve();
		expect((await run).exitCode).toBe(0);
		expect(spy.mock.calls[0]?.[0]?.prewalk?.target.id).toBe(target.id);
	});

	it("reports the prewalk target as the active model after handoff", async () => {
		// `servingModel` mirrors the real session: a prewalk hand-off moves attribution with `model`.
		const serving = (model: Model) => ({ selector: selectorOf(model), isFallback: false });
		const fake = fakeSession({
			extra: { model: primary, servingModel: serving(primary) },
			onPrompt: handle => {
				Object.assign(handle.session, { model: target, servingModel: serving(target) });
				handle.emit({ type: "notice", level: "info", message: "Prewalk switched", source: "prewalk" });
				handle.emit(yieldEnd());
			},
		});
		const progressModels: string[] = [];

		const { result } = await spawnWith(
			{
				modelRegistry: fakeModelRegistry([primary, target]),
				agent: { ...taskAgent, model: [P], prewalk: T },
				onProgress: progress => {
					if (progress.resolvedModel) progressModels.push(progress.resolvedModel);
				},
			},
			fake,
		);

		expect(result.exitCode).toBe(0);
		expect(progressModels.at(-1)).toBe(T);
	});

	it.each([
		{
			name: "keeps todo active for a prewalk-armed subagent (the todo gate needs it)",
			agent: { prewalk: T },
			todo: true,
		},
		{ name: "strips the parent-owned todo tool from non-prewalk subagents", agent: {}, todo: false },
	])("$name", async ({ agent, todo }) => {
		const fake = yieldingSession(["read", "todo", "yield"]);

		const { result } = await spawn(agent, Settings.isolated(), fake);

		expect(result.exitCode).toBe(0);
		expect(fake.session.getActiveToolNames().includes("todo")).toBe(todo);
		expect(fake.session.getActiveToolNames()).toContain("read");
	});
});

// Plan-mode spawns are read-only exploration: the task tool must strip a
// prewalk-enabled agent definition so the hidden plan/implement nudges never
// reach an agent without edit tools.
describe("task tool plan-mode prewalk guard", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});

	afterEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it.each([
		[true, undefined],
		[false, true],
	])("plan mode %p forwards prewalk %p", async (planMode, expected) => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [{ ...taskAgent, prewalk: true }],
			projectAgentsDir: null,
		});
		let forwarded: AgentDefinition | undefined;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async (options): Promise<SingleResult> => {
			forwarded = options.agent;
			return {
				index: options.index ?? 0,
				id: options.id ?? "X",
				agent: "task",
				agentSource: "bundled",
				task: "t",
				exitCode: 0,
				output: "done",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			};
		});
		const tool = await TaskTool.create({
			cwd: "/tmp",
			hasUI: false,
			settings: Settings.isolated({ "task.isolation.enabled": false }),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getPlanModeState: () => (planMode ? { enabled: true, planFilePath: "local://PLAN.md" } : undefined),
		} as unknown as ToolSession);
		await tool.execute("tc", { task: "explore the thing" });

		expect(forwarded?.name).toBe("task");
		expect(forwarded?.prewalk).toBe(expected);
	});
});

/**
 * `task.agentPrewalkAuto`: when nothing arms prewalk unconditionally, the native
 * judge decides once per spawn whether this assignment fits the hand-off. The
 * judge is the real TypeSafe client against a stubbed `fetch`.
 */
describe("runSubprocess task.agentPrewalkAuto", () => {
	const ASSIGNMENT = "trace the sync engine, then fix the stale cursor";
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-subagent-prewalk-auto-");
	});
	afterEach(() => {
		authStorage?.close();
		authStorage = undefined;
	});
	afterAll(() => {
		tempDir.removeSync();
	});

	function verdict(prewalk: number, primaryRoute: number, direct: number) {
		const probabilities: Record<PrewalkRoute, number> = { prewalk, primary: primaryRoute, direct };
		const choice: PrewalkRoute =
			prewalk >= primaryRoute && prewalk >= direct ? "prewalk" : primaryRoute >= direct ? "primary" : "direct";
		return { type: "choice", choice, probabilities, confidence: probabilities[choice] };
	}
	const PREWALK = verdict(0.9, 0.07, 0.03);
	const DIRECT = verdict(0.05, 0.1, 0.85);
	type Reply = "http-400" | { type: string; [key: string]: unknown };

	/** Answer route requests from `replies` (then `DIRECT`); returns the recorded route judgments. */
	function stubJudge(replies: Reply[] = []): Array<Record<string, string>> {
		const routeStates: Array<Record<string, string>> = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				const url = String(input);
				if (!url.endsWith("/v1/systemone") && !url.endsWith("/decisions"))
					throw new Error(`unexpected request: ${url}`);
				const body = JSON.parse(String(init?.body)) as {
					state: Record<string, string>;
					questions: Record<string, unknown>;
				};
				if ("route" in body.questions) routeStates.push(body.state);
				const reply = replies.shift() ?? DIRECT;
				if (reply === "http-400") return new Response("bad request", { status: 400 });
				return Response.json({
					model: "jev",
					answers: { route: reply },
					usage: { input_tokens: 8, output_tokens: 2 },
				});
			}),
		);
		return routeStates;
	}

	interface FixtureOptions {
		/** `task.agentPrewalkAuto` record. */
		auto?: Record<string, string>;
		/** `task.agentPrewalk` record, which arms unconditionally. */
		unconditional?: Record<string, string>;
		/** `prewalk.autoTarget`; unset leaves the `@smol` default. */
		autoTarget?: string;
		/** Credential the native judge (default true). */
		judge?: boolean;
		restrictToolNames?: boolean;
		/** `models.noJudge`: the judge must share the subagent's provider. */
		noJudge?: boolean;
		/** Start on OpenRouter and use its native judge instead of TypeSafe. */
		openRouter?: boolean;
		smol?: string;
	}

	function autoSpawn(options: FixtureOptions) {
		authStorage = createInMemoryAuthStorage();
		const judgeProvider = options.openRouter ? "openrouter" : "typesafe";
		authStorage.keys.setRuntime("anthropic", "test-key");
		if (options.judge !== false) authStorage.keys.setRuntime(judgeProvider, "judge-key");
		// Only the credentials set here exist: ambient provider keys must neither conjure a judge nor a fallback.
		const credentialed = options.judge === false ? ["anthropic"] : ["anthropic", judgeProvider];
		const source = authStorage.keys.source.bind(authStorage.keys);
		vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
			credentialed.includes(provider) ? source(provider, sourceOptions) : undefined,
		);
		const settings = Settings.isolated({
			modelRoles: {
				judge: options.openRouter ? "openrouter/~typesafe/jev-latest" : "typesafe/jev-1.14.0",
				...(options.smol ? { smol: options.smol } : {}),
			},
			...(options.autoTarget ? { "prewalk.autoTarget": options.autoTarget } : {}),
			...(options.auto ? { "task.agentPrewalkAuto": options.auto } : {}),
			...(options.unconditional ? { "task.agentPrewalk": options.unconditional } : {}),
			...(options.noJudge ? { "models.noJudge": true } : {}),
		});
		const fake = yieldingSession(["read", "todo", "yield"]);
		// `description` suppresses the tiny-model label pass, which would issue a request this stub refuses.
		return spawnWith(
			{
				cwd: tempDir.path(),
				task: ASSIGNMENT,
				assignment: ASSIGNMENT,
				description: "test",
				settings,
				modelRegistry: new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml")),
				restrictToolNames: options.restrictToolNames,
				agent: { ...taskAgent, model: [options.openRouter ? "openrouter/anthropic/claude-sonnet-4.6" : P] },
			},
			fake,
		);
	}

	it("arms the judge-chosen prewalk and forwards the prewalk.autoTarget model", async () => {
		const judged = stubJudge([PREWALK]);

		const { result, forwarded, fake } = await autoSpawn({ auto: { task: "on" }, autoTarget: T });

		expect(result.exitCode).toBe(0);
		expect(forwarded?.prewalk?.target).toMatchObject({ id: target.id, provider: target.provider });
		expect(judged).toHaveLength(1);
		expect(judged[0]?.request).toContain("trace the sync engine");
		expect(judged[0]?.previous_request).toBeUndefined();
		expect(fake.session.getActiveToolNames()).toContain("todo");
	});

	it("hands a subagent off to the default target under @initial, since a subagent has no planner switch to undo", async () => {
		stubJudge([PREWALK]);

		const { forwarded } = await autoSpawn({ auto: { task: "on" }, autoTarget: "@initial", smol: T });

		expect(forwarded?.prewalk?.target.id).toBe(target.id);
	});

	it.each([
		[
			"under models.noJudge, judges a subagent on the judge's provider",
			{ auto: { task: T }, noJudge: true, openRouter: true },
			1,
			true,
		],
		[
			"under models.noJudge, never sends the assignment to another provider's judge",
			{ auto: { task: T }, noJudge: true },
			0,
			false,
		],
		["fails open without a native judge credential", { auto: { task: "on" }, autoTarget: T, judge: false }, 0, false],
		["never judges an agent without an entry", { autoTarget: T }, 0, false],
		["never judges an agent whose entry is 'off'", { auto: { task: "off" }, autoTarget: T }, 0, false],
		[
			"never judges a restricted-tool spawn",
			{ auto: { task: "on" }, autoTarget: T, restrictToolNames: true },
			0,
			false,
		],
		["never judges a target equal to the starting model", { auto: { task: P } }, 0, false],
		[
			"keeps an unconditional task.agentPrewalk arm without judging",
			{ auto: { task: "on" }, unconditional: { task: T } },
			0,
			true,
		],
	] as Array<[string, FixtureOptions, number, boolean]>)("%s", async (_name, options, judgments, armed) => {
		const judged = stubJudge([PREWALK]);

		const { result, forwarded } = await autoSpawn(options);

		expect(result.exitCode).toBe(0);
		expect(judged).toHaveLength(judgments);
		expect(forwarded?.prewalk?.target.id).toBe(armed ? target.id : undefined);
	});

	it("fails open when the judge rejects the request", async () => {
		stubJudge(["http-400"]);

		const { result, forwarded } = await autoSpawn({ auto: { task: "on" }, autoTarget: T });

		expect(result.exitCode).toBe(0);
		expect(forwarded?.prewalk).toBeUndefined();
	});
});
