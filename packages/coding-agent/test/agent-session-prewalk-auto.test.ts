import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type Api, type Context, Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AUTO_PREWALK_TIMEOUT_MS, type PrewalkRoute } from "@oh-my-pi/pi-coding-agent/auto-prewalk/classifier";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { PromptOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { PrewalkCoordinator } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import {
	cfgPrewalkAuto,
	cfgPrewalkAutoTarget,
	cfgPrewalkEscalateTimeoutMs,
	cfgPrewalkFrom,
	cfgRetryBaseDelayMs,
	cfgRetryFallbackChains,
	cfgRetryFallbackRevertPolicy,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { EAGER_TODO_PRELUDE_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/todo-tracker";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { hold, recordedUserMessages } from "./helpers/queued-message-fixtures";
import { refusalRows } from "../../ai/test/helpers/refusing-admission";
import { refusedTurns, refusalDisplayRows } from "../../agent/test/helpers";

function holdNextTaskReset(resetting: { wait: () => Promise<void> }): void {
	const begin = PrewalkCoordinator.prototype.beginAutoTask;
	let resetNext = true;
	vi.spyOn(PrewalkCoordinator.prototype, "beginAutoTask").mockImplementation(async function (
		this: PrewalkCoordinator,
		task,
	) {
		await begin.call(this, task);
		if (!resetNext || !JSON.stringify(task).includes("inspect sync")) return;
		resetNext = false;
		await resetting.wait();
	});
}

/**
 * `prewalk.auto`: the native judge decides per user task whether to arm the
 * existing prewalk handoff from the active model. The judge is the real
 * TypeSafe client against a stubbed `fetch`, so the whole path — classifier,
 * judge chain, coordinator, handoff — runs without network.
 */
describe("AgentSession auto-prewalk", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("pi-prewalk-auto-");
	});

	afterEach(async () => {
		if (session) await session.dispose();
		session = undefined;
		authStorage?.close();
		authStorage = undefined;
		vi.restoreAllMocks();
	});

	afterAll(() => {
		tempDir.removeSync();
	});

	function modelOrThrow(id: string): Model<Api> {
		const model = getBundledModel("anthropic", id);
		if (!model) throw new Error(`Expected bundled model ${id}`);
		return model;
	}

	const toolSchema = type({});
	const tools = ["todo", "write"].map((name): AgentTool => ({
		name,
		label: name,
		description: name,
		parameters: toolSchema,
		async execute() {
			return { content: [{ type: "text", text: `${name} done` }], details: undefined };
		},
	}));
	const toolRegistry = new Map(tools.map(tool => [tool.name, tool]));

	function toolCall(id: string, name: string): MockResponse {
		return { content: [{ type: "toolCall", id, name, arguments: {} }], stopReason: "toolUse" };
	}

	/** One task that plans, writes its todo list, then edits: the shape that crosses the handoff. */
	const cycle = (): MockResponse[] => [toolCall("todo", "todo"), toolCall("write", "write"), { content: ["done"] }];
	const done = (label: string): MockResponse => ({ content: [`done ${label}`] });

	const TASK = "trace the sync engine, then fix the stale cursor";

	function verdict(prewalk: number, primary: number, direct: number) {
		const probabilities: Record<PrewalkRoute, number> = { prewalk, primary, direct };
		const choice: PrewalkRoute =
			prewalk >= primary && prewalk >= direct ? "prewalk" : primary >= direct ? "primary" : "direct";
		return { type: "choice", choice, probabilities, confidence: probabilities[choice] };
	}
	const PREWALK = verdict(0.9, 0.07, 0.03);
	const PRIMARY = verdict(0.1, 0.8, 0.1);
	const DIRECT = verdict(0.05, 0.1, 0.85);
	const WEAK_PREWALK = verdict(0.55, 0.35, 0.1);
	const MALFORMED = { type: "choice", choice: "prewalk" };

	type Reply = "http-400" | { type: string; [key: string]: unknown };
	interface JudgeCall {
		questions: string[];
		state: Record<string, string>;
		/** Session model at the moment the judge was asked. */
		model: string | undefined;
	}

	/**
	 * Answer System One requests from `replies` (then `DIRECT`) and record each one.
	 * `gate` parks the route question until its promise settles.
	 */
	function stubJudge(replies: Reply[] = [], gate?: { hold: Promise<void>; requested: () => void }): JudgeCall[] {
		const calls: JudgeCall[] = [];
		const usage = { input_tokens: 8, output_tokens: 2 };
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (input, init) => {
				if (!String(input).endsWith("/v1/systemone")) throw new Error(`unexpected request: ${String(input)}`);
				const body = JSON.parse(String(init?.body)) as {
					state: Record<string, string>;
					questions: Record<string, unknown>;
				};
				const questions = Object.keys(body.questions);
				calls.push({ questions, state: body.state, model: session?.model?.id });
				if (gate) {
					gate.requested();
					await gate.hold;
				}
				const reply = replies.shift() ?? DIRECT;
				if (reply === "http-400") return new Response("bad request", { status: 400 });
				return Response.json({ model: "jev", answers: { route: reply }, usage });
			}),
		);
		return calls;
	}

	const asked = (calls: JudgeCall[]) => calls.filter(call => call.questions.includes("route"));

	/** A judge whose route answer is parked until `release()`; `requested` settles once it is asked. */
	function gatedJudge(replies: Reply[]) {
		const hold = Promise.withResolvers<void>();
		const requested = Promise.withResolvers<void>();
		const calls = stubJudge(replies, { hold: hold.promise, requested: requested.resolve });
		return { calls, requested: requested.promise, release: () => hold.resolve() };
	}

	/** Make `AbortSignal.timeout(ms)` fire immediately for the given budget. */
	function expireTimeout(budget: number) {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
			ms === budget ? AbortSignal.abort(new DOMException("timed out", "TimeoutError")) : realTimeout(ms),
		);
	}

	/** Queue `text` as a follow-up the first time the agent is about to yield. */
	function followUpOnce(target: AgentSession, text: string) {
		let queued = false;
		target.agent.setOnBeforeYield(async () => {
			if (queued) return;
			queued = true;
			await target.followUp(text);
		});
	}

	/** Park the handoff target's metadata refresh until `release()`; `loading` settles once it starts. */
	function holdTargetMetadata(target: AgentSession, handoff: Model) {
		const loading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(target.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
			if (model.id === handoff.id) {
				loading.resolve();
				await release.promise;
			}
			return model;
		});
		return { loading: loading.promise, release: () => release.resolve() };
	}

	/** Routed OpenRouter GLM models for each `@upstream`. */
	function routed(...upstreams: string[]): Model<Api>[] {
		const row = getBundledModel("openrouter", "z-ai/glm-4.7")!;
		return upstreams.map(upstream => parseModelPattern(`openrouter/z-ai/glm-4.7@${upstream}`, [row]).model!);
	}

	interface FixtureOptions {
		auto?: "off" | "suggest" | "on" | "escalate";
		primary?: Model;
		target?: Model;
		/** Credential the native judge (default true). */
		judge?: boolean;
		agentKind?: "main" | "sub";
		/** Arm prewalk at startup, as `--prewalk`/`prewalk.enabled` or task prewalk would. */
		startupArm?: Model;
		suppressAutoPrewalk?: boolean;
		/** `todo.eager`, which adds a first-turn reminder before the judge answers. */
		todoEager?: "preferred" | "always";
		beforeStream?: (context: Context, options?: SimpleStreamOptions) => Promise<void>;
		autoParallel?: boolean;
	}

	function createFixture(responses: MockResponse[], options: FixtureOptions = {}) {
		const primary = options.primary ?? modelOrThrow("claude-sonnet-4-5");
		const target = options.target ?? modelOrThrow("claude-sonnet-4-6");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime(primary.provider, "test-key");
		if (options.judge !== false) authStorage.keys.setRuntime("typesafe", "ts-key");
		// Only the credentials set here exist. Ambient provider keys (TYPESAFE_API_KEY, OPENROUTER_API_KEY, …) must
		// neither conjure a native judge nor give the chain a fallback candidate that reaches the network.
		const credentialed = options.judge === false ? [primary.provider] : [primary.provider, "typesafe"];
		const source = authStorage.keys.source.bind(authStorage.keys);
		vi.spyOn(authStorage.keys, "source").mockImplementation((provider, sourceOptions) =>
			credentialed.includes(provider) ? source(provider, sourceOptions) : undefined,
		);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"prewalk.enabled": false,
			modelRoles: { judge: "typesafe/jev-1.14.0" },
			...(options.auto ? { "prewalk.auto": options.auto } : {}),
			...(options.todoEager ? { "todo.eager": options.todoEager } : {}),
			...(options.autoParallel ? { "task.autoParallel": "suggest" } : {}),
		});
		settings.setModelRole("smol", `${target.provider}/${target.id}:low`);
		const mock = createMockModel({ responses });
		const requestedModels: Model[] = [];
		const requested: string[] = [];
		const efforts: (string | undefined)[] = [];
		const [nudges, customs]: string[][][] = [[], []];
		const contexts: string[] = [];
		let requestCustoms: string[] = [];
		const fixtureTools = options.autoParallel ? [...tools, { ...tools[0], name: "task", label: "task" }] : tools;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: primary,
				systemPrompt: ["Test"],
				tools: fixtureTools,
				messages: [],
				thinkingLevel: Effort.High,
			},
			convertToLlm: messages => {
				requestCustoms = messages.flatMap(message => (message.role === "custom" ? [message.customType] : []));
				return convertToLlm(messages);
			},
			streamFn: async (model, context, streamOptions) => {
				requested.push(model.id);
				requestedModels.push(model);
				efforts.push(agent.state.thinkingLevel);
				nudges.push(requestCustoms.filter(customType => customType.startsWith("prewalk-")));
				customs.push(requestCustoms);
				contexts.push(JSON.stringify(context.messages));
				await options.beforeStream?.(context, streamOptions);
				return mock.stream(model, context, streamOptions);
			},
		});
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: options.autoParallel ? new Map(fixtureTools.map(tool => [tool.name, tool])) : toolRegistry,
			thinkingLevel: Effort.High,
			prewalk: options.startupArm && { target: options.startupArm, thinkingLevel: Effort.Low },
			agentKind: options.agentKind,
			suppressAutoPrewalk: options.suppressAutoPrewalk,
		});
		session = created;
		const notices: string[] = [];
		created.subscribe(event => {
			if (event.type === "notice" && event.source === "prewalk") notices.push(event.message);
		});
		const ctx = {
			session: created,
			sessionManager: created.sessionManager,
			settings,
			collabGuest: false,
			showStatus: vi.fn(),
			composer: { setText: vi.fn(), clearDraft: vi.fn() },
			refreshSlashCommandState: vi.fn(),
		} as unknown as InteractiveModeContext;
		return {
			session: created,
			settings,
			primary,
			target,
			requested,
			requestedModels,
			efforts,
			nudges,
			customs,
			contexts,
			notices,
			ctx,
		};
	}

	it("hands off an automatic route-only prewalk without selecting a new planning model", async () => {
		const [source, target] = routed("cerebras", "sambanova");
		const calls = stubJudge([PREWALK]);
		const f = createFixture(cycle(), { auto: "on", primary: source, target });
		cfgPrewalkAutoTarget.set(f.settings, "openrouter/z-ai/glm-4.7@sambanova:high");

		await f.session.prompt(TASK);

		expect(asked(calls)).toHaveLength(1);
		expect(f.requestedModels.map(model => model.compat)).toEqual([source.compat, source.compat, target.compat]);
		expect(f.session.model?.compat).toMatchObject({ openRouterRouting: { only: ["sambanova"] } });
		expect(f.session.sessionManager.getSessionLocalModelChange()).toMatchObject({
			model: "openrouter/z-ai/glm-4.7@sambanova",
			role: "prewalk",
		});
		expect(f.nudges.at(-1)).toContain("prewalk-checklist");
	});

	it("keeps a same-model, same-effort retry fallback route on the next task", async () => {
		const [source, target] = routed("cerebras", "sambanova");
		const targetSelector = "openrouter/z-ai/glm-4.7@sambanova";
		const fallbackSelector = "openrouter/z-ai/glm-4.7@chutes";
		stubJudge([PREWALK, DIRECT]);
		const f = createFixture([...cycle(), { throw: "500 upstream is unwell" }, done("fallback"), done("two")], {
			auto: "on",
			primary: source,
			target,
		});
		cfgPrewalkAutoTarget.set(f.settings, `${targetSelector}:high`);
		cfgRetryBaseDelayMs.override(f.settings, 5);
		cfgRetryFallbackChains.override(f.settings, { [`${targetSelector}:high`]: [`${fallbackSelector}:high`] });
		cfgRetryFallbackRevertPolicy.override(f.settings, "never");
		mockSchedulerWaitWithClock();

		await f.session.prompt(TASK);
		expect(f.requestedModels.at(-1)?.compat).toEqual(target.compat);
		expect(f.session.configuredThinkingLevel()).toBe(Effort.High);

		await f.session.prompt("continue this task through a retry", { synthetic: true });
		await f.session.waitForIdle();
		expect(f.requestedModels.slice(3).map(formatModelStringWithRouting)).toEqual([targetSelector, fallbackSelector]);
		expect(f.session.model?.compat).toMatchObject({ openRouterRouting: { only: ["chutes"] } });
		expect(f.session.configuredThinkingLevel()).toBe(Effort.High);

		await f.session.prompt("task two");

		expect(f.requestedModels.slice(5).map(formatModelStringWithRouting)).toEqual([fallbackSelector]);
		expect(f.efforts.at(-1)).toBe(Effort.High);
	});

	describe("modes", () => {
		it("suggest reports each decision without arming, nudging, or switching models", async () => {
			const calls = stubJudge([PREWALK, PRIMARY]);
			const f = createFixture([...cycle(), done("two")], { auto: "suggest" });

			await f.session.prompt(TASK);
			expect(f.notices).toEqual(["Auto-prewalk: prewalk 0.90"]);
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id]);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.nudges.flat()).toEqual([]);

			await f.session.prompt("what races in the cache layer?");
			expect(f.notices).toEqual(["Auto-prewalk: prewalk 0.90", "Auto-prewalk: primary (prewalk 0.10)"]);
			expect(asked(calls)).toHaveLength(2);
			expect(f.session.model?.id).toBe(f.primary.id);
		});

		it("on arms a confident prewalk from the active model, and the todo-gated first write does the switch", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture(
				[toolCall("early", "write"), toolCall("todo", "todo"), toolCall("write", "write"), { content: ["done"] }],
				{ auto: "on" },
			);

			await f.session.prompt(TASK);

			expect(asked(calls)).toHaveLength(1);
			// The write before the todo list leaves the gate shut; the one after it hands off.
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id, f.target.id]);
			expect(f.session.model?.id).toBe(f.target.id);
			// The plan nudge follows the first completed turn, never the task's own request.
			expect(f.nudges[0]).toEqual([]);
			expect(f.nudges[1]).toContain("prewalk-plan");
			expect(f.nudges[3]).toContain("prewalk-checklist");
			expect(f.notices.filter(message => message.startsWith("Prewalk: armed"))).toHaveLength(1);
			expect(f.notices.some(message => message.startsWith("Auto-prewalk"))).toBe(false);
			const usage = f.session.sessionManager.getBranch().filter(entry => entry.type === "model_usage");
			expect(usage).toEqual([expect.objectContaining({ purpose: "auto-prewalk", role: "typesafe" })]);
		});

		it.each([
			["an arm drops the eager todo reminder, as a configured prewalk would", "on", false],
			["a suggestion leaves the eager todo reminder alone", "suggest", true],
		] as const)("todo.eager: %s", async (_label, auto, keeps) => {
			stubJudge([PREWALK]);
			const f = createFixture(cycle(), { auto, todoEager: "preferred" });

			await f.session.prompt(TASK);

			expect(f.customs[0]?.includes(EAGER_TODO_PRELUDE_MESSAGE_TYPE)).toBe(keeps);
			expect(f.nudges[1]?.includes("prewalk-plan")).toBe(!keeps);
		});

		it("on stays quiet when the active model already is the target", async () => {
			stubJudge([PREWALK]);
			const f = createFixture([done("one")], { auto: "on" });
			f.settings.setModelRole("smol", `${f.primary.provider}/${f.primary.id}:high`);

			await f.session.prompt(TASK);

			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
			expect(f.requested).toEqual([f.primary.id]);
		});
	});

	describe("failing open", () => {
		it("arms and reports nothing for primary, direct, a weak prewalk, an error, garbage, or a timeout", async () => {
			stubJudge([PRIMARY, DIRECT, WEAK_PREWALK, "http-400", MALFORMED, PREWALK]);
			const f = createFixture(["one", "two", "three", "four", "five", "six"].map(done), { auto: "on" });

			for (const prompt of ["fix the lock race", "what does this return?", "maybe tidy up", "four", "five"]) {
				await f.session.prompt(prompt);
			}
			// A stuck judge: the timeout fires before the request is ever sent.
			expireTimeout(AUTO_PREWALK_TIMEOUT_MS);
			await f.session.prompt("sixth task");

			expect(f.requested).toEqual(Array(6).fill(f.primary.id));
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
		});

		it("drops a judgment that lands after the prompt was aborted", async () => {
			const { calls, requested, release } = gatedJudge([PREWALK]);
			const f = createFixture([done("never requested")], { auto: "on" });

			const first = f.session.prompt(TASK);
			await requested;
			await f.session.abort();
			release();
			await first.catch(() => {});

			expect(asked(calls)).toHaveLength(1);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.requested).toEqual([]);
			expect(f.notices).toEqual([]);
		});
	});

	describe("eligibility", () => {
		const auto: FixtureOptions = { auto: "on" };
		it.each<{
			label: string;
			options: FixtureOptions;
			prompt?: string;
			promptOptions?: PromptOptions;
			planMode?: boolean;
		}>([
			{ label: "while prewalk.auto is off, the default", options: {} },
			{ label: "without a native judge", options: { auto: "on", judge: false } },
			{ label: "for a subagent", options: { auto: "on", agentKind: "sub" } },
			{ label: "for a synthetic continuation", options: auto, promptOptions: { synthetic: true } },
			{ label: "for an agent-attributed prompt", options: auto, promptOptions: { attribution: "agent" } },
			{ label: "about an acknowledgement", options: auto, prompt: "thanks" },
			// A plan-mode turn's plan-file write would trip the handoff.
			{ label: "for a plan-mode turn", options: auto, planMode: true },
			// A configured arm keeps its own target: no judgment, no retargeting.
			{
				label: "to a configured arm",
				options: { auto: "on", startupArm: getBundledModel("anthropic", "claude-opus-4-6")! },
			},
		])(
			"asks the judge nothing and changes nothing $label",
			async ({ options, prompt = TASK, promptOptions, planMode }) => {
				const calls = stubJudge([PREWALK]);
				const f = createFixture(cycle(), options);
				if (planMode)
					f.session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md", workflow: "parallel" });

				await f.session.prompt(prompt, promptOptions);

				expect(calls).toEqual([]);
				expect(f.requested).toEqual([f.primary.id, f.primary.id, options.startupArm?.id ?? f.primary.id]);
				expect(f.session.getPrewalkState()).toBeUndefined();
				expect(f.notices.filter(notice => notice.startsWith("Auto-prewalk"))).toEqual([]);
			},
		);

		it("hands a short follow-up the earlier request and the agent's reply", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			const reply = "The cursor resets because sync() reads a stale offset. Fix: persist it before awaiting.";
			const f = createFixture([{ content: [reply] }, ...cycle()], { auto: "on" });

			await f.session.prompt("why does the sync cursor reset after a reconnect?");
			await f.session.prompt("do that");

			const [first, second] = asked(calls);
			expect(first!.state).toEqual({ request: "why does the sync cursor reset after a reconnect?" });
			expect(second!.state).toEqual({
				request: "do that",
				previous_request: "why does the sync cursor reset after a reconnect?",
				previous_response: reply,
			});
			expect(f.session.model?.id).toBe(f.target.id);
		});
	});

	describe("queued input", () => {
		it("never judges steering, which amends the running task", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			let steered = false;
			const f = createFixture([done("first"), done("steered")], {
				auto: "on",
				beforeStream: async () => {
					if (steered) return;
					steered = true;
					await f.session.steer(TASK);
				},
			});

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(asked(calls).map(call => call.state.request)).toEqual(["explain the sync engine"]);
			expect(f.contexts.some(context => context.includes(TASK))).toBe(true);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.requested.every(id => id === f.primary.id)).toBe(true);
		});

		it("judges a queued follow-up as its own task in suggest mode", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			const f = createFixture([done("first"), done("follow-up")], { auto: "suggest" });
			followUpOnce(f.session, "fix the cursor next");

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(asked(calls).map(call => call.state.request)).toEqual([
				"explain the sync engine",
				"fix the cursor next",
			]);
			expect(f.notices).toEqual(["Auto-prewalk: direct (prewalk 0.05)", "Auto-prewalk: prewalk 0.90"]);
			expect(f.requested).toEqual([f.primary.id, f.primary.id]);
			expect(f.nudges.flat()).toEqual([]);
		});

		it("arms a queued follow-up, whose plan nudge follows its own first turn", async () => {
			stubJudge([DIRECT, PREWALK]);
			const f = createFixture([done("first"), ...cycle()], { auto: "on" });
			followUpOnce(f.session, TASK);

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(f.nudges[1]).toEqual([]);
			expect(f.nudges[2]).toContain("prewalk-plan");
			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.primary.id, f.target.id]);
		});

		// Guard: the refusal stays in force while a drain's claim has not started its run, but that claim's own queued
		// preparation (its judge here) is the explicit run's start and still runs.
		it("judges the person's follow-up queued after a refused request as its own task", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			const refusal = new RangeError("request refused");
			let refusing = true;
			const f = createFixture([done("follow-up")], {
				auto: "suggest",
				beforeStream: async (_context, options) => {
					if (!refusing) return;
					refusing = false;
					options?.onDispatchRefusal?.(refusal);
					throw refusal;
				},
			});
			await f.session.prompt("explain the sync engine", { origin: "outside" });
			await f.session.waitForIdle();
			expect(f.session.messages.at(-1)).toMatchObject({ role: "assistant", errorDispatchRefused: true });

			await f.session.followUp("fix the cursor next", undefined, { origin: "outside" });
			await f.session.waitForIdle();

			expect(asked(calls).map(call => call.state.request)).toEqual([
				"explain the sync engine",
				"fix the cursor next",
			]);
			expect(f.notices).toContain("Auto-prewalk: prewalk 0.90");
			expect(f.contexts.at(-1)).toContain("fix the cursor next");
		});

		it.each(refusalRows())(
			"starts no new judge or request when a live queued preparation refuses with %s while the next task resets",
			async (_label, refusal) => {
				const calls = stubJudge([DIRECT]);
				const preparing = hold();
				const resetting = hold();
				const opened = Promise.withResolvers<void>();
				let claiming: Promise<unknown> | undefined;
				let first = true;
				const f = createFixture([done("first"), done("recovered"), done("released")], {
					auto: "on",
					autoParallel: true,
					beforeStream: async (_context, options) => {
						if (!first) return;
						first = false;
						const { liveSteering: live, signal } = options ?? {};
						if (!live || !signal) throw new Error("Expected live queued steering");
						opened.resolve();
						await live.wait(signal);
						claiming = live.claim(signal);
						await preparing.reached;
					},
				});
				const prepare = f.session.agent.prepareQueuedMessages;
				let refuseSteering = true;
				f.session.agent.prepareQueuedMessages = async (messages, signal, queue, onRefusal) => {
					if (queue !== "steering" || !refuseSteering) return prepare?.(messages, signal, queue, onRefusal);
					refuseSteering = false;
					await preparing.wait();
					onRefusal?.(refusal);
					throw refusal;
				};
				holdNextTaskReset(resetting);
				const warnings = vi.spyOn(logger, "warn");
				const running = f.session.prompt("explain the engine");
				try {
					await opened.promise;
					await f.session.steer("use tabs");
					await f.session.followUp("1. inspect sync\n2. fix cursor");
					await resetting.reached;
					const judgedBeforeRefusal = calls.length;
					preparing.release();
					await claiming;
					resetting.release();
					await running;
					await f.session.waitForIdle();

					expect(calls).toHaveLength(judgedBeforeRefusal);
					expect(f.requested).toHaveLength(1);
					expect(f.session.messages.at(-1)).toMatchObject({ role: "assistant", errorDispatchRefused: true });
					expect(
						warnings.mock.calls.some(
							([message, data]) => message === "Agent run threw" && data?.error === refusal,
						),
					).toBe(true);
					expect(recordedUserMessages(f.session.messages, "use tabs")).toBe(0);
					expect(recordedUserMessages(f.session.messages, "inspect sync")).toBe(0);
					expect(f.session.getQueuedMessages()).toMatchObject({
						steering: ["use tabs"],
						followUp: ["1. inspect sync\n2. fix cursor"],
					});

					await f.session.prompt("release the retained tasks", { origin: "outside" });
					await f.session.waitForIdle();
					// The held steer and follow-up ride the explicit request that carries them, once each, behind its own item.
					const release = f.contexts.find(context => context.includes("release the retained tasks")) ?? "";
					const at = release.indexOf("release the retained tasks");
					expect(
						["use tabs", "inspect sync", "fix cursor"].map(text => ({
							text,
							count: release.split(text).length - 1,
							behind: release.indexOf(text) > at,
						})),
					).toEqual([
						{ text: "use tabs", count: 1, behind: true },
						{ text: "inspect sync", count: 1, behind: true },
						{ text: "fix cursor", count: 1, behind: true },
					]);
					expect(f.contexts.find(context => context.includes("release the retained tasks"))).toContain("use tabs");
					expect(f.contexts.at(-1)).toContain("inspect sync");
					expect(f.contexts.at(-1)).toContain("fix cursor");
					// The retained follow-up rides the release request: no request of its own follows.
					expect(f.requested).toHaveLength(2);
					expect(f.session.messages.at(-1)).toMatchObject({
						role: "assistant",
						content: [{ type: "text", text: "done recovered" }],
						stopReason: "stop",
					});
					expect(recordedUserMessages(f.session.messages, "use tabs")).toBe(1);
					expect(recordedUserMessages(f.session.messages, "inspect sync")).toBe(1);
				} finally {
					preparing.release();
					resetting.release();
					await running;
				}
			},
		);

		it("starts no new judge after an interrupt during a queued task reset and accepts the next explicit task", async () => {
			const calls = stubJudge([DIRECT]);
			const resetting = hold();
			const f = createFixture([done("first"), done("recovered"), done("released")], {
				auto: "on",
				autoParallel: true,
			});
			followUpOnce(f.session, "1. inspect sync\n2. fix cursor");
			holdNextTaskReset(resetting);
			const running = f.session.prompt("explain the engine");
			try {
				await resetting.reached;
				const judgedBeforeAbort = calls.length;
				const aborting = f.session.abort({ reason: USER_INTERRUPT_LABEL });
				resetting.release();
				await aborting;
				await running;
				await f.session.waitForIdle();
				expect(calls).toHaveLength(judgedBeforeAbort);
				expect(f.requested).toHaveLength(1);
				expect(recordedUserMessages(f.session.messages, "inspect sync")).toBe(0);
				expect(refusedTurns(f.session.messages).length > 0).toBe(false);
				await f.session.prompt("release the retained task");
				await f.session.waitForIdle();
				expect(asked(calls).find(call => call.state.request.includes("inspect sync"))?.state.request).toContain(
					"fix cursor",
				);
				expect(f.contexts.at(-1)).toContain("inspect sync");
				expect(f.contexts.at(-1)).toContain("fix cursor");
				expect(f.session.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "done released" }],
					stopReason: "stop",
				});
				expect(recordedUserMessages(f.session.messages, "inspect sync")).toBe(1);
			} finally {
				resetting.release();
				await running;
			}
		});
	});

	describe("one task at a time", () => {
		it.each([
			["keeps the pick without a handoff or checklist", false],
			["keeps a manual re-arm, which switches on a later implementation action", true],
		] as const)("a model pick while handoff metadata loads %s", async (_label, rearm) => {
			stubJudge([PREWALK]);
			// A re-arm's plan nudge follows the interrupted task's last turn and runs to "planned".
			const f = createFixture([...cycle(), done("still planning"), done("planned"), ...cycle()], { auto: "on" });
			const { loading, release } = holdTargetMetadata(f.session, f.target);
			const task = f.session.prompt(TASK);
			await loading;
			const manual = modelOrThrow("claude-opus-4-6");
			try {
				await f.session.setModel(manual);
				if (rearm) expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			} finally {
				release();
			}
			await task;

			expect(f.session.model?.id).toBe(manual.id);
			expect(f.session.getPrewalkState()).toEqual(
				rearm ? { target: f.target, thinkingLevel: Effort.Low } : undefined,
			);
			expect(f.nudges.flat()).not.toContain("prewalk-checklist");
			expect(f.notices.some(message => message.startsWith("Prewalk: switched"))).toBe(false);
			if (!rearm)
				expect(f.notices.filter(message => message.startsWith("Prewalk: cancelled the switch"))).toHaveLength(1);
			expect(f.session.sessionManager.getSessionLocalModelChange()?.role).not.toBe("prewalk");

			await f.session.prompt("implement task two");

			const next = rearm ? f.target : manual;
			expect(f.session.model?.id).toBe(next.id);
			expect(f.requested.at(-1)).toBe(next.id);
			if (rearm) {
				expect(f.efforts.at(-1)).toBe(Effort.Low);
				expect(f.session.getPrewalkState()).toBeUndefined();
				expect(f.nudges.at(-1)).toContain("prewalk-checklist");
				expect(f.notices.filter(message => message.startsWith("Prewalk: switched"))).toHaveLength(1);
			}
		});

		it("an effort pick as the handoff model switches survives reconciliation and the next task", async () => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			f.session.subscribe(event => {
				if (event.type === "model_changed" && f.session.model?.id === f.target.id) {
					f.session.setThinkingLevel(Effort.Medium);
				}
			});

			await f.session.prompt(TASK);

			expect(f.session.configuredThinkingLevel()).toBe(Effort.Medium);
			// The target landed, so the agent gets the checklist, but the notice must not claim a cancellation.
			expect(f.nudges.flat()).toContain("prewalk-checklist");
			expect(f.notices.some(message => message.startsWith("Prewalk: cancelled"))).toBe(false);
			expect(f.notices.filter(message => message.startsWith("Prewalk: switched"))).toHaveLength(1);
			await f.session.prompt("task two");
			expect(f.requested.at(-1)).toBe(f.target.id);
			expect(f.efforts.at(-1)).toBe(Effort.Medium);
		});

		it("a model pick cancels a pending auto arm before its first write can switch models", async () => {
			stubJudge([PREWALK]);
			const manual = modelOrThrow("claude-opus-4-6");
			const f = createFixture(
				[{ content: ["looked around"] }, { content: ["plan only"] }, { content: ["still planning"] }, ...cycle()],
				{ auto: "on" },
			);
			await f.session.prompt(TASK);
			expect(f.session.getPrewalkState()?.target.id).toBe(f.target.id);
			await f.session.setModel(manual);
			expect(f.session.getPrewalkState()).toBeUndefined();
			const boundary = f.requested.length;

			// Continue the same task so beginAutoTask cannot discard or replace the pending arm.
			await f.session.prompt("implement the plan", { synthetic: true });

			expect(f.requested.slice(boundary)).toEqual([manual.id, manual.id, manual.id]);
			expect(f.session.model?.id).toBe(manual.id);
			expect(f.nudges.slice(boundary).flat()).not.toContain("prewalk-plan");
			expect(f.nudges.flat()).not.toContain("prewalk-checklist");
			expect(f.notices.some(message => message.startsWith("Prewalk: switched"))).toBe(false);
		});

		it.each([
			["primary", PRIMARY, undefined],
			["direct", DIRECT, undefined],
			["a prewalk below the threshold", WEAK_PREWALK, undefined],
			["a failed judgment", "http-400", undefined],
			["a positive judgment, which plans there and hands off again", PREWALK, undefined],
			["auto mode turned off", PREWALK, "off"],
			// Suggest restores the earlier handoff before reporting its decision.
			["suggest mode", PRIMARY, "suggest"],
		] as const)(
			"after a handoff the next task starts back on the planning model and effort: %s",
			async (_label, reply, mode) => {
				const calls = stubJudge([PREWALK, reply]);
				const f = createFixture([...cycle(), ...cycle()], { auto: "on" });
				await f.session.prompt("task one");
				expect(f.session.model?.id).toBe(f.target.id);
				if (mode) cfgPrewalkAuto.override(f.settings, mode);
				const boundary = f.requested.length;

				await f.session.prompt("task two");

				const armed = reply === PREWALK && !mode;
				expect(f.requested[boundary]).toBe(f.primary.id);
				expect(f.efforts[boundary]).toBe(Effort.High);
				expect(f.requested.at(-1)).toBe(armed ? f.target.id : f.primary.id);
				expect(asked(calls)).toHaveLength(mode === "off" ? 1 : 2);
				if (mode !== "off") expect(asked(calls).at(-1)?.model).toBe(f.primary.id);
				if (armed) expect(f.nudges[boundary + 1]).toContain("prewalk-plan");
				else expect(f.session.getPrewalkState()).toBeUndefined();
				if (mode === "suggest") expect(f.notices.at(-1)).toBe("Auto-prewalk: primary (prewalk 0.10)");
			},
		);

		it("drops an auto arm its task never used and judges the next task afresh", async () => {
			const calls = stubJudge([PREWALK, PRIMARY]);
			const f = createFixture(
				[{ content: ["looked around"] }, { content: ["plan only"] }, { content: ["still planning"] }, done("two")],
				{ auto: "on" },
			);
			await f.session.prompt(TASK);
			expect(f.session.getPrewalkState()?.target.id).toBe(f.target.id);

			await f.session.prompt("now fix the lock race");

			expect(asked(calls)).toHaveLength(2);
			expect(f.session.getPrewalkState()).toBeUndefined();
			// Only the dropped arm's plan nudge is withdrawn; delivered continuations stay in history.
			expect(f.nudges.at(-1)).not.toContain("prewalk-plan");
		});

		it.each([
			["another model", "other"],
			["the handoff model again", "target"],
			["an effort", "effort"],
		] as const)("an explicit selection of %s after the handoff keeps the session there", async (_label, pick) => {
			stubJudge([PREWALK, DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			await f.session.prompt("task one");
			const manual = pick === "other" ? modelOrThrow("claude-opus-4-6") : f.target;
			if (pick === "effort") f.session.setThinkingLevel(Effort.Medium);
			else await f.session.setModel(manual);

			await f.session.prompt("task two");

			expect(f.requested.at(-1)).toBe(manual.id);
			if (pick === "effort") expect(f.efforts.at(-1)).toBe(Effort.Medium);
		});

		it("never restores a handoff that /prewalk made", async () => {
			stubJudge([DIRECT]);
			const f = createFixture([...cycle(), done("two")], { auto: "on" });
			expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			await f.session.prompt("task one");
			expect(f.session.model?.id).toBe(f.target.id);

			await f.session.prompt("task two");

			expect(f.requested.at(-1)).toBe(f.target.id);
		});

		it("/new returns an auto handoff to its planning model", async () => {
			stubJudge([PREWALK]);
			const f = createFixture(cycle(), { auto: "on" });
			await f.session.prompt(TASK);
			expect(f.session.model?.id).toBe(f.target.id);
			cfgPrewalkAuto.override(f.settings, "off");

			expect(await f.session.newSession()).toBe(true);

			expect(f.session.model?.id).toBe(f.primary.id);
			expect(f.session.configuredThinkingLevel()).toBe(Effort.High);
		});
	});

	describe("manual control", () => {
		it("an explicit /prewalk takes over a pending auto arm, so the next task keeps it", async () => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture(
				[
					{ content: ["looked around"] },
					{ content: ["plan only"] },
					{ content: ["still planning"] },
					...cycle(),
					done("three"),
				],
				{ auto: "on" },
			);
			await f.session.prompt(TASK);

			expect(f.session.armPrewalk(f.target, Effort.Low)).toBe(true);
			await f.session.prompt("go ahead");
			expect(f.session.model?.id).toBe(f.target.id);
			await f.session.prompt("task three");

			expect(asked(calls)).toHaveLength(2);
			expect(f.requested.at(-1)).toBe(f.target.id);
		});

		it.each([
			["/prewalk off keeps auto-prewalk out of the session until /new", false],
			["--no-prewalk keeps auto-prewalk out of the startup session only", true],
		] as const)("%s", async (_label, suppressAutoPrewalk) => {
			const calls = stubJudge([PREWALK]);
			const f = createFixture([done("one"), ...cycle()], { auto: "on", suppressAutoPrewalk });
			if (!suppressAutoPrewalk) expect(await executeBuiltinSlashCommand("/prewalk off", { ctx: f.ctx })).toBe(true);

			await f.session.prompt(TASK);
			expect(asked(calls)).toHaveLength(0);

			expect(await f.session.newSession()).toBe(true);
			const boundary = f.requested.length;
			await f.session.prompt(TASK);

			expect(asked(calls)).toHaveLength(1);
			expect(f.requested.slice(boundary)).toEqual([f.primary.id, f.primary.id, f.target.id]);
		});
	});

	describe("escalate", () => {
		const planner = modelOrThrow("claude-opus-4-5");
		const plannerSelector = `${planner.provider}/${planner.id}`;
		const SECOND_TASK = "trace the cache layer, then fix the eviction bug";

		function escalating(responses: MockResponse[], options: FixtureOptions = {}) {
			const f = createFixture(responses, { auto: "escalate", ...options });
			cfgPrewalkFrom.set(f.settings, plannerSelector);
			return f;
		}

		it("judges on the starting model, plans on prewalk.from, hands off, and starts the next task where this one started", async () => {
			const calls = stubJudge([PREWALK, DIRECT]);
			const f = escalating([...cycle(), done("two")]);
			cfgPrewalkFrom.set(f.settings, `${plannerSelector}:low`);
			const published: string[] = [];
			f.session.subscribe(event => {
				if (event.type === "model_changed" || event.type === "thinking_level_changed") published.push(event.type);
			});

			await f.session.prompt(TASK);
			expect(asked(calls)[0]?.model).toBe(f.primary.id);
			expect(f.requested).toEqual([planner.id, planner.id, f.target.id]);
			expect(f.efforts[0]).toBe(Effort.Low);
			// The planner switch publishes like any model change: the model first, then its effort.
			expect(published.slice(0, 2)).toEqual(["model_changed", "thinking_level_changed"]);
			expect(f.nudges[1]).toContain("prewalk-plan");

			await f.session.prompt("task two");
			expect(f.requested.at(-1)).toBe(f.primary.id);
			expect(f.session.configuredThinkingLevel()).toBe(Effort.High);
		});

		it.each([
			["the starting effort", Effort.High],
			["an unset starting effort", undefined],
		] as const)(
			"hands an effort-only planner back to %s with @initial, without a model change",
			async (_label, start) => {
				stubJudge([PREWALK, DIRECT]);
				const f = escalating([...cycle(), done("two")]);
				cfgPrewalkFrom.set(f.settings, `${f.primary.provider}/${f.primary.id}:low`);
				cfgPrewalkAutoTarget.set(f.settings, "@initial");
				if (start === undefined) f.session.setThinkingLevel(undefined);

				await f.session.prompt(TASK);
				await f.session.prompt("task two");

				expect(f.requested).toEqual(Array(4).fill(f.primary.id));
				expect(f.efforts).toEqual([Effort.Low, Effort.Low, start, start]);
				expect(f.session.configuredThinkingLevel()).toBe(start);
				// Only the effort moved, so no temporary model change (and its provider-session reset) was recorded.
				expect(f.session.sessionManager.getSessionLocalModelChange()).toBeUndefined();
			},
		);

		it("does not arm @initial for a task escalate left where it started", async () => {
			stubJudge([PREWALK]);
			const f = escalating([done("one")]);
			cfgPrewalkFrom.set(f.settings, `${f.primary.provider}/${f.primary.id}`);
			cfgPrewalkAutoTarget.set(f.settings, "@initial");

			await f.session.prompt(TASK);

			expect(f.requested).toEqual([f.primary.id]);
			expect(f.session.getPrewalkState()).toBeUndefined();
			expect(f.notices).toEqual([]);
		});

		// Failure mode: a planner preparation rejection replaces the expected failure string and aborts the active task.
		it.each(refusalDisplayRows())(
			"keeps planning on the active model after a %s planner preparation failure",
			async (_label, failure) => {
				stubJudge([PREWALK]);
				const f = escalating(cycle());
				const refresh = f.session.modelRegistry.refreshSelectedModelMetadata.bind(f.session.modelRegistry);
				vi.spyOn(f.session.modelRegistry, "refreshSelectedModelMetadata").mockImplementation(async model => {
					if (model.id === planner.id) throw failure;
					return refresh(model);
				});
				const outcome = await f.session.prompt(TASK).then(
					() => ({ rejected: false }),
					() => ({ rejected: true }),
				);
				expect(outcome).toEqual({ rejected: false });
				expect(f.requested).toEqual([f.primary.id, f.primary.id, f.target.id]);
				expect(f.notices).toContainEqual(expect.stringContaining("staying on the active model"));
			},
		);

		it.each([
			["is the active model", "anthropic/claude-sonnet-4-5", true, 0, AUTO_PREWALK_TIMEOUT_MS],
			["cannot be resolved", "anthropic/claude-missing-9", true, 1, AUTO_PREWALK_TIMEOUT_MS],
			["has no credential", plannerSelector, false, 1, cfgPrewalkEscalateTimeoutMs.default],
		] as const)(
			"plans on the active model, as under on, when prewalk.from %s",
			async (_case, from, credential, warnings, budget) => {
				stubJudge([PREWALK, PREWALK]);
				const f = escalating([...cycle(), ...cycle()]);
				cfgPrewalkFrom.set(f.settings, from);
				if (!credential) {
					const getApiKey = f.session.modelRegistry.getApiKey.bind(f.session.modelRegistry);
					vi.spyOn(f.session.modelRegistry, "getApiKey").mockImplementation((model, ...rest) =>
						model.id === planner.id ? Promise.resolve(undefined) : getApiKey(model, ...rest),
					);
				}
				// Only a planner `escalate` can move to holds setup on the short budget; otherwise the judge keeps `on`'s.
				// The other budget times out, so each task arms only if its judge ran on `budget`.
				expireTimeout(
					budget === AUTO_PREWALK_TIMEOUT_MS ? cfgPrewalkEscalateTimeoutMs.default : AUTO_PREWALK_TIMEOUT_MS,
				);

				await f.session.prompt(TASK);
				await f.session.prompt(SECOND_TASK);

				expect(f.requested).toEqual([
					f.primary.id,
					f.primary.id,
					f.target.id,
					f.primary.id,
					f.primary.id,
					f.target.id,
				]);
				expect(f.notices.filter(notice => notice.startsWith("Auto-prewalk:"))).toHaveLength(warnings);
			},
		);

		it("leaves the task where it is when the judge runs past the escalate budget", async () => {
			stubJudge([PREWALK]);
			const f = escalating([done("one")]);
			expireTimeout(cfgPrewalkEscalateTimeoutMs.default);

			await f.session.prompt(TASK);

			expect(f.requested).toEqual([f.primary.id]);
			expect(f.session.getPrewalkState()).toBeUndefined();
		});

		it.each([
			["plans on prewalk.from when only the default budget expires", cfgPrewalkEscalateTimeoutMs.default, true],
			["stays on the starting model when the raised budget expires", 2_500, false],
		] as const)("with prewalk.escalateTimeoutMs raised, %s", async (_case, expired, moves) => {
			stubJudge([PREWALK]);
			const f = escalating(moves ? cycle() : [done("one")]);
			cfgPrewalkEscalateTimeoutMs.set(f.settings, 2_500);
			expireTimeout(expired);

			await f.session.prompt(TASK);

			expect(f.requested).toEqual(moves ? [planner.id, planner.id, f.target.id] : [f.primary.id]);
		});

		it("stays on the planner after an Esc, and starts the next task where the aborted one started", async () => {
			stubJudge([PREWALK, DIRECT]);
			let escaped = false;
			const f = escalating([done("interrupted"), done("two")], {
				beforeStream: async () => {
					if (escaped) return;
					escaped = true;
					void f.session.abort();
				},
			});

			await f.session.prompt(TASK).catch(() => {});
			await f.session.waitForIdle();
			expect(f.session.model?.id).toBe(planner.id);

			await f.session.prompt("task two");
			expect(f.requested.at(-1)).toBe(f.primary.id);
		});

		it("keeps an explicit pick made on the planner for the next task", async () => {
			stubJudge([PREWALK, DIRECT]);
			const manual = modelOrThrow("claude-opus-4-6");
			const f = escalating([
				{ content: ["looked around"] },
				{ content: ["planning"] },
				{ content: ["still planning"] },
				done("two"),
			]);

			await f.session.prompt(TASK);
			await f.session.setModel(manual);
			await f.session.prompt("task two");

			expect(f.requested).toEqual([planner.id, planner.id, planner.id, manual.id]);
		});

		it("keeps a thinking-level pick made while the judge runs, instead of moving the task to the planner", async () => {
			const { requested, release } = gatedJudge([PREWALK]);
			const f = escalating(cycle());

			const task = f.session.prompt(TASK);
			await requested;
			f.session.setThinkingLevel(Effort.Low);
			release();
			await task;

			expect(f.requested).toEqual([f.primary.id, f.primary.id, f.target.id]);
			expect(f.efforts[0]).toBe(Effort.Low);
		});

		it("warns once and hands off to the default target when @initial is set without escalate", async () => {
			stubJudge([PREWALK, PREWALK]);
			const f = createFixture([...cycle(), ...cycle()], { auto: "on" });
			cfgPrewalkAutoTarget.set(f.settings, "@initial");

			await f.session.prompt(TASK);
			await f.session.prompt(SECOND_TASK);

			expect(f.requested).toEqual([
				f.primary.id,
				f.primary.id,
				f.target.id,
				f.primary.id,
				f.primary.id,
				f.target.id,
			]);
			expect(f.notices.filter(notice => notice.includes("@initial"))).toHaveLength(1);
		});

		it("suggest names the planner escalate would move a front-loaded task to", async () => {
			stubJudge([PREWALK]);
			const f = createFixture([done("one")], { auto: "suggest" });
			cfgPrewalkFrom.set(f.settings, plannerSelector);

			await f.session.prompt(TASK);

			expect(f.notices).toEqual([`Auto-prewalk: prewalk 0.90; escalate would plan on ${plannerSelector}`]);
			expect(f.requested).toEqual([f.primary.id]);
		});

		it("keeps the planner and its decision when a queued follow-up's preparation is retried", async () => {
			const calls = stubJudge([DIRECT, PREWALK]);
			const f = escalating([done("first"), ...cycle()]);
			followUpOnce(f.session, TASK);
			let plannerSwitches = 0;
			f.session.subscribe(event => {
				if (event.type !== "model_changed" || f.session.model?.id !== planner.id) return;
				// A queue edit right after the switch drops the claimed preparation, so the follow-up is prepared again.
				if (plannerSwitches++ === 0) f.session.agent.replaceQueue("followUp", f.session.agent.peekFollowUpQueue());
			});

			await f.session.prompt("explain the sync engine");
			await f.session.waitForIdle();

			expect(asked(calls)).toHaveLength(2);
			expect(plannerSwitches).toBe(1);
			expect(f.requested).toEqual([f.primary.id, planner.id, planner.id, f.target.id]);
			expect(f.nudges[2]).toContain("prewalk-plan");
		});
	});
});
