import { afterAll, afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import type { Api, AssistantMessage, Model, RawSseEvent } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { Effort } from "@oh-my-pi/pi-ai";
import {
	getCustomApi,
	registerCustomApi,
	type RegisteredCustomApi,
	unregisterCustomApis,
} from "@oh-my-pi/pi-ai/api-registry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { modelKind, type ModelKind } from "@oh-my-pi/pi-catalog/types";
import { cfgRetryFallbackChains, cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { cfgOffline } from "../../src/config/auxiliary-model-policy";
import type { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { RawSseDebugBuffer } from "../../src/debug/raw-sse-buffer";
import { EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP } from "../../src/eval/bridge-timeout";
import {
	type CompletionAttempt,
	EVAL_HANDLE_CONCURRENCY,
	type EvalCompletionBridgeOptions,
	type EvalCompletionResult,
	getCompletionHandle,
	releaseCompletionHandles,
	retainCompletionHandle,
	runEvalCompletion,
} from "../../src/eval/completion-bridge";
import { type EvalHandleSnapshot, runEvalCancel, runEvalStatus, runEvalWait } from "../../src/eval/handle-bridge";
import { IdleTimeout } from "../../src/eval/idle-timeout";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import { disposeAllKernelSessions, type PythonResult } from "../../src/eval/py/executor";
import { CostGate } from "../../src/session/cost-gate";
import { SessionManager } from "../../src/session/session-manager";
import { getBundledAgent } from "../../src/task/agents";
import type { AgentDefinition } from "../../src/task/types";
import { tinyModelClient } from "../../src/tiny/title-client";
import type { ToolSession } from "../../src/tools";
import { rejectionOf } from "../helpers/rejection";
import { assistant, makeModel } from "../helpers/tcodingagen23";

async function runEvalCompletionAndWait(
	args: unknown,
	options: EvalCompletionBridgeOptions,
): Promise<EvalCompletionResult> {
	const handle = await runEvalCompletion(args, options);
	const entry = getCompletionHandle(handle.id);
	if (!entry) throw new Error(`Missing completion handle ${handle.id}`);
	const snapshot = (await runEvalWait({ items: [{ kind: "completion", id: handle.id }] }, options)).items[0];
	if (snapshot?.status === "failed" || snapshot?.status === "cancelled") {
		throw new ToolError(snapshot.error || `Completion handle ${handle.id} failed`);
	}
	if (entry.error) throw new ToolError(entry.error);
	if (!entry.result) throw new Error(`Completion handle ${handle.id} returned no result`);
	return entry.result;
}

function complete(session: ToolSession, args: Record<string, unknown> = {}): Promise<EvalCompletionResult> {
	return runEvalCompletionAndWait({ prompt: "q", model: "smol", ...args }, { session });
}

/** Waits for a completion, then reads its attempt log through `__status__`. */
async function waitWithAttempts(
	args: unknown,
	session: ToolSession,
): Promise<{ snapshot?: EvalHandleSnapshot; attempts?: CompletionAttempt[] }> {
	const { id } = await runEvalCompletion(args, { session });
	const waited = await runEvalWait({ items: [{ kind: "completion", id }] }, { session });
	return {
		snapshot: waited.items[0],
		attempts: runEvalStatus({ item: { kind: "completion", id } }, { session }).attempts,
	};
}

const MAX_EFFORTS = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max] as const;
const HIGH_EFFORTS = [Effort.Low, Effort.Medium, Effort.High] as const;

function makeReasoningModel(id: string, efforts: readonly Effort[] = MAX_EFFORTS): Model<Api> {
	return makeModel("p", id, {
		api: "anthropic-messages",
		reasoning: true,
		thinking: { efforts: [...efforts], mode: "anthropic-adaptive" },
	});
}

const SMOL = makeModel("p", "smol");
const DEFAULT = makeModel("p", "default");
const SLOW = makeModel("p", "slow");
const REASONING_SLOW = makeReasoningModel("slow", HIGH_EFFORTS);
const ELSEWHERE = makeModel("q", "q-mini");

interface SessionOptions {
	available?: Model<Api>[];
	cwd?: string;
	apiKey?: string | null;
	activeModel?: string;
	roles?: Partial<Record<"smol" | "default" | "slow", string>>;
	chains?: Record<string, string[]>;
	maxRetries?: number;
	/** Offline mode with DEFAULT as the active model. */
	offline?: boolean;
}

function makeSession(opts: SessionOptions = {}): ToolSession {
	const settings = Settings.isolated({ "task.isolation.enabled": false });
	const roles = opts.roles ?? { smol: "p/smol", slow: "p/slow" };
	for (const role in roles) {
		const value = roles[role as keyof typeof roles];
		if (value) settings.setModelRole(role, value);
	}
	if (opts.chains) cfgRetryFallbackChains.set(settings, opts.chains);
	if (opts.maxRetries !== undefined) cfgRetryMaxRetries.set(settings, opts.maxRetries);
	if (opts.offline) cfgOffline.set(settings, true);
	const available = opts.available ?? [SMOL, DEFAULT, SLOW];
	const byKind = (kind: ModelKind | "all" = "chat") =>
		kind === "all" ? available : available.filter(model => modelKind(model) === kind);
	const apiKey = async () => (opts.apiKey === undefined ? "test-key" : opts.apiKey);
	const modelRegistry = {
		getAvailable: (kind?: ModelKind | "all") => {
			if (cfgOffline.get(settings)) throw new Error("Offline mode read every provider's catalog");
			return byKind(kind);
		},
		getAvailableForProviders: (providers: ReadonlySet<string>, kind?: ModelKind | "all") =>
			byKind(kind).filter(model => providers.has(model.provider)),
		find: (provider: string, id: string) => available.find(model => model.provider === provider && model.id === id),
		getApiKey: apiKey,
		resolver: () => apiKey,
	} as unknown as ModelRegistry;
	return {
		cwd: opts.cwd ?? process.cwd(),
		settings,
		modelRegistry,
		getActiveModelString: () => opts.activeModel ?? "p/default",
		getActiveModel: opts.offline ? () => DEFAULT : undefined,
	} as unknown as ToolSession;
}

const fail = (errorMessage = "down") => assistant({ stopReason: "error", errorMessage });

/** `failures` error replies, then `final` for every later call. */
function mockCompletions(failures: number, final: AssistantMessage = assistant({ text: "answer" })) {
	const spy = vi.spyOn(ai, "completeSimple");
	for (let i = 0; i < failures; i++) spy.mockResolvedValueOnce(fail(`failure ${i}`));
	return spy.mockResolvedValue(final);
}

type CompletionSpy = Mock<typeof ai.completeSimple>;
const calledIds = (spy: CompletionSpy) => spy.mock.calls.map(([model]) => model.id);
const calledEfforts = (spy: CompletionSpy) => spy.mock.calls.map(call => call[2]?.reasoning);

/** A user-tagged model agent, built the way `ModelMentionRegistry.sessionAgents()` builds one. */
function taggedAgent(name: string, selector: string): AgentDefinition {
	const task = getBundledAgent("task");
	if (!task) throw new Error("Bundled task agent is unavailable");
	return { ...task, name, model: [selector], filePath: undefined };
}

const sseFrame: RawSseEvent = {
	event: "content_block_delta",
	data: '{"delta":"thinking"}',
	raw: ["event: content_block_delta", 'data: {"delta":"thinking"}'],
};

async function runPythonCompletionsInSubprocess(tempDir: TempDir): Promise<PythonResult> {
	const repoRoot = path.resolve(import.meta.dir, "../../..");
	const scriptPath = tempDir.join("run-python-completion.ts");
	const resultPath = tempDir.join("python-completion-result.json");
	const aiPath = path.resolve(import.meta.dir, "../../../ai/src/index.ts");
	const executorPath = path.resolve(import.meta.dir, "../../src/eval/py/executor.ts");
	const settingsPath = path.resolve(import.meta.dir, "../../src/config/settings.ts");
	const code = [
		"import json",
		'plain_handle = completion("hi", model="smol")',
		"plain = plain_handle.wait()",
		// `await` resolves on a worker thread; it must keep the cell's run context.
		'structured = await completion("hi", schema={"type": "object"})',
		'print(json.dumps({"plain": plain, "attempts": plain_handle.attempts, "structured": structured}))',
	].join("\n");
	const reply = (content: unknown) =>
		JSON.stringify({
			role: "assistant",
			api: "openai-responses",
			provider: "p",
			model: "smol",
			stopReason: "stop",
			content,
		});
	await Bun.write(
		scriptPath,
		`
import { vi } from "bun:test";
import * as ai from ${JSON.stringify(aiPath)};
import { executePython } from ${JSON.stringify(executorPath)};
import { Settings } from ${JSON.stringify(settingsPath)};

const SMOL = ${JSON.stringify(SMOL)};
const settings = Settings.isolated({ "task.isolation.enabled": false });
settings.setModelRole("smol", "p/smol");
settings.setModelRole("slow", "p/slow");
const session = {
	cwd: ${JSON.stringify(tempDir.path())},
	settings,
	modelRegistry: {
		getAvailable: () => [SMOL],
		find: (provider, id) => (provider === SMOL.provider && id === SMOL.id ? SMOL : undefined),
		getApiKey: async () => "test-key",
		resolver: () => async () => "test-key",
	},
	getActiveModelString: () => "p/smol",
};
vi.spyOn(ai, "completeSimple")
	.mockResolvedValueOnce(${reply([{ type: "text", text: "hello from python" }])})
	.mockResolvedValueOnce(${reply([{ type: "toolCall", id: "tc-1", name: "respond", arguments: { ok: true } }])});
const result = await executePython(${JSON.stringify(code)}, {
	cwd: ${JSON.stringify(tempDir.path())},
	sessionId: "py-completion",
	sessionFile: ${JSON.stringify(tempDir.join("session.jsonl"))},
	toolSession: session,
	kernelMode: "per-call",
});
await Bun.write(${JSON.stringify(resultPath)}, JSON.stringify(result));
process.exit(0);
`,
	);
	const child = await $`${process.execPath} ${scriptPath}`.cwd(repoRoot).quiet().nothrow();
	if (child.exitCode !== 0) {
		throw new Error(
			child.stderr.toString() ||
				child.stdout.toString() ||
				`Python completion subprocess exited with ${child.exitCode}`,
		);
	}
	return (await Bun.file(resultPath).json()) as PythonResult;
}

afterEach(() => {
	vi.restoreAllMocks();
	releaseCompletionHandles("Main");
});

describe("runEvalCompletion", () => {
	interface EffortCase extends SessionOptions {
		name: string;
		tier?: string;
		id: string;
		reasoning: Effort | undefined;
		disabled?: boolean;
	}
	const literalIds = [makeReasoningModel("a:max"), makeReasoningModel("a:auto")];
	/** A slow-tier case whose role selector resolves to `models[0]` unless `id` says otherwise. */
	const slow = (
		name: string,
		models: Model<Api>[],
		selector: string,
		reasoning: Effort | undefined,
		extra: Partial<EffortCase> = {},
	): EffortCase => ({ name, available: models, roles: { slow: selector }, id: models[0]!.id, reasoning, ...extra });
	const effortCases: EffortCase[] = [
		{ name: "smol tier", tier: "smol", id: "smol", reasoning: undefined },
		{ name: "default tier", tier: "default", id: "default", reasoning: undefined },
		{ name: "slow tier on a non-reasoning model", id: "slow", reasoning: undefined },
		{
			name: "default tier prefers the active model",
			tier: "default",
			activeModel: "p/slow",
			id: "slow",
			reasoning: undefined,
		},
		{ name: "slow tier on a reasoning model", available: [SMOL, REASONING_SLOW], id: "slow", reasoning: Effort.High },
		{
			name: "smol tier beside a reasoning slow",
			tier: "smol",
			available: [SMOL, REASONING_SLOW],
			id: "smol",
			reasoning: undefined,
		},
		slow("explicit :max", [makeReasoningModel("x")], "p/x:max", Effort.Max, { disabled: false }),
		slow(
			":max clamped to the highest effort",
			[makeReasoningModel("x", MAX_EFFORTS.slice(0, 4))],
			"p/x:max",
			Effort.XHigh,
		),
		slow("explicit :off", [makeReasoningModel("x")], "p/x:off", undefined, { disabled: true }),
		slow(":auto", [makeReasoningModel("x")], "p/x:auto", Effort.High),
		slow("bare selector", [makeReasoningModel("x")], "p/x", Effort.High),
		slow(
			"slow fallback uses the highest ordinary depth, never Persistent",
			[makeReasoningModel("x", [Effort.Low, Effort.Persistent])],
			"p/x",
			Effort.Low,
		),
		slow("literal :max model id", [makeReasoningModel("slow:max")], "p/slow:max", Effort.High),
		...["p/slow:max", "P/Slow:max", "P/slow:max"].map(selector =>
			slow(`case-insensitive literal ${selector}`, [makeReasoningModel("Slow:max")], selector, Effort.High),
		),
		slow("short qualified p/a:max", [makeReasoningModel("a")], "p/a:max", Effort.Max),
		slow("short qualified p/a:off", [makeReasoningModel("a")], "p/a:off", undefined, { disabled: true }),
		slow("unqualified literal A:max", literalIds, "A:max", Effort.High),
		slow("unqualified literal a:auto", literalIds, "a:auto", Effort.High, { id: "a:auto" }),
		slow("unqualified a:max without a literal id", [makeReasoningModel("a")], "a:max", Effort.Max),
		slow(":max on a non-reasoning model", [makeModel("p", "x")], "p/x:max", undefined),
		slow(":max on an empty-effort model", [makeReasoningModel("x", [])], "p/x:max", undefined),
		{
			name: "smol :max selector",
			tier: "smol",
			available: [makeReasoningModel("smol")],
			roles: { smol: "p/smol:max" },
			id: "smol",
			reasoning: undefined,
			disabled: false,
		},
		{
			name: "active default :max selector",
			tier: "default",
			available: [makeReasoningModel("default")],
			activeModel: "p/default:max",
			id: "default",
			reasoning: undefined,
			disabled: false,
		},
	];

	it.each(effortCases)(
		"resolves model and effort: $name",
		async ({ name: _, tier = "slow", id, reasoning, disabled, ...opts }) => {
			const spy = mockCompletions(0);
			await complete(makeSession(opts), { model: tier });
			expect(spy.mock.calls[0]?.[0].id).toBe(id);
			expect(spy.mock.calls[0]?.[2]?.reasoning).toBe(reasoning);
			if (disabled !== undefined) expect(spy.mock.calls[0]?.[2]?.disableReasoning).toBe(disabled);
		},
	);

	it("runs the model a user-tagged agent (`m<N>`) names, at its tagged effort", async () => {
		const spy = mockCompletions(0);
		const session = makeSession({ available: [SMOL, makeReasoningModel("tagged")] });
		session.getSessionAgents = (): readonly AgentDefinition[] => [
			{ name: "m1", model: ["p/tagged"], thinkingLevel: Effort.High } as AgentDefinition,
		];

		const result = await complete(session, { model: "m1" });

		expect(spy.mock.calls[0]?.[0].id).toBe("tagged");
		expect(spy.mock.calls[0]?.[2]?.reasoning).toBe(Effort.High);
		expect(result.details).toEqual({ model: "p/tagged", structured: false });
	});

	it.each([
		{ name: "empty prompt", args: { prompt: "" }, error: ToolError },
		{ name: "invalid tier", args: { model: "huge" }, error: ToolError },
		{ name: "unknown tier or tag", args: { model: "m9" }, error: /could not resolve model "m9"/ },
		{
			name: "unresolvable tier",
			session: { available: [DEFAULT], roles: { smol: "missing/model" } },
			error: ToolError,
		},
		{ name: "missing API key", session: { apiKey: null }, error: ToolError },
		{ name: "error stop reason", reply: fail("boom"), error: "boom" },
		{ name: "aborted stop reason", reply: assistant({ stopReason: "aborted" }), error: ToolError },
		{ name: "empty plain text", reply: assistant({ text: "" }), error: ToolError },
	] as Array<{ name: string; args?: object; session?: SessionOptions; reply?: AssistantMessage; error: unknown }>)(
		"rejects $name",
		async ({ args, session, reply, error }) => {
			if (reply) mockCompletions(0, reply);
			await expect(complete(makeSession(session), args as Record<string, unknown>)).rejects.toThrow(error as string);
		},
	);

	it("counts each completion against the session's cost cap and refuses at it", async () => {
		const billed = assistant({ text: "ok" });
		billed.usage.cost.total = 1.2;
		const spy = mockCompletions(0, billed);
		const costGate = new CostGate(Settings.isolated({ "session.maxCost": 1 }), 0, () => {});
		const session = { ...makeSession(), costGate } as ToolSession;

		await complete(session);
		expect(costGate.spent).toBe(1.2);
		expect(String(await rejectionOf(complete(session)))).toContain("Cost cap reached");
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("journals a completion once on the session, with its usage, prompt and reply", async () => {
		const billed = assistant({ text: "ok" });
		billed.usage.input = 7;
		billed.usage.cost.total = 0.3;
		mockCompletions(0, billed);
		const sessionManager = SessionManager.inMemory();

		await complete({ ...makeSession(), sessionManager } as ToolSession);

		const journaled = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toHaveLength(1);
		expect(journaled[0]).toMatchObject({
			purpose: "completion",
			role: "smol",
			usage: billed.usage,
			completion: { prompt: "q", reply: "ok" },
		});
		expect(sessionManager.getUsageStatistics().cost).toBe(0.3);
	});

	it("returns plain text and details with a non-empty default system prompt unless one is given", async () => {
		// The openai-codex transformer drops empty `instructions` and the endpoint 400s.
		const spy = mockCompletions(0, assistant({ text: "the answer" }));
		const result = await complete(makeSession());
		await complete(makeSession(), { system: "Be terse." });

		expect(result).toEqual({ text: "the answer", details: { model: "p/smol", tier: "smol", structured: false } });
		expect(spy.mock.calls[0]?.[1].systemPrompt?.[0]).toMatch(/.+/);
		expect(spy.mock.calls[1]?.[1].systemPrompt).toEqual(["Be terse."]);
	});

	it("forwards the session id to the API key lookup", async () => {
		mockCompletions(0);
		const session = makeSession();
		session.getSessionId = () => "sess-1";
		const sessionIds: unknown[] = [];
		session.modelRegistry!.getApiKey = async (_model, sessionId) => {
			sessionIds.push(sessionId);
			return "test-key";
		};

		await complete(session);

		expect(sessionIds).toEqual(["sess-1"]);
	});

	it("uses the tier fallback chain after the primary model fails", async () => {
		const spy = mockCompletions(1, assistant({ text: "fallback answer" }));
		const session = makeSession({ available: [SMOL, makeModel("p", "fallback")], chains: { smol: ["p/fallback"] } });

		expect(await complete(session)).toEqual({
			text: "fallback answer",
			details: { model: "p/fallback", tier: "smol", structured: false },
		});
		expect(calledIds(spy)).toEqual(["smol", "fallback"]);
	});

	interface ChainCase extends SessionOptions {
		name: string;
		tier?: string;
		/** Error replies before the first success; "all" never succeeds. */
		failures: number | "all";
		ids: string[];
		efforts?: (Effort | undefined)[];
		lastEffort?: Effort;
		lastDisabled?: boolean;
	}
	const [b, c, d, e] = ["b", "c", "d", "e"].map(id => makeModel("p", id));
	const [rb, rc, rd, re] = ["b", "c", "d", "e"].map(id => makeReasoningModel(id, HIGH_EFFORTS));
	const lowOnly = makeReasoningModel("limited", [Effort.Low]);
	const fallback = makeModel("p", "fallback");
	const chain = (
		name: string,
		available: Model<Api>[],
		chains: Record<string, string[]>,
		failures: number | "all",
		ids: string[],
		extra: Partial<ChainCase> = {},
	): ChainCase => ({ name, available, chains, failures, ids, ...extra });
	const slowTier = { tier: "slow" };
	const maxPrimary = [makeReasoningModel("primary"), makeReasoningModel("fallback")];
	const chainCases: ChainCase[] = [
		chain(
			"applies the tier chain to an unparseable role",
			[SMOL, fallback],
			{ smol: ["p/fallback"] },
			1,
			["smol", "fallback"],
			{
				roles: { smol: "smol" },
			},
		),
		chain("walks into a failed fallback's own chain", [SMOL, b, c], { smol: ["p/b"], "p/b": ["p/c"] }, 2, [
			"smol",
			"b",
			"c",
		]),
		chain("terminates on cyclic chains", [SMOL, b], { smol: ["p/b"], "p/b": ["p/smol"] }, "all", ["smol", "b"]),
		chain(
			"resolves nested fallbacks without the root tier hint",
			[SMOL, b, c, d, e],
			{ smol: ["p/b", "p/c"], vision: ["p/d", "p/e"] },
			3,
			["smol", "b", "d", "e"],
		),
		chain(
			"stops once retry.maxRetries is spent",
			[SMOL, b, c, d],
			{ smol: ["p/b", "p/c", "p/d"] },
			"all",
			["smol", "b"],
			{
				maxRetries: 1,
			},
		),
		chain("attempts only the primary at retry.maxRetries 0", [SMOL, b], { smol: ["p/b"] }, "all", ["smol"], {
			maxRetries: 0,
		}),
		chain(
			"skips offline fallbacks on another provider, even an id lookalike",
			[SMOL, DEFAULT, ELSEWHERE, makeModel("p", "q/q-mini"), fallback],
			{ smol: ["q/q-mini", "p/fallback"] },
			1,
			["smol", "fallback"],
			{ offline: true },
		),
		chain(
			"retries the same model at a suffixed lower effort",
			[REASONING_SLOW],
			{ slow: ["p/slow:low"] },
			1,
			["slow", "slow"],
			{
				...slowTier,
				efforts: [Effort.High, Effort.Low],
			},
		),
		chain(
			"inherits the failed candidate's effort for bare nested entries",
			[REASONING_SLOW, rb, rc],
			{ slow: ["p/b:low"], "p/b": ["p/c"] },
			2,
			["slow", "b", "c"],
			{ ...slowTier, efforts: [Effort.High, Effort.Low, Effort.Low] },
		),
		chain(
			"walks shared descendants once per inherited effort",
			[REASONING_SLOW, rb, rd, rc, re],
			{ slow: ["p/b:low", "p/d:high"], "p/b": ["p/c"], "p/d": ["p/c"], "p/c": ["p/e"] },
			6,
			["slow", "b", "c", "e", "d", "c", "e"],
			{
				...slowTier,
				efforts: [Effort.High, Effort.Low, Effort.Low, Effort.Low, Effort.High, Effort.High, Effort.High],
			},
		),
		...[
			["bare low-only", "p/limited", lowOnly],
			["auto low-only", "p/limited:auto", lowOnly],
			["inherit low-only", "p/limited:inherit", lowOnly],
			["bare non-reasoning", "p/limited", makeModel("p", "limited")],
		].map(([kind, selector, primary]) =>
			chain(
				`preserves fallback tier defaults after a ${kind} primary`,
				[primary as Model<Api>, makeReasoningModel("fallback")],
				{ slow: ["p/fallback"] },
				1,
				["limited", "fallback"],
				{ ...slowTier, roles: { slow: selector as string }, lastEffort: Effort.High },
			),
		),
		...[
			["inherits an explicit primary effort for a bare fallback", "p/fallback", Effort.Max],
			["lets an explicit fallback effort override it", "p/fallback:low", Effort.Low],
			["treats fallback :auto as inherited", "p/fallback:auto", Effort.Max],
		].map(([name, entry, effort]) =>
			chain(name as string, maxPrimary, { slow: [entry as string] }, 1, ["primary", "fallback"], {
				...slowTier,
				roles: { slow: "p/primary:max" },
				efforts: [Effort.Max, effort as Effort],
			}),
		),
		chain(
			"inherits disabled reasoning for a bare fallback after an :off primary",
			maxPrimary,
			{ slow: ["p/fallback"] },
			1,
			["primary", "fallback"],
			{ ...slowTier, roles: { slow: "p/primary:off" }, lastDisabled: true },
		),
	];

	it.each(chainCases)(
		"$name",
		async ({ name: _, tier = "smol", failures, ids, efforts, lastEffort, lastDisabled, ...opts }) => {
			const session = makeSession(opts);
			session.settings.setModelRole("vision", "p/b");
			const spy = failures === "all" ? mockCompletions(0, fail("always down")) : mockCompletions(failures);
			const run = complete(session, { model: tier });

			if (failures === "all") await expect(run).rejects.toThrow("always down");
			else expect((await run).text).toBe("answer");
			expect(calledIds(spy)).toEqual(ids);
			if (efforts) expect(calledEfforts(spy)).toEqual(efforts);
			if (lastEffort) expect(calledEfforts(spy).at(-1)).toBe(lastEffort);
			if (lastDisabled) {
				expect(spy.mock.calls.at(-1)?.[2]?.reasoning).toBeUndefined();
				expect(spy.mock.calls.at(-1)?.[2]?.disableReasoning).toBe(true);
			}
		},
	);

	it("keeps reasoning disabled for bare nested entries after an :off fallback", async () => {
		const session = makeSession({
			available: [REASONING_SLOW, rb, rc],
			roles: { slow: "p/slow" },
			chains: { slow: ["p/b:off"], "p/b": ["p/c"] },
		});
		const spy = mockCompletions(2);

		const { attempts } = await waitWithAttempts({ prompt: "q", model: "slow" }, session);

		expect(spy.mock.calls[2]?.[2]?.reasoning).toBeUndefined();
		expect(spy.mock.calls[2]?.[2]?.disableReasoning).toBe(true);
		expect(attempts?.map(attempt => attempt.effort)).toEqual([Effort.High, "off", "off"]);
	});

	it("skips keyless fallbacks without spending retry budget and logs every attempt", async () => {
		const session = makeSession({ available: [SMOL, b, c], chains: { smol: ["p/b", "p/c"] }, maxRetries: 1 });
		session.modelRegistry!.getApiKey = async model => (model.id === "b" ? undefined : "test-key");
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(fail("smol down"))
			.mockResolvedValueOnce(assistant({ text: "c answer" }));

		const { snapshot, attempts } = await waitWithAttempts({ prompt: "q", model: "smol" }, session);

		expect(calledIds(spy)).toEqual(["smol", "c"]);
		expect(snapshot).toMatchObject({ status: "completed", text: "c answer" });
		expect(snapshot).not.toHaveProperty("attempts");
		expect(attempts).toEqual([
			{ model: "p/smol", effort: null, outcome: "failed", error: "smol down" },
			{ model: "p/b", effort: null, outcome: "no-credentials" },
			{ model: "p/c", effort: null, outcome: "succeeded" },
		]);
	});

	describe("offline mode", () => {
		it("refuses a tier or tagged agent that resolves only on another provider", async () => {
			const spy = mockCompletions(0);
			const session = makeSession({
				offline: true,
				available: [SMOL, DEFAULT, ELSEWHERE],
				roles: { smol: "q/q-mini" },
			});
			session.getSessionAgents = () => [taggedAgent("m1", "q/q-mini")];

			for (const model of ["smol", "m1"]) await expect(complete(session, { model })).rejects.toThrow(ToolError);
			expect(spy).not.toHaveBeenCalled();

			await complete(session, { model: "default" });
			expect(calledIds(spy)).toEqual(["default"]);
		});

		it("sends nothing without an active model", async () => {
			const spy = mockCompletions(0);
			const session = makeSession({ offline: true });
			session.getActiveModel = () => undefined;

			await expect(complete(session, { model: "default" })).rejects.toThrow(ToolError);
			expect(spy).not.toHaveBeenCalled();
		});

		it("runs a tagged agent only on its exact pin, not an aggregator's copy of it", async () => {
			const spy = mockCompletions(0);
			const aggregated = makeModel("openrouter", "anthropic/claude-sonnet-4");
			const session = makeSession({
				offline: true,
				available: [aggregated],
				activeModel: "openrouter/anthropic/claude-sonnet-4",
			});
			session.getActiveModel = () => aggregated;
			session.getSessionAgents = () => [
				taggedAgent("m1", "anthropic/claude-sonnet-4"),
				taggedAgent("m2", "openrouter/anthropic/claude-sonnet-4"),
			];

			await expect(complete(session, { model: "m1" })).rejects.toThrow(ToolError);
			expect(spy).not.toHaveBeenCalled();
			await complete(session, { model: "m2" });
			expect(spy).toHaveBeenCalledTimes(1);
		});
	});

	it("dumps captured provider frames to a .log when a completion fails", async () => {
		using tempDir = TempDir.createSync("omp-eval-completion-dump-");
		const session = makeSession();
		// ToolSession narrows `sessionManager`; the dump only needs `getArtifactsDir`.
		const scoped = session as { sessionManager?: { getArtifactsDir: () => string | null } };
		scoped.sessionManager = { getArtifactsDir: () => tempDir.path() };
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _ctx, opts) => {
			opts?.onSseEvent?.(sseFrame, model);
			return assistant({});
		});

		const error = (await rejectionOf(complete(session))) as Error;
		expect(error.message).toContain("completion() returned no text output.");
		const dumpPath = /Streamed provider frames written to (.+?)\.$/.exec(error.message)?.[1];
		if (!dumpPath) throw new Error(`dump path missing from: ${error.message}`);
		expect(await Bun.file(dumpPath).text()).toContain('{"delta":"thinking"}');
	});

	it("mirrors completion frames into the session debug buffer for /debug", async () => {
		const session = makeSession();
		const debug = new RawSseDebugBuffer();
		session.rawSseDebugBuffer = debug;
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _ctx, opts) => {
			opts?.onSseEvent?.(sseFrame, model);
			return assistant({ text: "ok" });
		});

		await complete(session);

		expect(debug.toRawText()).toContain('{"delta":"thinking"}');
	});

	it("forces a respond tool call and returns its arguments in structured mode", async () => {
		const spy = mockCompletions(0, assistant({ toolCall: { name: "respond", arguments: { answer: 42 } } }));
		const result = await complete(makeSession(), {
			schema: { type: "object", properties: { answer: { type: "number" } } },
		});

		expect(JSON.parse(result.text)).toEqual({ answer: 42 });
		expect(result.details.structured).toBe(true);
		expect(spy.mock.calls[0]?.[1].tools?.[0]?.name).toBe("respond");
		expect(spy.mock.calls[0]?.[2]?.toolChoice).toEqual({ type: "tool", name: "respond" });
	});

	it("falls back to JSON embedded in text when the model skips the respond tool", async () => {
		mockCompletions(0, assistant({ text: 'here: {"answer": 7}' }));
		const result = await complete(makeSession(), { schema: { type: "object" } });
		expect(JSON.parse(result.text)).toEqual({ answer: 7 });
	});

	it("marks the answering attempt failed when its output is unusable", async () => {
		mockCompletions(0, assistant({ text: "not json" }));
		const { attempts } = await waitWithAttempts(
			{ prompt: "q", model: "smol", schema: { type: "object" } },
			makeSession(),
		);
		expect(attempts).toEqual([
			{
				model: "p/smol",
				effort: null,
				outcome: "failed",
				error: "completion() did not return a structured response matching the schema.",
			},
		]);
	});

	it("reports a running attempt live and marks it cancelled on cancel", async () => {
		const started = Promise.withResolvers<void>();
		vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, _context, options) => {
			started.resolve();
			const signal = options?.signal;
			if (!signal) throw new Error("completion request did not receive an abort signal");
			const aborted = Promise.withResolvers<never>();
			signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
			return await aborted.promise;
		});
		const session = makeSession();
		const item = {
			kind: "completion" as const,
			id: (await runEvalCompletion({ prompt: "q", model: "smol" }, { session })).id,
		};
		const outcomes = () => runEvalStatus({ item }, { session }).attempts?.map(attempt => attempt.outcome);
		await started.promise;
		expect(outcomes()).toEqual(["running"]);

		runEvalCancel({ item }, { session });
		await runEvalWait({ items: [item] }, { session });
		expect(outcomes()).toEqual(["cancelled"]);
	});

	it("drops the eviction timer when a running handle is released", async () => {
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const session = makeSession();
		const { id } = retainCompletionHandle("cmp", { session }, async () => {
			started.resolve();
			await gate.promise;
			return { text: "late answer", details: { model: "p/smol", structured: false } };
		});
		const entry = getCompletionHandle(id);
		if (!entry) throw new Error(`Missing completion handle ${id}`);
		await started.promise;

		releaseCompletionHandles("Main");
		gate.resolve();
		await entry.promise;

		expect(getCompletionHandle(id)).toBeUndefined();
		expect(entry.evictionTimer).toBeUndefined();
	});

	it("bounds in-flight handles and admits queued ones as earlier requests settle", async () => {
		const total = EVAL_HANDLE_CONCURRENCY + 8;
		const gate = Promise.withResolvers<void>();
		const admitted = Promise.withResolvers<void>();
		let inFlight = 0;
		let peak = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			peak = Math.max(peak, ++inFlight);
			if (inFlight === EVAL_HANDLE_CONCURRENCY) admitted.resolve();
			await gate.promise;
			inFlight--;
			return assistant({ text: "ok" });
		});
		const session = makeSession();

		const handles = await Promise.all(
			Array.from({ length: total }, () => runEvalCompletion({ prompt: "q", model: "smol" }, { session })),
		);
		await admitted.promise;
		expect(peak).toBe(EVAL_HANDLE_CONCURRENCY);
		gate.resolve();
		const waited = await runEvalWait(
			{ items: handles.map(handle => ({ kind: "completion", id: handle.id })) },
			{ session },
		);

		expect(waited.items.map(item => item.status)).toEqual(Array(total).fill("completed"));
		expect(peak).toBe(EVAL_HANDLE_CONCURRENCY);
	});

	it("pauses the idle watchdog while a slow completion() request is in flight", async () => {
		vi.useFakeTimers();
		try {
			const started = Promise.withResolvers<void>();
			vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
				started.resolve();
				await Bun.sleep(200);
				return assistant({ text: "the answer" });
			});

			const ops: string[] = [];
			using idle = new IdleTimeout(60);
			const pendingResult = runEvalCompletionAndWait(
				{ prompt: "q", model: "smol" },
				{
					session: makeSession(),
					signal: idle.signal,
					emitStatus: event => {
						ops.push(event.op);
						if (event.op === EVAL_TIMEOUT_PAUSE_OP) idle.pause();
						if (event.op === EVAL_TIMEOUT_RESUME_OP) idle.resume();
					},
				},
			);
			await started.promise;
			vi.advanceTimersByTime(200);

			expect((await pendingResult).text).toBe("the answer");
			expect(ops).toEqual([EVAL_TIMEOUT_PAUSE_OP, EVAL_TIMEOUT_RESUME_OP]);
			expect(idle.signal.aborted).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("runEvalCompletion model roles", () => {
	const FAST_1 = makeModel("p", "fast1");
	const FAST_2 = makeModel("p", "fast2");
	const FALLBACK = makeModel("p", "fallback");

	let previousLocalApi: RegisteredCustomApi | undefined;
	beforeEach(() => {
		previousLocalApi = getCustomApi("local-inference");
	});
	afterEach(() => {
		if (previousLocalApi === getCustomApi("local-inference")) return;
		unregisterCustomApis("omp/local-inference");
		if (previousLocalApi) {
			const { streamSimple, sourceId, stream } = previousLocalApi;
			registerCustomApi("local-inference", streamSimple, sourceId, stream);
		}
	});

	/** A session whose `fastrole` model role is `role`, with optional retry chains for it. */
	function roleSession(available: Model<Api>[], role: string, chains?: Record<string, string[]>): ToolSession {
		const session = makeSession({ available, chains });
		session.settings.setModelRole("fastrole", role);
		return session;
	}

	it("runs @tiny without CLI or agent session initialization", async () => {
		unregisterCustomApis("omp/local-inference");
		const tiny = getBundledModel("local", "lfm2.5-230m")!;
		const session = makeSession({ available: [tiny] });
		session.settings.setModelRole("tiny", "local/lfm2.5-230m");
		const chat = vi.spyOn(tinyModelClient, "chat").mockResolvedValue("Local title");

		const result = await complete(session, { model: "@tiny" });

		expect(result.text).toBe("Local title");
		expect(result.details.model).toBe("local/lfm2.5-230m");
		expect(chat.mock.calls[0]?.[2]?.maxTokens).toBe(1024);
	});

	it.each(["tiny", "memory", "judge"])("uses the first eligible text model for @%s", async role => {
		const spy = mockCompletions(0);
		const tiny = getBundledModel("local", "lfm2.5-230m")!;
		const speech = getBundledModel("local", "phonon-31m")!;
		const judge = getBundledModel("typesafe", "jev-1.14.0")!;
		const session = makeSession({ available: [speech, judge, tiny, FAST_1] });
		session.settings.setModelRole(role, "local/phonon-31m,typesafe/jev-1.14.0,local/lfm2.5-230m,p/fast1");

		await complete(session, { model: `@${role}` });
		expect(calledIds(spy)).toEqual([tiny.id]);
	});

	it("does not offer tiny models to chat-only roles", async () => {
		const spy = mockCompletions(0);
		const tiny = getBundledModel("local", "lfm2.5-230m")!;
		const session = roleSession([tiny, FAST_1], "local/lfm2.5-230m,p/fast1");

		await complete(session, { model: "@fastrole" });
		expect(calledIds(spy)).toEqual([FAST_1.id]);
		expect(spy.mock.calls[0]?.[2]).not.toHaveProperty("maxTokens");
	});

	it("explains why a tiny-only role cannot return structured output", async () => {
		const tiny = getBundledModel("local", "lfm2.5-230m")!;
		const session = makeSession({ available: [tiny] });
		session.settings.setModelRole("tiny", "local/lfm2.5-230m");

		await expect(complete(session, { model: "@tiny", schema: { type: "object" } })).rejects.toThrow(
			"structured output requires an available chat model in modelRoles.tiny",
		);
	});

	it("keeps structured @tiny requests on the configured chat model that receives the schema", async () => {
		const tiny = getBundledModel("local", "lfm2.5-230m")!;
		const session = makeSession({ available: [tiny, FAST_1] });
		session.settings.setModelRole("tiny", "local/lfm2.5-230m,p/fast1");
		const spy = mockCompletions(0, assistant({ toolCall: { name: "respond", arguments: { answer: 42 } } }));

		const result = await complete(session, {
			model: "@tiny",
			schema: { type: "object", properties: { answer: { type: "number" } } },
		});

		expect(calledIds(spy)).toEqual([FAST_1.id]);
		expect(JSON.parse(result.text)).toEqual({ answer: 42 });
	});

	it("keeps tiny role retries on the active provider offline", async () => {
		const spy = mockCompletions(1);
		const tiny = getBundledModel("local", "lfm2.5-230m")!;
		const backup = getBundledModel("local", "gemma-3-1b")!;
		const session = makeSession({
			offline: true,
			available: [FAST_1, tiny, backup],
			chains: { tiny: ["p/fast1", "local/gemma-3-1b"] },
		});
		session.getActiveModel = () => tiny;
		session.settings.setModelRole("tiny", "local/lfm2.5-230m");

		await complete(session, { model: "@tiny" });
		expect(calledIds(spy)).toEqual([tiny.id, backup.id]);
		expect(spy.mock.calls[1]?.[2]?.maxTokens).toBe(1024);
	});

	it("resolves the configured first available model and calls completeSimple with that model", async () => {
		const spy = mockCompletions(0);
		const session = roleSession([FAST_1, FAST_2], "p/fast1");

		const result = await complete(session, { model: "@fastrole" });

		expect(result.details.model).toBe("p/fast1");
		expect(calledIds(spy)).toEqual(["fast1"]);
	});

	it("tries the role's chain entry after the role model's completeSimple rejects", async () => {
		const spy = mockCompletions(1, assistant({ text: "fallback answer" }));
		const session = roleSession([FAST_1, FALLBACK], "p/fast1", { fastrole: ["p/fallback"] });

		expect(await complete(session, { model: "@fastrole" })).toEqual({
			text: "fallback answer",
			details: { model: "p/fallback", tier: undefined, structured: false },
		});
		expect(calledIds(spy)).toEqual(["fast1", "fallback"]);
	});

	it("rejects an unknown role instead of matching it against model ids that contain `@`", async () => {
		const spy = mockCompletions(0);
		// Vertex-style ids carry `@`: an unknown `@def` must not substring-match `claude-opus-4-8@default`.
		const session = roleSession([FAST_1, makeModel("google-vertex", "claude-opus-4-8@default")], "p/fast1");

		await expect(complete(session, { model: "@def" })).rejects.toThrow('model role "def"');
		await expect(complete(session, { model: "@def:low" })).rejects.toThrow('model role "def"');
		// A known role later in a list must not carry the unknown first entry into model-id matching.
		await expect(complete(session, { model: "@def,@fastrole" })).rejects.toThrow("one model role, not a list");
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("runEvalCompletion role suffixes, built-in roles and tier names", () => {
	it("applies a :level suffix on the request to a configured role", async () => {
		const spy = mockCompletions(0);
		const session = makeSession({ available: [makeReasoningModel("fast1")] });
		session.settings.setModelRole("fastrole", "p/fast1");

		const result = await complete(session, { model: "@fastrole:low" });

		expect(result.details.model).toBe("p/fast1");
		expect(calledIds(spy)).toEqual(["fast1"]);
		expect(spy.mock.calls[0]?.[2]?.reasoning).toBe(Effort.Low);
	});

	it.each(["low", "max"])("journals a @fastrole:%s request under the role name, not the suffix", async level => {
		mockCompletions(0);
		const sessionManager = SessionManager.inMemory();
		const base = makeSession({ available: [makeReasoningModel("fast1")] });
		base.settings.setModelRole("fastrole", "p/fast1");
		const session = { ...base, sessionManager } as ToolSession;

		await complete(session, { model: `@fastrole:${level}` });

		const journaled = sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(journaled).toHaveLength(1);
		expect(journaled[0]).toMatchObject({ role: "fastrole" });
	});

	it("matches a model-keyed fallback chain at the effort the role configures", async () => {
		const spy = mockCompletions(1, assistant({ text: "fallback answer" }));
		const base = makeSession({
			available: [makeReasoningModel("fast1"), makeModel("p", "fallback")],
			chains: { "p/fast1:low": ["p/fallback"] },
		});
		base.settings.setModelRole("fastrole", "p/fast1:low");
		const session = base;

		expect(await complete(session, { model: "@fastrole" })).toMatchObject({ details: { model: "p/fallback" } });
		expect(calledIds(spy)).toEqual(["fast1", "fallback"]);
	});

	it("resolves a built-in role with no modelRoles entry, such as @smol", async () => {
		const spy = mockCompletions(0);
		const session = makeSession({ roles: {}, available: [makeModel("p", "claude-haiku-5-5")] });

		await complete(session, { model: "@smol" });

		expect(calledIds(spy)).toEqual(["claude-haiku-5-5"]);
	});

	it("maps @default to the default tier, so the active model is preferred over the role", async () => {
		const spy = mockCompletions(0);
		const session = makeSession({ roles: { default: "p/default" }, activeModel: "p/slow" });

		await complete(session, { model: "@default" });

		expect(calledIds(spy)).toEqual(["slow"]);
	});

	it("maps @slow to the slow tier, so it enables thinking on a reasoning model", async () => {
		const spy = mockCompletions(0);
		const session = makeSession({ available: [SMOL, REASONING_SLOW] });

		await complete(session, { model: "@slow" });

		expect(calledIds(spy)).toEqual(["slow"]);
		expect(spy.mock.calls[0]?.[2]?.reasoning).toBe(Effort.High);
	});
});

describe("completion() through eval runtimes", () => {
	const tempDirs: TempDir[] = [];
	afterEach(() => {
		for (const dir of tempDirs.splice(0)) dir.removeSync();
	});
	afterAll(async () => {
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
	});

	function jsOptions() {
		const tempDir = TempDir.createSync("omp-eval-completion-js-");
		tempDirs.push(tempDir);
		return {
			cwd: tempDir.path(),
			sessionId: `js-completion:${crypto.randomUUID()}`,
			session: makeSession({ cwd: tempDir.path() }),
			sessionFile: tempDir.join("session.jsonl"),
		};
	}

	it("exposes plain and structured completion() in the JavaScript runtime", async () => {
		vi.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(assistant({ text: "hello from smol" }))
			.mockResolvedValueOnce(assistant({ toolCall: { name: "respond", arguments: { ok: true, n: 3 } } }));

		const result = await executeJs(
			[
				'const handles = [completion("hi", { model: "smol" }), completion("hi", { schema: { type: "object" } })];',
				"const [plain, structured] = await wait(handles);",
				"return JSON.stringify({ plain, structured, attempts: await handles[0].attempts() });",
			].join("\n"),
			jsOptions(),
		);

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output.trim())).toEqual({
			plain: "hello from smol",
			structured: { ok: true, n: 3 },
			attempts: [{ model: "p/smol", effort: null, outcome: "succeeded" }],
		});
	});

	it("waits for a completion started in an earlier JavaScript cell", async () => {
		const options = jsOptions();
		mockCompletions(0, assistant({ text: "hello from the next cell" }));

		const started = await executeJs(
			'var handles = [completion("hi", { model: "smol" })]; print("started");',
			options,
		);
		expect(started.output.trim()).toBe("started");

		const result = await executeJs("print((await wait(handles))[0]);", options);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("hello from the next cell");
	});

	it("refuses a number passed to wait() instead of returning at once as if it had slept", async () => {
		const result = await executeJs(
			"try { await wait(1800); print('returned'); } catch (error) { print(error.message); }",
			jsOptions(),
		);
		expect(result.exitCode).toBe(0);
		expect(result.output).not.toContain("returned");
		expect(result.output).toContain("not a sleep");
	});

	it("times out waiting on a running completion started in an earlier JavaScript cell", async () => {
		const options = jsOptions();
		// The model call stays running until afterEach releases (aborts) the handle.
		vi.spyOn(ai, "completeSimple").mockImplementation((_model, _context, opts) => {
			const { promise, reject } = Promise.withResolvers<AssistantMessage>();
			opts?.signal?.addEventListener("abort", () => reject(opts.signal?.reason), { once: true });
			return promise;
		});

		expect((await executeJs('var handles = [completion("hi", { model: "smol" })];', options)).exitCode).toBe(0);
		// Real clock: the timeout is enforced by the host `__wait__` bridge across the worker boundary.
		const result = await executeJs(
			"try { await wait(handles, { timeout: 0.05 }); } catch (error) { print(error.name); }",
			options,
		);
		expect(result.output.trim()).toBe("TimeoutError");
	});

	it("exposes plain and structured completion() in the Python runtime", async () => {
		using tempDir = TempDir.createSync("omp-eval-completion-py-");
		const result = await runPythonCompletionsInSubprocess(tempDir);
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output.trim())).toEqual({
			plain: "hello from python",
			structured: { ok: true },
			attempts: [{ model: "p/smol", effort: null, outcome: "succeeded" }],
		});
	});
});
