import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { type AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import {
	AggregationTemporality,
	type DataPoint,
	type Histogram,
	InMemoryMetricExporter,
	MeterProvider,
	PeriodicExportingMetricReader,
} from "@opentelemetry/sdk-metrics";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { ComposerPredictionController } from "@oh-my-pi/pi-coding-agent/modes/controllers/composer-prediction-controller";
import { cfgComposerPredictionAlternatives } from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	parseComposerPrediction,
	parseComposerPredictions,
} from "@oh-my-pi/pi-coding-agent/session/composer-prediction";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LIVE_DELEGATION_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { getHistoryDbPath, TempDir } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { typeKeys } from "./helpers/tcodingagen30-composer";

describe("parseComposerPrediction", () => {
	it("normalizes a reply to the single line the composer shows", () => {
		expect(parseComposerPrediction("  run the\n  tests\t now ")).toBe("run the tests now");
		expect(parseComposerPrediction('"ship it"')).toBe("ship it");
		expect(parseComposerPrediction("“ship it”")).toBe("ship it");
		expect(parseComposerPrediction('use "bun test" here')).toBe('use "bun test" here');
	});

	it("rejects skips, empty replies, and rambling", () => {
		expect(parseComposerPrediction("NO_PREDICTION")).toBeUndefined();
		expect(parseComposerPrediction("NO_PREDICTION.")).toBeUndefined();
		expect(parseComposerPrediction(' "" ')).toBeUndefined();
		expect(parseComposerPrediction("word ".repeat(200))).toBeUndefined();
		expect(parseComposerPrediction("check $$SEC1$$")).toBeUndefined();
		expect(parseComposerPrediction("compare $$IMG1$$ with $$IMG2$$")).toBeUndefined();
		expect(parseComposerPrediction("echo $$APIKEY_ABCD1234:U$$")).toBeUndefined();
	});
});

describe("parseComposerPredictions", () => {
	it("reads one alternative per line, most likely first, without list markers, quotes, or repeats", () => {
		const reply = '1. run the tests\n- "ship it"\nRun the tests!\n\n* show the diff\n2) revert it\nopen a PR';

		expect(parseComposerPredictions(reply, 4)).toEqual(["run the tests", "ship it", "show the diff", "revert it"]);
		expect(parseComposerPredictions(reply, 2)).toEqual(["run the tests", "ship it"]);
	});

	it("declines on a leading skip and drops unusable lines after a real one", () => {
		expect(parseComposerPredictions("NO_PREDICTION", 4)).toBeUndefined();
		expect(parseComposerPredictions("\nNO_PREDICTION\nship it", 4)).toBeUndefined();
		expect(parseComposerPredictions(`ship it\nNO_PREDICTION\n${"word ".repeat(200)}\n""`, 4)).toEqual(["ship it"]);
		expect(parseComposerPredictions(" \n", 4)).toBeUndefined();
	});

	it("drops a leading preamble line and keeps distinct lines without letters or digits", () => {
		expect(parseComposerPredictions("Here are some options:\nrun the tests\nship it", 4)).toEqual([
			"run the tests",
			"ship it",
		]);
		expect(parseComposerPredictions("fix this:", 4)).toEqual(["fix this:"]);
		expect(parseComposerPredictions("👍\n?\n👍\nok", 4)).toEqual(["👍", "?", "ok"]);
	});
});

interface PendingTurn {
	options: EphemeralTurnOptions;
	resolve: (result: EphemeralTurnResult) => void;
	reject: (error: unknown) => void;
	/** Settles after the controller's own continuation, which awaited it first. */
	promise: Promise<EphemeralTurnResult>;
}

interface HarnessOptions {
	enabled?: boolean;
	streaming?: boolean;
	alternatives?: boolean;
	draft?: string;
	compacting?: boolean;
	focusedAgentId?: string;
	/** What `ephemeralMaxTokensPreservesRequest()` reports for the session. */
	capPreservesRequest?: boolean;
	model?: Model;
	thinkingLevel?: ThinkingLevel;
	deadlineMs?: number;
	/** Value of the `composer.predictionTimeoutMs` setting; unset leaves the setting unconfigured. */
	predictionTimeoutMs?: number;
	meterProvider?: MeterProvider;
	sessionManager?: SessionManager;
}

const MODEL = { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" } as Model;

function userMessage(content: string, timestamp: number): Message {
	return { role: "user", content, timestamp } as Message;
}

/** A background job's result, delivered to the agent rather than typed by the user. */
function jobResult(timestamp: number): AgentMessage {
	return {
		role: "custom",
		customType: "async-result",
		content: "job finished",
		display: true,
		attribution: "agent",
		timestamp,
	} as AgentMessage;
}

function harness(options: HarnessOptions = {}) {
	const turns: PendingTurn[] = [];
	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const firstLeafId = options.sessionManager
		? sessionManager.getLeafId()
		: sessionManager.appendMessage(userMessage("fix the bug", 1));
	const messages: AgentMessage[] = options.sessionManager
		? sessionManager.buildSessionContext().messages
		: [userMessage("fix the bug", 1)];
	const session = {
		model: options.model ?? MODEL,
		thinkingLevel: options.thinkingLevel,
		// Provider-facing id, as after `/fresh` or with an SDK `providerSessionId`: not the journal's.
		sessionId: "provider-session",
		isStreaming: options.streaming ?? false,
		isCompacting: options.compacting ?? false,
		messages,
		sessionManager,
		ephemeralMaxTokensPreservesRequest: () => options.capPreservesRequest ?? true,
		runEphemeralTurn(turnOptions: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
			const { promise, resolve, reject } = Promise.withResolvers<EphemeralTurnResult>();
			turns.push({ options: turnOptions, resolve, reject, promise });
			return promise;
		},
	};
	const editor = new Composer({ text: options.draft ?? "" });
	const ctx = {
		settings: Settings.isolated({
			"composer.predictions": options.enabled ?? true,
			"composer.predictionAlternatives": options.alternatives ?? false,
			...(options.predictionTimeoutMs === undefined
				? {}
				: { "composer.predictionTimeoutMs": options.predictionTimeoutMs }),
		}),
		viewSession: session,
		focusedAgentId: options.focusedAgentId,
		composer: editor,
	} as unknown as ConstructorParameters<typeof ComposerPredictionController>[0];
	const controller = new ComposerPredictionController(ctx, {
		deadlineMs: options.deadlineMs,
		meterProvider: options.meterProvider,
	});
	// The composer's ghost reads `choices` reactively: count the changes it would repaint on.
	let renders = -1;
	createRoot(() =>
		effect(() => {
			void controller.choices;
			renders++;
		}),
	);
	const reply = async (index: number, replyText: string) => {
		const turn = turns[index]!;
		const assistantMessage = createAssistantMessage(replyText);
		assistantMessage.api = MODEL.api;
		assistantMessage.provider = MODEL.provider;
		assistantMessage.model = MODEL.id;
		assistantMessage.usage.input = 10;
		assistantMessage.usage.output = 5;
		assistantMessage.usage.totalTokens = 15;
		turn.options.onUsage?.(assistantMessage);
		turn.resolve({ replyText, assistantMessage, messages: [assistantMessage] });
		await turn.promise;
	};
	/** A provider can report billed usage before the side turn rejects. */
	const fail = async (index: number, error: unknown, message?: EphemeralTurnResult["assistantMessage"]) => {
		const turn = turns[index]!;
		if (message) turn.options.onUsage?.(message);
		turn.reject(error);
		await turn.promise.catch(() => {});
	};
	return {
		controller,
		editor,
		settings: ctx.settings,
		turns,
		messages,
		firstLeafId,
		reply,
		fail,
		/** The user replaces the composer draft. */
		type: (text: string) => editor.setText(text),
		/** The composer painted the ghost (its first painted frame counts the prediction as shown). */
		paint: () => controller.shown(),
		/** The user inserted the alternative at `rank` (Tab or Right). */
		accept: (rank: number) => {
			const choice = controller.choices?.[rank];
			if (choice !== undefined) editor.setText(choice);
			controller.accepted(rank);
		},
		renders: () => renders,
		usageEntries: () => sessionManager.getEntries().filter(entry => entry.type === "model_usage"),
		/** A new message lands on the journal and in the live history. */
		advance: (content: string) => {
			sessionManager.appendMessage(userMessage(content, 2));
			messages.push(userMessage(content, 2));
		},
	};
}

async function offer(options: HarnessOptions = {}, text = "now run the tests", typed?: string) {
	const prediction = harness(options);
	prediction.controller.request();
	if (typed !== undefined) prediction.type(typed);
	await prediction.reply(0, text);
	return prediction;
}

describe("ComposerPredictionController", () => {
	it("offers the reply for the conversation it was predicted from", async () => {
		const { controller, reply, renders } = harness();
		controller.request();
		expect(controller.choices).toBeUndefined();

		await reply(0, "now run the tests");

		expect(controller.choices).toEqual(["now run the tests"]);
		expect(renders()).toBe(1);
	});

	it("splits the reply into alternatives only with composer.predictionAlternatives on", async () => {
		for (const alternatives of [false, true]) {
			const prediction = await offer({ alternatives }, "run the tests\nship it");
			expect(prediction.controller.choices).toEqual(
				alternatives ? ["run the tests", "ship it"] : ["run the tests ship it"],
			);
		}
	});

	it("does not request while disabled, drafted, compacting, or viewing a subagent", () => {
		const blocked = [
			harness({ enabled: false }),
			harness({ draft: "my own message" }),
			harness({ draft: "  " }),
			harness({ compacting: true }),
			harness({ focusedAgentId: "0-Explore" }),
		];
		for (const { controller } of blocked) controller.request();

		expect(blocked.map(h => h.turns.length)).toEqual([0, 0, 0, 0, 0]);
	});

	const REASONING_MODEL = { ...MODEL, reasoning: true } as Model;
	const PER_MESSAGE_EFFORT_MODEL = { ...REASONING_MODEL, compat: { supportsPerMessageEffort: true } } as Model;
	it.each([
		["a non-reasoning model", { capPreservesRequest: true }, 4096],
		["a cap that would change the request", { capPreservesRequest: false }, undefined],
		// Gemini through OpenRouter: it thought through the whole cap and replied with nothing.
		["reasoning at the session's effort", { model: REASONING_MODEL, thinkingLevel: ThinkingLevel.High }, undefined],
		["reasoning turned off", { model: REASONING_MODEL, thinkingLevel: ThinkingLevel.Off }, 4096],
		["effort lowered per message", { model: PER_MESSAGE_EFFORT_MODEL, thinkingLevel: ThinkingLevel.High }, 4096],
	] as const)(
		"caps the side turn's output for %s only where reasoning cannot spend the cap",
		(_label, options, cap) => {
			const { controller, turns } = harness(options);
			controller.request();

			expect(turns).toHaveLength(1);
			expect(turns[0]!.options.maxTokens).toBe(cap);
		},
	);

	it("aborts a stalled prediction at the deadline", async () => {
		const { controller, turns } = harness({ deadlineMs: 20 });
		controller.request();
		const signal = turns[0]!.options.signal!;
		expect(signal.aborted).toBe(false);

		const { promise, resolve } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => resolve(), { once: true });
		await promise;

		expect(signal.reason).toBeInstanceOf(DOMException);
		expect((signal.reason as DOMException).name).toBe("TimeoutError");
	});

	it("bounds the prediction request with composer.predictionTimeoutMs instead of the built-in deadline (#22244)", async () => {
		const { controller, turns } = harness({ predictionTimeoutMs: 1_000 });
		controller.request();
		const signal = turns[0]!.options.signal!;
		const { promise, resolve } = Promise.withResolvers<"aborted" | "built-in deadline">();
		signal.addEventListener("abort", () => resolve("aborted"), { once: true });
		// Real clock on purpose: `AbortSignal.timeout` is a platform timer `vi.useFakeTimers()`
		// cannot advance. The built-in deadline is 15 s, so an ignored setting must fail by
		// assertion at ~1.5 s, not burn into bun's 5 s test timeout with no assertion reached.
		const timer = setTimeout(() => resolve("built-in deadline"), 1_500);

		await Bun.sleep(50);
		expect(signal.aborted).toBe(false);
		expect(await promise).toBe("aborted");
		clearTimeout(timer);
		expect((signal.reason as DOMException).name).toBe("TimeoutError");
	});

	it("journals the request's usage on the branch it was made from, even when the reply is discarded", async () => {
		const { controller, reply, usageEntries, firstLeafId, advance } = harness();
		controller.request();
		advance("something else");

		await reply(0, "too late");

		expect(controller.choices).toBeUndefined();
		expect(usageEntries()).toEqual([
			expect.objectContaining({
				purpose: "composer-prediction",
				parentId: firstLeafId,
				usage: expect.objectContaining({ input: 10, output: 5 }),
				// Kept for `omp stats`, marked so a resume does not revive it.
				completion: { reply: "too late", offered: false },
			}),
		]);
	});

	it("journals provider errors before a prediction rejects", async () => {
		const { controller, fail, usageEntries, firstLeafId } = harness();
		controller.request();
		await fail(0, new Error("529 overloaded_error"), {
			api: MODEL.api,
			provider: MODEL.provider,
			model: MODEL.id,
			usage: { input: 0, output: 0 },
			stopReason: "error",
			errorMessage: "529 overloaded_error",
		} as EphemeralTurnResult["assistantMessage"]);

		expect(usageEntries()).toEqual([
			expect.objectContaining({
				purpose: "composer-prediction",
				parentId: firstLeafId,
				stopReason: "error",
				errorMessage: "529 overloaded_error",
			}),
		]);
	});

	it("hides a prediction once the conversation moves past it", async () => {
		const { controller, messages, reply } = harness();
		controller.request();
		await reply(0, "now run the tests");

		messages.push(userMessage("something else", 2));

		expect(controller.choices).toBeUndefined();
	});

	it("keeps the prediction through a turn the user did not start, until they send a message", async () => {
		const { controller, messages, turns, type, renders } = await offer();

		// A background job reports and the agent answers it: the run starts without the user.
		messages.push(jobResult(2));
		controller.hold();
		messages.push(createAssistantMessage("The build passed."));
		expect(controller.choices).toEqual(["now run the tests"]);

		// A draft blocks the next request, which leaves the standing prediction alone.
		type("now");
		controller.request();
		expect(turns).toHaveLength(1);
		expect(controller.choices).toEqual(["now run the tests"]);

		// Their message retires it as it starts to land, in a repaint: the transcript itself is not reactive.
		const painted = renders();
		controller.observe(jobResult(3));
		expect(renders()).toBe(painted);
		controller.observe(userMessage("something else", 4));
		expect(renders()).toBe(painted + 1);
		expect(controller.choices).toBeUndefined();
	});

	it("retires the prediction for a prompt the harness sends, a spoken request, and a rewritten transcript", async () => {
		// A continue the user asked for looks like an automatic one, so neither holds the prediction.
		const continued = await offer();
		continued.messages.push({
			role: "developer",
			content: "continue",
			synthetic: true,
			attribution: "agent",
			timestamp: 2,
		} as AgentMessage);
		expect(continued.controller.choices).toBeUndefined();

		// A voice call delegates what the user said under the agent's attribution.
		const spoken = await offer();
		spoken.messages.push({ ...jobResult(2), customType: LIVE_DELEGATION_MESSAGE_TYPE } as AgentMessage);
		expect(spoken.controller.choices).toBeUndefined();

		// A compaction that drops the turn the prediction answered leaves only the agent's side behind.
		const rewritten = await offer();
		rewritten.messages.push(jobResult(2));
		expect(rewritten.controller.choices).toEqual(["now run the tests"]);
		rewritten.messages.splice(0, rewritten.messages.length, createAssistantMessage("Summary so far."));
		expect(rewritten.controller.choices).toBeUndefined();
	});

	it("hands the standing alternatives to the next request and shows them until its reply replaces them", async () => {
		const { controller, messages, turns, reply } = await offer(
			{ alternatives: true },
			"now run the tests\nopen a PR",
		);
		expect(turns[0]!.options.promptText).not.toContain("now run the tests");

		messages.push(jobResult(2), createAssistantMessage("The tests passed."));
		controller.request();

		expect(turns[1]!.options.promptText).toContain("now run the tests\n");
		expect(turns[1]!.options.promptText).toContain("open a PR\n");
		expect(controller.choices).toEqual(["now run the tests", "open a PR"]);

		await reply(1, "open a PR\nship it");
		expect(controller.choices).toEqual(["open a PR", "ship it"]);
	});

	it("drops the standing prediction when the next request declines, and keeps it when that request fails", async () => {
		const declined = await offer();
		declined.messages.push(jobResult(2), createAssistantMessage("The tests passed."));
		declined.controller.request();
		await declined.reply(1, "NO_PREDICTION");
		expect(declined.controller.choices).toBeUndefined();

		const failed = await offer();
		failed.messages.push(jobResult(2), createAssistantMessage("The tests passed."));
		failed.controller.request();
		await failed.fail(1, new Error("529 overloaded_error"));
		expect(failed.controller.choices).toEqual(["now run the tests"]);
	});

	it("keeps the prediction when a silent advisor card lands during or after the request", async () => {
		const advisorCard = (timestamp: number) =>
			({ role: "custom", customType: "advisor", content: "note", display: true, timestamp }) as AgentMessage;
		const { controller, messages, reply } = harness();
		controller.request();
		messages.push(advisorCard(2));
		await reply(0, "now run the tests");
		expect(controller.choices).toEqual(["now run the tests"]);

		messages.push(advisorCard(3));
		expect(controller.choices).toEqual(["now run the tests"]);
	});

	it("drops a preview when the conversation advances without cancelling the prediction", async () => {
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage(createAssistantMessage("Ready."));
		const { controller, editor, messages } = await offer(
			{ alternatives: true, sessionManager },
			"run tests\nrun lint",
		);
		editor.setPredictions({
			choices: () => controller.choices,
			shown() {},
			accepted: rank => controller.accepted(rank),
		});
		typeKeys(editor, "r", "\x1b.");
		const bar = editor.node.children().find(node => node.key() === "bar")!;
		const counter = () =>
			bar
				.children()
				.find(node => node.props().role === "omp.composer.cycle")
				?.props();
		expect(counter()).toMatchObject({ text: "2/2" });
		expect(editor.field.props()).toMatchObject({ ghost: "un lint" });
		for (const excludeFromContext of [true, false]) {
			messages.push({
				role: "custom",
				customType: "update",
				content: "new",
				display: false,
				excludeFromContext,
				timestamp: 2,
			});
			sessionManager.appendCustomMessageEntry("update", "new", false, undefined, "agent", 2, excludeFromContext);
			if (excludeFromContext) expect(counter()).toMatchObject({ text: "2/2" });
		}
		expect(counter()).toBeUndefined();
		expect(editor.field.props()).not.toHaveProperty("ghost", expect.anything());
		expect([editor.text(), editor.cursor()]).toEqual(["r", 1]);
		typeKeys(editor, "\x1b[C");
		expect(editor.text()).toBe("r");
	});

	it("keeps only the first choice if alternatives are disabled while waiting for a reply", async () => {
		using dir = TempDir.createSync("pi-prediction-toggle-");
		const manager = SessionManager.create(dir.path(), dir.path());
		manager.appendMessage(createAssistantMessage("Ready."));
		const { controller, editor, settings, reply } = harness({ alternatives: true, sessionManager: manager });
		editor.setPredictions({
			choices: () => controller.choices,
			shown() {},
			accepted: rank => controller.accepted(rank),
		});
		controller.request();
		cfgComposerPredictionAlternatives.override(settings, false);
		await reply(0, "run tests\nrun lint");
		expect(controller.choices).toEqual(["run tests"]);
		const bar = editor.node.children().find(node => node.key() === "bar")!;
		expect(bar.children().some(node => node.props().role === "omp.composer.cycle")).toBe(false);
		typeKeys(editor, "\x1b.", "\t");
		expect(editor.text()).toBe("run tests");
		controller.cancel();
		const file = manager.getSessionFile()!;
		await manager.close();
		const reopened = await SessionManager.open(file);
		try {
			for (const alternatives of [false, true]) {
				const resumed = harness({ alternatives, sessionManager: reopened });
				resumed.controller.restore();
				expect(resumed.controller.choices).toEqual(["run tests"]);
				resumed.controller.cancel();
			}
		} finally {
			await reopened.close();
		}
	});

	it("keeps the prediction when a row kept out of context lands, but not when a context message does", async () => {
		const extensionRow = (timestamp: number, excludeFromContext: boolean) =>
			({
				role: "custom",
				customType: "plugin-stats",
				content: "row",
				display: true,
				excludeFromContext,
				timestamp,
			}) as AgentMessage;
		const { controller, messages, reply } = harness();
		controller.request();
		messages.push(extensionRow(2, true));
		await reply(0, "now run the tests");
		expect(controller.choices).toEqual(["now run the tests"]);

		messages.push(extensionRow(3, false));
		expect(controller.choices).toBeUndefined();
	});

	it("drops a reply that lands after cancel or a newer request", async () => {
		const { controller, turns, reply } = harness();
		controller.request();
		controller.cancel();
		expect(turns[0]!.options.signal?.aborted).toBe(true);
		await reply(0, "stale prediction");
		expect(controller.choices).toBeUndefined();

		controller.request();
		controller.request();
		await reply(1, "superseded prediction");
		expect(controller.choices).toBeUndefined();
		await reply(2, "latest prediction");
		expect(controller.choices).toEqual(["latest prediction"]);
	});
});

describe("composer prediction history", () => {
	const dirs = useTempAgentDir("omp-composer-prediction-history-");

	function readOffers() {
		using db = new Database(getHistoryDbPath(dirs.dir), { readonly: true });
		return db
			.query<
				{
					id: number;
					session_id: string;
					session_path: string;
					turn_id: string;
					text: string;
					accepted: number;
				},
				[]
			>(`
			SELECT o.*, a.offer_id IS NOT NULL AS accepted
			FROM composer_prediction_offers o LEFT JOIN composer_prediction_accepts a ON a.offer_id = o.id
			ORDER BY o.id
		`)
			.all();
	}

	it("records the offered text and turn, linking only the alternative inserted", async () => {
		const manager = SessionManager.create(dirs.cwd);
		try {
			const turnId = manager.appendMessage(createAssistantMessage("The change is ready."));
			const prediction = await offer(
				{ alternatives: true, sessionManager: manager },
				'1. "Run the tests"\n2. Show the diff',
			);
			prediction.paint();
			prediction.paint();
			prediction.accept(1);
			prediction.accept(1);

			const provenance = {
				id: expect.any(Number),
				session_id: manager.getSessionId(),
				session_path: manager.getSessionFile()!,
				turn_id: turnId,
			};
			const visible = [
				{ ...provenance, text: "Run the tests", accepted: 0 },
				{ ...provenance, text: "Show the diff", accepted: 1 },
			];
			expect(readOffers()).toEqual(visible);

			prediction.controller.cancel();
			const nextTurnId = manager.appendMessage(createAssistantMessage("The review is ready."));
			const hidden = await offer({ sessionManager: manager }, "Commit it", "I want to change something");
			hidden.controller.cancel();
			expect(readOffers()).toEqual(visible);

			const next = await offer({ sessionManager: manager }, "Run the tests");
			next.paint();
			next.controller.cancel();
			expect(readOffers()).toEqual([
				...visible,
				{ ...provenance, turn_id: nextTurnId, text: "Run the tests", accepted: 0 },
			]);
		} finally {
			await manager.close();
		}
	});

	it("links an insertion before the restored prediction paints to the existing offer ID", async () => {
		const manager = SessionManager.create(dirs.cwd);
		manager.appendMessage(createAssistantMessage("The change is ready."));
		const original = await offer({ sessionManager: manager }, "Show the diff");
		original.paint();
		original.controller.cancel();
		const file = manager.getSessionFile()!;
		await manager.close();

		const offers = readOffers();
		expect(offers).toEqual([expect.objectContaining({ text: "Show the diff", accepted: 0 })]);
		const reopened = await SessionManager.open(file);
		try {
			const resumed = harness({ sessionManager: reopened });
			resumed.controller.restore();
			resumed.accept(0);
			expect(resumed.editor.text()).toBe("Show the diff");
			expect(readOffers()).toEqual(offers.map(row => ({ ...row, accepted: 1 })));
			resumed.controller.cancel();
		} finally {
			await reopened.close();
		}
	});

	it("does not save offers or acceptances from in-memory sessions", async () => {
		const prediction = await offer();
		prediction.paint();
		prediction.accept(0);
		prediction.controller.cancel();
		expect(await Bun.file(getHistoryDbPath(dirs.dir)).exists()).toBe(false);
	});
});

describe("ComposerPredictionController resume", () => {
	const ALTERNATIVES = ["run the tests", "show the diff"];

	function journal(
		manager: SessionManager,
		reply: string | undefined,
		stopReason: "stop" | "error" = "stop",
		parentId = manager.getLeafId(),
	): void {
		manager.appendModelUsage(
			{
				purpose: "composer-prediction",
				api: MODEL.api,
				provider: MODEL.provider,
				model: MODEL.id,
				usage: createAssistantMessage("").usage,
				stopReason,
				completion: reply === undefined ? undefined : { reply },
			},
			{ sessionId: manager.getSessionId(), parentId },
		);
	}

	function savedPrediction(reply = "run the tests\nshow the diff"): SessionManager {
		const manager = SessionManager.inMemory();
		manager.appendMessage(createAssistantMessage("The change is ready."));
		journal(manager, reply);
		return manager;
	}

	it("restores the offered reply from the reopened file, without a request or a write", async () => {
		using dir = TempDir.createSync("pi-prediction-resume-");
		const manager = SessionManager.create(dir.path(), dir.path());
		manager.appendMessage(createAssistantMessage("The change is ready."));
		const original = harness({ alternatives: true, sessionManager: manager });
		original.controller.request();
		await original.reply(0, "run the tests\nshow the diff");
		original.controller.cancel();
		const file = manager.getSessionFile()!;
		await manager.close();

		const reopened = await SessionManager.open(file);
		try {
			const before = await Bun.file(file).text();
			const resumed = harness({ alternatives: true, sessionManager: reopened });
			resumed.controller.restore();
			expect(resumed.controller.choices).toEqual(ALTERNATIVES);
			expect(resumed.turns).toEqual([]);
			expect(await Bun.file(file).text()).toBe(before);
		} finally {
			await reopened.close();
		}
	});

	it("journals whether a reply was offered, with the offered text when the final message lacks it", async () => {
		const manager = savedPrediction();
		const original = harness({ sessionManager: manager });
		original.controller.request();
		const offered = original.turns[0]!;
		const empty = createAssistantMessage("");
		offered.options.onUsage?.(empty);
		offered.resolve({ replyText: "run the tests", assistantMessage: empty, messages: [empty] });
		await offered.promise;
		original.controller.request();
		const cancelled = original.turns[1]!;
		const late = createAssistantMessage("cancelled prediction");
		cancelled.options.onUsage?.(late);
		original.controller.cancel();
		cancelled.resolve({ replyText: "cancelled prediction", assistantMessage: late, messages: [late] });
		await cancelled.promise;
		expect(
			original
				.usageEntries()
				.slice(-2)
				.map(entry => entry.completion),
		).toEqual([
			{ reply: "run the tests", offered: true },
			// The second request carried the prediction still standing: the one part of its prompt that varies.
			{ prompt: "run the tests", reply: "cancelled prediction", offered: false },
		]);
		// The newest record was never offered, so a resume revives nothing.
		const resumed = harness({ sessionManager: manager });
		resumed.controller.restore();
		expect(resumed.controller.choices).toBeUndefined();
	});

	it("keeps a restored prediction past rows that do not change the turn, and hides it off its branch", () => {
		const manager = savedPrediction();
		const predictionLeaf = manager.getLeafId()!;
		const answer = manager.getBranch().find(entry => entry.type === "message")!;
		manager.appendCustomEntry("session_exit", { reason: "SIGHUP" });
		manager.appendMessage({ role: "custom", customType: "advisor", content: "note", display: true, timestamp: 2 });
		manager.appendCustomMessageEntry("plugin-stats", "row", true, undefined, undefined, undefined, true);
		manager.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "eval runtime: no kernel retained", false);
		const resumed = harness({ alternatives: true, sessionManager: manager });
		resumed.controller.restore();
		expect(resumed.controller.choices).toEqual(ALTERNATIVES);
		manager.branch(answer.id);
		manager.appendCustomEntry("sibling", {});
		expect(resumed.controller.choices).toBeUndefined();
		manager.branch(predictionLeaf);
		expect(resumed.controller.choices).toEqual(ALTERNATIVES);
	});

	it.each([
		["a missing completion", (m: SessionManager) => journal(m, undefined)],
		["a declined prediction", (m: SessionManager) => journal(m, "NO_PREDICTION")],
		["a failed request", (m: SessionManager) => journal(m, "retry this", "error")],
		["an ambiguous multiline reply without alternatives", () => {}],
		[
			"a late reply journaled off the branch",
			(m: SessionManager) => {
				const answer = m.getBranch().find(entry => entry.type === "message")!;
				m.appendMessage(userMessage("Something else", 2));
				journal(m, "stale sibling prediction", "stop", answer.id);
			},
		],
		["a context row", (m: SessionManager) => m.appendCustomMessageEntry("plugin", "context", false)],
		["a compaction", (m: SessionManager) => m.appendCompaction("summary", undefined, m.getBranch()[0]!.id, 100)],
		["a branch summary", (m: SessionManager) => m.branchWithSummary(m.getLeafId(), "new context")],
		["a clear", (m: SessionManager) => m.appendResetBoundary()],
	] as const)("revives nothing after %s", (_, advance) => {
		const manager = savedPrediction();
		advance(manager);
		const resumed = harness({ sessionManager: manager });
		resumed.controller.restore();
		expect(resumed.controller.choices).toBeUndefined();
		expect(resumed.turns).toEqual([]);
	});

	it.each([{ enabled: false }, { focusedAgentId: "worker" }, { streaming: true }, { draft: "my own unsent text" }])(
		"leaves the composer alone on resume with %j",
		options => {
			const resumed = harness({ ...options, alternatives: true, sessionManager: savedPrediction() });
			resumed.controller.restore();
			expect(resumed.controller.choices).toBeUndefined();
			expect(resumed.editor.text()).toBe(options.draft ?? "");
		},
	);
});

describe("ComposerPredictionController metrics", () => {
	/** A test-local meter provider, so this suite never touches the global one. */
	function sink() {
		const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
		const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 3_600_000 });
		const meterProvider = new MeterProvider({ readers: [reader] });
		const points = async <T>(name: string): Promise<DataPoint<T>[]> => {
			await reader.forceFlush();
			const metric = exporter
				.getMetrics()
				.at(-1)
				?.scopeMetrics.flatMap(scope => scope.metrics)
				.find(metric => metric.descriptor.name === name);
			return (metric?.dataPoints ?? []) as DataPoint<T>[];
		};
		return {
			meterProvider,
			/** `{attribute value: count}` for one counter, keyed by `attribute`. */
			async counts(name: string, attribute: string): Promise<Record<string, number>> {
				const data = await points<number>(name);
				return Object.fromEntries(data.map(point => [String(point.attributes[attribute]), point.value]));
			},
			/** Each counter series as its attributes plus its value. */
			async series(name: string): Promise<Array<Record<string, unknown>>> {
				const data = await points<number>(name);
				return data.map(point => ({ ...point.attributes, value: point.value }));
			},
			/** Each histogram series as its attributes plus how many values it recorded. */
			async histogram(name: string): Promise<Array<Record<string, unknown>>> {
				const data = await points<Histogram>(name);
				return data.map(point => ({ ...point.attributes, count: point.value.count }));
			},
			shutdown: () => meterProvider.shutdown(),
		};
	}

	it("counts each request by how it settled and times it, by serving model", async () => {
		const metrics = sink();
		const { meterProvider } = metrics;

		await offer({ meterProvider });

		// What the composer can display is not the request's outcome: a diverging draft still gets the offer.
		await offer({ meterProvider }, "now run the tests", "deploy");

		await offer({ meterProvider }, "NO_PREDICTION");

		const stale = harness({ meterProvider });
		stale.controller.request();
		stale.advance("something else");
		await stale.reply(0, "too late");

		const superseded = harness({ meterProvider });
		superseded.controller.request();
		superseded.controller.request();
		await superseded.fail(0, new DOMException("aborted", "AbortError"));

		const timedOut = harness({ deadlineMs: 5, meterProvider });
		timedOut.controller.request();
		const signal = timedOut.turns[0]!.options.signal!;
		const { promise: deadline, resolve: reachDeadline } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => reachDeadline(), { once: true });
		await deadline;
		await timedOut.fail(0, signal.reason);

		const failed = harness({ meterProvider });
		failed.controller.request();
		await failed.fail(0, new Error("overloaded"));

		expect(await metrics.counts("omp.composer.prediction.requests", "omp.composer.prediction.outcome")).toEqual({
			offered: 2,
			skipped: 1,
			stale: 1,
			cancelled: 1,
			timeout: 1,
			error: 1,
		});
		const model = "anthropic/claude-sonnet-4-5";
		expect(await metrics.histogram("omp.composer.prediction.duration")).toEqual(
			expect.arrayContaining([
				{
					"omp.composer.prediction.outcome": "offered",
					"omp.composer.prediction.model": model,
					"omp.composer.prediction.choices": 1,
					count: 2,
				},
				{ "omp.composer.prediction.outcome": "timeout", "omp.composer.prediction.model": model, count: 1 },
			]),
		);
		// Nothing was painted, so nothing was shown.
		expect(await metrics.counts("omp.composer.prediction.shown", "omp.composer.prediction.model")).toEqual({});
		await metrics.shutdown();
	});

	it("counts a prediction as shown on its first painted frame only", async () => {
		const metrics = sink();
		const { meterProvider } = metrics;

		const painted = await offer({ meterProvider });
		painted.paint();
		painted.paint();

		// A frame painted after the conversation moved on shows nothing current.
		const stale = await offer({ meterProvider });
		stale.advance("something else");
		stale.paint();

		expect(await metrics.counts("omp.composer.prediction.shown", "omp.composer.prediction.model")).toEqual({
			"anthropic/claude-sonnet-4-5": 1,
		});
		await metrics.shutdown();
	});

	it("counts a held prediction once when the next reply repeats it, and again when the reply changes it", async () => {
		const metrics = sink();
		const { meterProvider } = metrics;
		const shown = () => metrics.counts("omp.composer.prediction.shown", "omp.composer.prediction.model");
		const resolved = () => metrics.counts("omp.composer.prediction.resolved", "omp.composer.prediction.result");

		const held = await offer({ alternatives: true, meterProvider }, "now run the tests\nopen a PR");
		held.paint();
		held.messages.push(jobResult(2), createAssistantMessage("The tests passed."));
		held.controller.request();
		const repaints = held.renders();
		await held.reply(1, "now run the tests\nopen a PR");
		held.paint();

		// The same lines stay on screen: nothing repaints, nothing was ignored, nothing is shown a second time.
		expect(held.controller.choices).toEqual(["now run the tests", "open a PR"]);
		expect(held.renders()).toBe(repaints);
		expect(await shown()).toEqual({ "anthropic/claude-sonnet-4-5": 1 });
		expect(await resolved()).toEqual({});

		held.messages.push(jobResult(3), createAssistantMessage("The build finished."));
		held.controller.request();
		await held.reply(2, "open a PR\nship it");
		held.paint();

		expect(held.controller.choices).toEqual(["open a PR", "ship it"]);
		expect(await shown()).toEqual({ "anthropic/claude-sonnet-4-5": 2 });
		expect(await resolved()).toEqual({ ignored: 1 });
		await metrics.shutdown();
	});

	it("resolves each shown prediction once, accepted or ignored", async () => {
		const metrics = sink();
		const { meterProvider } = metrics;

		const tab = await offer({ meterProvider });
		tab.paint();
		tab.accept(0);
		expect(tab.editor.text()).toBe("now run the tests");
		// The submitted message ends the turn; the next request retires the accepted prediction.
		tab.advance("now run the tests");
		tab.controller.request();

		const ignored = await offer({ meterProvider });
		ignored.paint();
		ignored.advance("something else");
		ignored.controller.request();

		// Offered behind a diverging draft: never on screen, so neither accepted nor ignored.
		const neverShown = await offer({ meterProvider }, "now run the tests", "deploy");
		neverShown.controller.cancel();

		// Inserted before any frame painted it: outside the shown population, so not accepted either.
		const unseen = await offer({ meterProvider });
		unseen.accept(0);
		expect(unseen.editor.text()).toBe("now run the tests");
		// The draft is the whole prediction now: no ghost to paint.
		unseen.controller.cancel();

		// Hidden at first, painted once the user clears the draft.
		const shownLater = await offer({ meterProvider }, "now run the tests", "deploy");
		shownLater.type("");
		shownLater.paint();
		shownLater.controller.cancel();

		const outdated = await offer({ meterProvider });
		outdated.paint();
		outdated.advance("something else");
		// No longer offered, so there is nothing to accept.
		outdated.controller.accepted(0);
		outdated.controller.cancel();

		const model = "anthropic/claude-sonnet-4-5";
		// Every shown prediction resolves exactly once.
		expect(await metrics.counts("omp.composer.prediction.shown", "omp.composer.prediction.model")).toEqual({
			[model]: 4,
		});
		expect(await metrics.counts("omp.composer.prediction.resolved", "omp.composer.prediction.result")).toEqual({
			accepted: 1,
			ignored: 3,
		});
		expect(await metrics.histogram("omp.composer.prediction.accept.delay")).toEqual([
			{ "omp.composer.prediction.model": model, "omp.composer.prediction.choices": 1, count: 1 },
		]);
		await metrics.shutdown();
	});

	it("resolves an accepted prediction with the rank of the alternative the user kept", async () => {
		const metrics = sink();
		const { meterProvider } = metrics;

		const swapped = await offer({ alternatives: true, meterProvider }, "run the tests\nship it\nshow the diff");
		swapped.paint();
		swapped.accept(1);
		expect(swapped.editor.text()).toBe("ship it");
		swapped.advance("ship it");
		swapped.controller.request();

		// The ghost follows the first alternative the draft is a prefix of.
		const typed = await offer({ alternatives: true, meterProvider }, "run the tests\nship it");
		typed.type("sh");
		typed.paint();
		typed.accept(1);
		expect(typed.editor.text()).toBe("ship it");
		typed.controller.cancel();

		const ignored = await offer(
			{ alternatives: true, meterProvider },
			"run the tests\nship it\nshow the diff\nrevert it",
		);
		ignored.paint();
		ignored.controller.cancel();

		expect(await metrics.counts("omp.composer.prediction.shown", "omp.composer.prediction.choices")).toEqual({
			"2": 1,
			"3": 1,
			"4": 1,
		});
		const model = "anthropic/claude-sonnet-4-5";
		const resolved = await metrics.series("omp.composer.prediction.resolved");
		expect(resolved).toHaveLength(3);
		expect(resolved).toEqual(
			expect.arrayContaining([
				{
					"omp.composer.prediction.result": "accepted",
					"omp.composer.prediction.model": model,
					"omp.composer.prediction.choices": 3,
					"omp.composer.prediction.rank": 1,
					value: 1,
				},
				{
					"omp.composer.prediction.result": "accepted",
					"omp.composer.prediction.model": model,
					"omp.composer.prediction.choices": 2,
					"omp.composer.prediction.rank": 1,
					value: 1,
				},
				{
					"omp.composer.prediction.result": "ignored",
					"omp.composer.prediction.model": model,
					"omp.composer.prediction.choices": 4,
					value: 1,
				},
			]),
		);
		await metrics.shutdown();
	});
});
