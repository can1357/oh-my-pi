import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type {
	ExtensionFormDialogResult,
	ExtensionUIDialogOptions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as yieldToAsk from "@oh-my-pi/pi-coding-agent/session/yield-to-ask";
import {
	buildYieldToAskState,
	evaluateYieldToAskScores,
	formatYieldAskAnswer,
	parseExtractedAskSpec,
	renderExtractedAskHtml,
	type YieldToAskScores,
} from "@oh-my-pi/pi-coding-agent/session/yield-to-ask";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { parseHtmlForm, spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

const POSITIVE_SCORES: YieldToAskScores = {
	asksGreenlight: 0.98,
	actionKind: "remainder",
	endOfWorkWrapup: 0.01,
	triggerPhrase: 0.99,
	multipleItems: 0.05,
	needsUserPrereq: 0.02,
};

type FormDialogHandler = (
	html: string,
	options?: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | undefined>;

async function createYieldAskHarness(
	responses: MockResponse[],
	options?: {
		yieldToAsk?: "auto" | "on" | "off";
		backgroundLifecycle?: "interactive" | "externalHost";
		tuiTranscript?: boolean;
		agentKind?: "main" | "sub";
		includeAskTool?: boolean;
		interactivePrompts?: boolean;
		formDialog?: FormDialogHandler;
	},
) {
	const tempDir = TempDir.createSync("pi-yield-to-ask-");
	const mock = createMockModel({ responses });
	const modelRegistry = new ModelRegistry(sharedAuthStorage, "/nonexistent/yield-to-ask-models.yml");
	const getAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(() => [...getAvailable(), mock]);
	const modelSelector = `${mock.provider}/${mock.id}`;
	const settings = Settings.isolated({
		"todo.reminders": false,
		"features.unexpectedStopDetection": "none",
		"features.yieldToAsk": options?.yieldToAsk ?? "on",
		"ask.notify": "off",
		"speech.enabled": false,
		modelRoles: { default: modelSelector, smol: modelSelector, judge: modelSelector },
		"retry.fallbackChains": { judge: [] },
	});

	const recordTool: AgentTool = {
		name: "record",
		label: "Record",
		description: "Record value",
		parameters: type({ value: "string" }),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	const askTool: AgentTool = {
		name: "ask",
		label: "Ask",
		description: "Ask user",
		parameters: type({ html: "string" }),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
	const tools = options?.includeAskTool === false ? [recordTool] : [recordTool, askTool];

	const sessionManager = SessionManager.inMemory(tempDir.path());
	const runtime = new ExtensionRuntime();
	const runner = new ExtensionRunner([], runtime, tempDir.path(), sessionManager, modelRegistry);

	const evalToolSession: ToolSession = {
		cwd: tempDir.path(),
		hasUI: true,
		tuiTranscript: options?.tuiTranscript ?? true,
		backgroundLifecycle: options?.backgroundLifecycle ?? "interactive",
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
	};

	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model: getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock,
			systemPrompt: ["Test"],
			tools,
			messages: [],
		},
		convertToLlm,
		getToolChoice: () => session.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		extensionRunner: runner,
		evalToolSession,
		agentKind: options?.agentKind,
		interactivePrompts: options?.interactivePrompts,
	});

	const uiContext: ExtensionUIContext = {
		...createNoOpUIContext(() => false),
		formDialog: options?.formDialog ?? (async () => undefined),
	};
	await initializeExtensions(session, {
		uiContext,
		mode: "tui",
		reportSendError: () => {},
		reportRuntimeError: () => {},
	});

	const events: AgentSessionEvent[] = [];
	const unsub = session.subscribe(event => {
		events.push(event);
	});
	cleanups.push(async () => {
		unsub();
		await session.dispose();
		tempDir.removeSync();
	});
	return { session, mock, events };
}

describe("yield-to-ask pure contracts", () => {
	it("gates on asksGreenlight, excludes commit_ship / end-of-work wrap-ups, and respects manual-prereq veto", () => {
		expect(evaluateYieldToAskScores(POSITIVE_SCORES)).toBe(true);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, asksGreenlight: 0.84 })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, actionKind: "none" })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, actionKind: "commit_ship" })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, endOfWorkWrapup: 0.5 })).toBe(false);
		expect(evaluateYieldToAskScores({ ...POSITIVE_SCORES, needsUserPrereq: 0.6 })).toBe(false);
	});

	it("preserves the closing trigger phrase in tail-biased JudgmentState slicing", () => {
		const opening = `Summary: ${"x".repeat(400)}`;
		const middle = "m".repeat(3200);
		const closing = 'I mapped all 19 slices. Say "launch" and I will start the wave.';
		const state = buildYieldToAskState({
			userRequest: "refactor the modules",
			assistantReply: `${opening}\n${middle}\n${closing}`,
		});
		expect(state.assistant_reply).toContain('Say "launch" and I will start the wave.');
	});

	it("renders structured JSON deterministically into valid ask HTML with zero label drops", () => {
		const raw = [
			"```json",
			JSON.stringify({
				kind: "form",
				fields: [
					{
						name: "commit",
						legend: "Commit `main.ts` <now>?",
						multi: false,
						options: [
							{ value: "commit", label: "Commit `main.ts`", checked: true },
							{ value: "skip", label: "Leave uncommitted", checked: true },
							{ value: "other", label: "Other (specify)" },
						],
					},
					{
						name: "extras",
						legend: "Also run:",
						multi: true,
						options: [
							{ value: "push", label: "Push to `origin`" },
							{ value: "tag", label: "Tag release" },
						],
					},
				],
			}),
			"```",
		].join("\n");

		const spec = parseExtractedAskSpec(raw);
		expect(spec?.kind).toBe("form");
		const rendered = renderExtractedAskHtml(spec!);
		expect(rendered).toBeDefined();
		expect(rendered!.html).toContain("<code>main.ts</code>");
		expect(rendered!.html).toContain("&lt;now&gt;");

		const parsed = parseHtmlForm(rendered!.html);
		expect(parsed.fields).toHaveLength(2);
		const radio = parsed.fields[0]!;
		expect(radio.kind).toBe("choice");
		if (radio.kind === "choice") {
			// Stripped accidental "Other", kept both labels intact, and enforced single checked radio.
			expect(radio.options).toHaveLength(2);
			expect(spansText(radio.options[0]!.label)).toBe("Commit main.ts");
			expect(radio.options[0]!.checked).toBe(true);
			expect(radio.options[1]!.checked).toBe(false);
		}
	});

	it("renders multi-card booldeck, degrades 1-card booldeck to radio, and drops kind=none", () => {
		const deck = renderExtractedAskHtml({
			kind: "booldeck",
			prompt: "Confirm actions",
			yes: "Do",
			no: "Skip",
			cards: [
				{ name: "ban", text: "Ban 541 accounts?" },
				{ name: "cap", text: "Cap sign-ups at 10/day?" },
			],
		});
		expect(deck?.form.cards).toHaveLength(2);
		expect(deck?.form.cards[0]?.yes).toBe("Do");

		const singleCard = renderExtractedAskHtml({
			kind: "booldeck",
			yes: "Run",
			no: "Skip",
			cards: [{ name: "tests", text: "Run the remaining tests?" }],
		});
		expect(singleCard?.form.cards).toHaveLength(0);
		expect(singleCard?.form.fields).toHaveLength(1);

		expect(renderExtractedAskHtml({ kind: "none" })).toBeUndefined();
	});

	it("formats submitted answers, option notes, and shifted image markers", () => {
		const rendered = renderExtractedAskHtml({
			kind: "booldeck",
			yes: "Do",
			no: "Skip",
			cards: [
				{ name: "ban", text: "Ban 541 accounts?" },
				{ name: "cap", text: "Cap sign-ups at 10/day?" },
			],
		})!;
		const formatted = formatYieldAskAnswer(rendered.form, {
			data: { ban: true, cap: false },
			notes: [
				{
					name: "cap",
					question: "Cap sign-ups at 10/day?",
					option: "Skip",
					value: false,
					text: "See [Image #1]",
					images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
				},
			],
		});
		expect(formatted?.text).toContain("- Ban 541 accounts? → Do");
		expect(formatted?.text).toContain("- Cap sign-ups at 10/day? → Skip");
		expect(formatted?.text).toContain("See [Image #1]");
		expect(formatted?.images).toHaveLength(1);

		expect(formatYieldAskAnswer(rendered.form, { data: {} })).toBeUndefined();
	});
});

describe("extractYieldAskForm", () => {
	it.each([
		{
			when: "the smol model and its configured fallback fail",
			roles: { default: "mine/main", smol: "mine/small:low" },
			chains: { smol: ["mine/backup"] },
			asked: ["mine/small:low", "mine/backup"],
		},
		{
			// The default's `:high` stays behind: the form has a time limit.
			when: "smol is not configured",
			roles: { default: "mine/main:high" },
			chains: {},
			asked: ["mine/main"],
		},
	])("asks only models the user chose when $when", async ({ roles, chains, asked }) => {
		// An available model from the built-in smol list that the user never chose.
		const unchosen = createMockModel({ provider: "openrouter", id: "anthropic/claude-haiku-5.5" });
		const chosen = ["main", "small", "backup"].map(id => createMockModel({ provider: "mine", id, reasoning: true }));
		const requested: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
			requested.push(`${model.provider}/${model.id}${options?.reasoning ? `:${options.reasoning}` : ""}`);
			return model.id === "main"
				? assistantMessage('{"kind":"none"}')
				: assistantMessage("", { stopReason: "error", errorMessage: "429 rate limited retry-after-ms=133200000" });
		});

		await yieldToAsk.extractYieldAskForm(
			{ userRequest: "fix the bug", assistantReply: "Found it. Say the word and I will apply the fix." },
			{
				settings: Settings.isolated({ modelRoles: roles, "retry.fallbackChains": chains }),
				registry: {
					getAvailable: () => [unchosen, ...chosen],
					getApiKey: async () => "test-key",
					resolver: () => async () => "test-key",
				} as never,
			},
		);

		expect(requested).toEqual([...asked]);
	});
});

describe("AgentSession yield-to-ask lifecycle", () => {
	it("never marks the turn complete while classifying or showing the ask, then continues the same run on submit", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		const dialogAnswer = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
		let runActiveDuringDialog = false;
		let agentEndsDuringDialog = -1;
		let dialogTimeout: number | undefined = 999;

		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "apply_fix",
					legend: "Apply the fix and run tests?",
					multi: false,
					options: [
						{ value: "apply", label: "Apply fix and test", checked: true },
						{ value: "skip", label: "Leave untouched" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.02, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{
					content: ["Found the root cause. Say the word and I will apply the fix and run tests."],
					stopReason: "stop",
				},
				{ content: ["Applied the fix and verified tests pass."], stopReason: "stop" },
			],
			{
				formDialog: async (_html, options) => {
					runActiveDuringDialog = session.isRunActive;
					agentEndsDuringDialog = events.filter(event => event.type === "agent_end").length;
					dialogTimeout = options?.timeout;
					dialogOpened.resolve();
					return await dialogAnswer.promise;
				},
			},
		);

		const promptPromise = session.prompt("fix the bug");
		await dialogOpened.promise;

		expect(runActiveDuringDialog).toBe(true);
		expect(agentEndsDuringDialog).toBe(0);
		expect(dialogTimeout).toBeUndefined();

		dialogAnswer.resolve({ data: { apply_fix: "apply" } });
		await promptPromise;
		await session.waitForRunEnd();

		const agentEnds = events.filter(event => event.type === "agent_end");
		expect(agentEnds).toHaveLength(1);
		expect(session.isRunActive).toBe(false);

		const userTexts = session.messages
			.filter(message => message.role === "user")
			.map(message =>
				typeof message.content === "string"
					? message.content
					: message.content
							.filter(block => block.type === "text")
							.map(block => block.text)
							.join(""),
			);
		expect(userTexts).toContain("Apply the fix and run tests? → Apply fix and test");
	});

	it("lets the turn settle cleanly with no extra turn when the user cancels the extracted ask", async () => {
		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "commit",
					legend: "Commit the fix?",
					multi: false,
					options: [
						{ value: "commit", label: "Commit it", checked: true },
						{ value: "hold", label: "Leave uncommitted" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk").mockResolvedValueOnce({
			shouldExtract: true,
			scores: POSITIVE_SCORES,
		});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{ content: ['Say "commit" and I will commit it.'], stopReason: "stop" },
				{ content: ["UNEXPECTED SECOND TURN"], stopReason: "stop" },
			],
			{ formDialog: async () => undefined },
		);

		await session.prompt("fix the bug");
		await session.waitForRunEnd();

		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		const assistantMessages = session.messages.filter(message => message.role === "assistant");
		expect(assistantMessages).toHaveLength(1);
		expect(assistantMessages[0]!.stopReason).toBe("stop");
	});

	it("aborts the open extracted ask immediately when the user sends a new prompt from the composer", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		let dialogAborted = false;

		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "commit",
					legend: "Commit the fix?",
					multi: false,
					options: [
						{ value: "commit", label: "Commit it", checked: true },
						{ value: "hold", label: "Leave uncommitted" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.01, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session } = await createYieldAskHarness(
			[
				{ content: ['Say "commit" and I will commit it.'], stopReason: "stop" },
				{ content: ["Skipped commit and fixed Y instead."], stopReason: "stop" },
			],
			{
				formDialog: (_html, options) => {
					dialogOpened.resolve();
					const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							dialogAborted = true;
							resolve(undefined);
						},
						{ once: true },
					);
					return promise;
				},
			},
		);

		const firstPrompt = session.prompt("fix X");
		await dialogOpened.promise;

		await session.prompt("ignore that, fix Y instead");
		await firstPrompt;
		await session.waitForRunEnd();

		expect(dialogAborted).toBe(true);
		const lastAssistant = session.getLastAssistantMessage();
		const lastText = lastAssistant?.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		expect(lastText).toBe("Skipped commit and fixed Y instead.");
	});

	it("aborts the open extracted ask and runs the new turn when steered from the composer", async () => {
		const dialogOpened = Promise.withResolvers<void>();
		let dialogAborted = false;

		const extracted = renderExtractedAskHtml({
			kind: "form",
			fields: [
				{
					name: "commit",
					legend: "Commit the fix?",
					multi: false,
					options: [
						{ value: "commit", label: "Commit it", checked: true },
						{ value: "hold", label: "Leave uncommitted" },
					],
				},
			],
		})!;

		vi.spyOn(yieldToAsk, "classifyYieldToAsk")
			.mockResolvedValueOnce({ shouldExtract: true, scores: POSITIVE_SCORES })
			.mockResolvedValue({
				shouldExtract: false,
				scores: { ...POSITIVE_SCORES, asksGreenlight: 0.01, actionKind: "none" },
			});
		vi.spyOn(yieldToAsk, "extractYieldAskForm").mockResolvedValueOnce(extracted);

		const { session, events } = await createYieldAskHarness(
			[
				{ content: ['Say "commit" and I will commit it.'], stopReason: "stop" },
				{ content: ["Handled the steered request instead."], stopReason: "stop" },
			],
			{
				formDialog: (_html, options) => {
					dialogOpened.resolve();
					const { promise, resolve } = Promise.withResolvers<ExtensionFormDialogResult | undefined>();
					options?.signal?.addEventListener(
						"abort",
						() => {
							dialogAborted = true;
							resolve(undefined);
						},
						{ once: true },
					);
					return promise;
				},
			},
		);

		const firstPrompt = session.prompt("fix X");
		await dialogOpened.promise;

		// Matches the interactive composer's streaming submission path while `#promptInFlightCount > 0`.
		await session.prompt("skip commit, do Z instead", { streamingBehavior: "steer" });
		await firstPrompt;
		await session.waitForRunEnd();

		expect(dialogAborted).toBe(true);
		expect(events.filter(event => event.type === "agent_end")).toHaveLength(1);
		const lastAssistant = session.getLastAssistantMessage();
		const lastText = lastAssistant?.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("");
		expect(lastText).toBe("Handled the steered request instead.");
	});

	it("skips classification when ask tool is disabled, in rpc/externalHost modes, in subagents, or when setting is off", async () => {
		const classifySpy = vi.spyOn(yieldToAsk, "classifyYieldToAsk").mockResolvedValue({
			shouldExtract: true,
			scores: POSITIVE_SCORES,
		});

		const cases = [
			{ label: "ask tool disabled", options: { includeAskTool: false } },
			{
				label: "rpc-ui / externalHost",
				options: { backgroundLifecycle: "externalHost" as const, tuiTranscript: false },
			},
			{ label: "subagent", options: { agentKind: "sub" as const } },
			{ label: "setting off", options: { yieldToAsk: "off" as const } },
		];

		for (const testCase of cases) {
			const { session } = await createYieldAskHarness(
				[{ content: ['Say "commit" and I will add it.'], stopReason: "stop" }],
				testCase.options,
			);
			await session.prompt(`test ${testCase.label}`);
			await session.waitForRunEnd();
		}

		// Also verify runtime deactivation of `ask` disables yield-to-ask.
		const { session: runtimeDisabled } = await createYieldAskHarness([
			{ content: ['Say "commit" and I will add it.'], stopReason: "stop" },
		]);
		runtimeDisabled.setActiveToolsByName(["record"]);
		await runtimeDisabled.prompt("test runtime disable");
		await runtimeDisabled.waitForRunEnd();

		expect(classifySpy).not.toHaveBeenCalled();
	});
});
