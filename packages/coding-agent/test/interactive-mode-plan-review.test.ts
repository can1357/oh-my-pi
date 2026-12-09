import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, AgentBusyError, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { MAX_REPLICATED_PAYLOAD_BYTES } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	Extension,
	ExtensionContext,
	ExtensionEvent,
	PlanReviewRequestedEvent,
	PlanReviewResolvedEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { HookSelectorSlider } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/hook-selector";
import type { PlanReviewAnnotationState } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/plan-review-overlay";
import { planSaveFileName } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-autosave";
import * as planFiles from "@oh-my-pi/pi-coding-agent/plan-mode/plan-files";
import { cfgPlanAutosave, cfgPlanAutosaveDir } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { formatNumber, TempDir } from "@oh-my-pi/pi-utils";
import { PlanReviewModel } from "../src/ui/overlays/panels/plan-review-model";
import { initTheme } from "../src/ui/theme/service";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { createModeTerminal, type ModeTerminal, pressKey, renderRows } from "./helpers/mode-terminal";
import { joinWelcomed, runDeferred, startHost } from "./helpers/tcodingagen21";

const PLAN = "local://PLAN.md";
const SONNET = "anthropic/claude-sonnet-4-5";
const OPUS = "anthropic/claude-opus-4-5";
const SONNET_ID = "claude-sonnet-4-5";
const OPUS_ID = "claude-opus-4-5";
const FAILED_FINALIZE = "Failed to finalize approved plan";

/** `#approvePlan` alone passes `{ synthetic: true }`, so that flag identifies the plan-approved dispatch. */
const isPlanApprovedCall = (args: unknown[]): boolean =>
	typeof args[0] === "string" && (args[1] as { synthetic?: boolean } | undefined)?.synthetic === true;

function assistantWithUsage(overrides: Partial<AssistantMessage> = {}, input = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

const compactNumber = (value: number): string => formatNumber(value).toLowerCase();

const annotation = (title: string, context: string, note: string): PlanReviewAnnotationState => ({
	annotations: [{ section: { index: 0, title }, target: { kind: "line", row: 2, context }, note }],
});

async function withEnv(vars: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
	const previous: Record<string, string | undefined> = {};
	for (const key in vars) previous[key] = Bun.env[key];
	const apply = (values: Record<string, string | undefined>) => {
		for (const key in values) {
			const value = values[key];
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	};
	apply(vars);
	try {
		await run();
	} finally {
		apply(previous);
	}
}

function observeExtensionEvents(session: AgentSession, onEvent?: (event: ExtensionEvent) => void): ExtensionEvent[] {
	const events: ExtensionEvent[] = [];
	const emit = (event: ExtensionEvent): Promise<void> => {
		events.push(event);
		onEvent?.(event);
		return Promise.resolve();
	};
	Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => ({ emit }) });
	return events;
}

function planReviewExtension(
	name: string,
	onEvent: (event: ExtensionEvent, ctx: ExtensionContext) => void | Promise<void>,
): Extension {
	const handle = async (...args: unknown[]): Promise<void> => {
		await onEvent(args[0] as ExtensionEvent, args[1] as ExtensionContext);
	};
	const extensionPath = `/test/${name}.ts`;
	return {
		path: extensionPath,
		resolvedPath: extensionPath,
		handlers: new Map([
			["plan_review_requested", [handle]],
			["plan_review_resolved", [handle]],
		]),
		tools: new Map(),
		assistantThinkingRenderers: [],
		assistantTextRenderers: [],
		transcriptPresenters: [],
		linkSchemes: [],
		fileWriteFallbackHandlers: [],
		fileDeleteFallbackHandlers: [],
		messageRenderers: new Map(),
		composerShapes: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

/** An extension recording plan-review events that may answer each request through its handler `ctx`. */
function planReviewRecorder(
	name: string,
	answer?: (event: PlanReviewRequestedEvent, ctx: ExtensionContext) => void,
): {
	extension: Extension;
	events: Array<PlanReviewRequestedEvent | PlanReviewResolvedEvent>;
	requested: PlanReviewRequestedEvent[];
	resolved: Promise<PlanReviewResolvedEvent>;
} {
	const events: Array<PlanReviewRequestedEvent | PlanReviewResolvedEvent> = [];
	const requested: PlanReviewRequestedEvent[] = [];
	const resolved = Promise.withResolvers<PlanReviewResolvedEvent>();
	const extension = planReviewExtension(name, (event, ctx) => {
		if (event.type === "plan_review_requested") {
			events.push(event);
			requested.push(event);
			answer?.(event, ctx);
		} else if (event.type === "plan_review_resolved") {
			events.push(event);
			resolved.resolve(event);
		}
	});
	return { extension, events, requested, resolved: resolved.promise };
}

/** The part of `showPlanReview`'s dialog options a scripted review drives. */
interface ReviewDialog {
	annotationState?: PlanReviewAnnotationState;
	onAnnotationStateChange?: (state: PlanReviewAnnotationState) => void;
	onFeedbackChange?: (feedback: string) => void;
	onPlanEdited?: (content: string) => void;
	onSave?: (content: string) => void;
}
type ReviewRound = (
	dialog: ReviewDialog,
	options: readonly { id: string }[],
) => string | undefined | Promise<string | undefined>;

describe("InteractiveMode plan review rendering", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	// Process-global inputs shared by the describe; tests mutate only per-session Settings.isolated().
	let sharedTempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		sharedTempDir = TempDir.createSync("pi-plan-review-shared-");
		await Settings.init({ inMemory: true, cwd: sharedTempDir.path() });
		authStorage = await AuthStorage.create(path.join(sharedTempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage?.close();
		sharedTempDir?.removeSync();
	});

	/** A fresh interactive mode on a started in-memory terminal: overlays take keys through it. */
	async function createMode(): Promise<void> {
		term = createModeTerminal({ columns: 100, rows: 40 });
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-plan-review-");
		const model = modelRegistry.find("anthropic", SONNET_ID);
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		await createMode();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		tempDir?.removeSync();
		setKeybindings(KeybindingsManager.inMemory());
	});

	/** Run `act` the moment the next overlay mounts, as the user would: the review takes the keys it presses. */
	function onOverlayShown(act: () => void): void {
		const overlays = mode.shell.overlays;
		const show = overlays.show.bind(overlays);
		vi.spyOn(overlays, "show").mockImplementation((factory, options) => {
			const handle = show(factory, options);
			act();
			return handle;
		});
	}

	/** The open review's model, caught on the next key it takes. */
	function catchReview(): { readonly current: PlanReviewModel | undefined } {
		const caught: { current: PlanReviewModel | undefined } = { current: undefined };
		const key = PlanReviewModel.prototype.key;
		vi.spyOn(PlanReviewModel.prototype, "key").mockImplementation(function (this: PlanReviewModel, ...args) {
			caught.current = this;
			return key.apply(this, args);
		});
		return caught;
	}

	/** Installs a real extension runner, initialized through the interactive mode's own context actions. */
	async function loadExtensions(...extensions: Extension[]): Promise<ExtensionRunner> {
		const runner = new ExtensionRunner(
			extensions,
			new ExtensionRuntime(),
			tempDir.path(),
			session.sessionManager,
			modelRegistry,
		);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
		await mode.initHooksAndCustomTools();
		return runner;
	}

	const localPath = (url: string): string =>
		resolveLocalUrlToPath(url, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});

	async function writePlan(content = "# Plan\n\nDo the thing.", url = PLAN): Promise<void> {
		await Bun.write(localPath(url), content);
	}

	/** Writes the plan and points an enabled plan mode at it, without entering plan mode through /plan. */
	async function planReady(content?: string, url = PLAN): Promise<void> {
		await writePlan(content, url);
		mode.planModeEnabled = true;
		mode.planModePlanFilePath = url;
	}

	/** Configures model roles, writes the plan, then enters plan mode through /plan. */
	async function enterPlanMode(roles: Record<string, string> = {}, content?: string): Promise<void> {
		for (const role in roles) session.settings.setModelRole(role, roles[role]);
		await writePlan(content);
		await mode.handlePlanModeCommand();
	}

	const approve = (title = "PLAN", planFilePath = PLAN) =>
		mode.handlePlanApproval({ planFilePath, planExists: true, title });
	const stubPrompt = () => vi.spyOn(session, "prompt").mockResolvedValue(undefined as never);
	const stubClear = () => vi.spyOn(mode, "handleClearCommand").mockResolvedValue();
	const pick = (choice: string | undefined) => vi.spyOn(mode, "showPlanReview").mockResolvedValue(choice);

	/** Context usage of `tokens` against `fixedWindow`, or against whatever window the caller measures. */
	function contextUsage(tokens: number | undefined, fixedWindow?: number) {
		return vi.spyOn(session, "getContextUsage").mockImplementation(options => {
			if (tokens === undefined) return undefined;
			const contextWindow = fixedWindow ?? options?.contextWindow ?? 0;
			return { tokens, contextWindow, percent: (tokens * 100) / contextWindow };
		});
	}

	/** Scripts successive reviews (the last round repeats); returns the annotation state each review restored. */
	function scriptReviews(...rounds: ReviewRound[]): Array<PlanReviewAnnotationState | undefined> {
		const restored: Array<PlanReviewAnnotationState | undefined> = [];
		vi.spyOn(mode, "showPlanReview").mockImplementation(async (_plan, _title, options, dialog = {}) => {
			restored.push(dialog.annotationState);
			return rounds[Math.min(restored.length, rounds.length) - 1]!(dialog, options);
		});
		return restored;
	}

	/** Opens the review on the current plan-mode file without aborting the turn; resolves once it shows. */
	async function openReview(): Promise<{ settled: Promise<void> }> {
		const opened = Promise.withResolvers<void>();
		const settled = mode.handlePlanApproval(
			{ planFilePath: mode.planModePlanFilePath!, planExists: true, title: "Plan" },
			{ abortTurn: false, onOpened: () => opened.resolve() },
		);
		await opened.promise;
		expect(mode.shell.overlays.open()).toBe(true);
		return { settled };
	}

	/** Mocks the review to slide its tier slider to `tier` (when given) before picking `choice`. */
	function pickOnTier(choice: string, tier?: string): { slider?: HookSelectorSlider } {
		const seen: { slider?: HookSelectorSlider } = {};
		vi.spyOn(mode, "showPlanReview").mockImplementation(
			async (_plan, _title, _options, _dialog, extra?: { slider?: HookSelectorSlider }) => {
				seen.slider = extra?.slider;
				if (tier) {
					const index = seen.slider!.segments.findIndex(segment => segment.label === tier);
					expect(index).toBeGreaterThanOrEqual(0);
					seen.slider!.onChange?.(index);
				}
				return choice;
			},
		);
		return seen;
	}

	it.each([
		{ name: "exits a blank plan without confirmation", files: { [PLAN]: "\n\t\n" }, confirms: false },
		{ name: "confirms before exiting a non-empty plan", files: { [PLAN]: "# Plan\n\nDo it.\n" }, confirms: true },
		{
			name: "confirms when a slug plan file exists",
			files: { [PLAN]: "\n", "local://auth-token-refresh-plan.md": "# Auth token refresh plan\n\nDo it.\n" },
			confirms: true,
		},
	])("$name", async ({ files, confirms }) => {
		for (const url in files) await writePlan(files[url as keyof typeof files], url);
		mode.planModeEnabled = true;
		mode.planModePlanFilePath = PLAN;
		const confirm = vi.spyOn(mode, "showHookConfirm").mockResolvedValue(false);

		await mode.handlePlanModeCommand();

		expect(confirm.mock.calls).toEqual(
			confirms ? [["Exit plan mode?", "This exits plan mode without approving a plan."]] : [],
		);
		expect(mode.planModeEnabled).toBe(confirms);
	});

	it("forwards each submitted plan to the review overlay", async () => {
		await planReady("# First plan\n\nalpha");
		const review = pick("refine");
		await approve();
		await writePlan("# Second plan\n\nbeta");
		await approve();

		expect(review.mock.calls[0]?.[0]).toContain("First plan");
		expect(review.mock.calls[1]?.[0]).toContain("Second plan");
		expect(review.mock.calls[1]?.[0]).not.toContain("First plan");
	});

	describe("collab plan review", () => {
		beforeEach(() => {
			installInMemoryRelay();
			const publish = registry.publishCollabHost;
			vi.spyOn(registry, "publishCollabHost").mockImplementation((source, options) =>
				publish(source, { ...options, dir: tempDir.path() }),
			);
		});

		afterEach(async () => {
			await runDeferred();
			uninstallInMemoryRelay();
		});

		it("offers the plan only to writers and executes their enabled pick once", async () => {
			const plan = "# Retire a worker\n\nDrain it before shutdown.";
			await planReady(plan);
			contextUsage(9600, 10_000);
			const clear = stubClear();
			const prompt = stubPrompt();
			const host = await startHost(mode);
			const { settled } = await openReview();
			expect(host.inputRequired).toBe(true);
			const reader = await joinWelcomed(host.viewLink);
			reader.barrier();
			await reader.expect("error"); // No pending review in the reader's welcome.
			const writer = await joinWelcomed(host.link);
			const { request } = await writer.expect("ui-request");
			if (request.kind !== "select") throw new Error("expected plan choices");
			expect(request.approval).toBe(true);
			expect(request.title).toContain("Drain it before shutdown.");
			const labels = request.options.map(option => (typeof option === "string" ? option : option.label));
			expect(labels).toContain("Approve and execute");
			expect(labels).not.toContain("Approve and keep context");
			writer.send({ t: "ui-response", reqId: request.reqId, value: "Approve and execute" });
			await settled;
			pressKey(mode.shell, "enter");
			expect(clear).toHaveBeenCalledTimes(1);
			expect(prompt.mock.calls.filter(isPlanApprovedCall)).toHaveLength(1);
			expect(mode.shell.overlays.open()).toBe(false);
			expect(host.inputRequired).toBe(false);
		});

		it("withdraws a locally dismissed review and ignores its late guest approval", async () => {
			await planReady();
			const prompt = stubPrompt();
			const host = await startHost(mode);
			const writer = await joinWelcomed(host.link);
			const { settled } = await openReview();
			expect(host.inputRequired).toBe(true);
			const { request } = await writer.expect("ui-request");
			pressKey(mode.shell, "escape");
			await settled;
			expect((await writer.expect("ui-request-end")).reqId).toBe(request.reqId);
			writer.send({ t: "ui-response", reqId: request.reqId, value: "Approve and execute" });
			await writer.expect("ui-request-end");
			expect(mode.planModeEnabled).toBe(true);
			expect(prompt).not.toHaveBeenCalled();
			expect(host.inputRequired).toBe(false);
		});

		it("requires a fresh guest approval for the disk revision and execution tier", async () => {
			await openTieredPlanReview();
			const draft = "# Retire the worker\n\nShut it down.";
			const revised = "# Retain the worker\n\nKeep it running.";
			await writePlan(draft);
			const dispatched: Array<{ prompt: string; model?: string }> = [];
			vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
				if (options?.synthetic) dispatched.push({ prompt: text, model: session.model?.id });
				return true;
			});
			stubClear();
			const host = await startHost(mode);
			const writer = await joinWelcomed(host.link);
			const { settled } = await openReview();
			const first = (await writer.expect("ui-request")).request;
			expect(first.title).toContain(draft);
			await writePlan(revised);
			writer.send({ t: "ui-response", reqId: first.reqId, value: "Approve and execute" });
			const fresh = await Promise.race([writer.until("ui-request"), settled.then(() => undefined)]);
			expect(dispatched).toEqual([]);
			if (fresh?.request.kind !== "select") throw new Error("expected a fresh review of the disk revision");
			expect(fresh.request.title).toContain(revised);
			expect(fresh.request.title).toContain("default:");
			const labels = (options: Array<string | { label: string }>) =>
				options.map(option => (typeof option === "string" ? option : option.label));
			expect(labels(fresh.request.options).some(label => label.includes("keep context"))).toBe(false);

			pressKey(mode.shell, "right");
			expect((await writer.expect("ui-request-end")).reqId).toBe(fresh.request.reqId);
			const changed = (await writer.expect("ui-request")).request;
			if (changed.kind !== "select") throw new Error("expected a tier selection");
			expect(changed.title).toContain("slow:");
			const keep = labels(changed.options).find(label => label.includes("keep context"));
			if (!keep) throw new Error("Keep Context missing on the larger tier");
			writer.send({ t: "ui-response", reqId: fresh.request.reqId, value: "Approve and execute" });
			expect((await writer.expect("ui-request-end")).reqId).toBe(fresh.request.reqId);
			expect(dispatched).toEqual([]);
			writer.send({ t: "ui-response", reqId: changed.reqId, value: keep });
			await settled;
			expect(dispatched).toEqual([{ prompt: expect.stringContaining(revised), model: "claude-opus-4-6" }]);
			expect(dispatched[0]?.prompt).not.toContain(draft);
		});

		it.each(["guest", "extension"] as const)("keeps the %s approval when both surfaces answer", async winner => {
			const guestPlan = "# Guest revision\n\nKeep the service running.\n\n";
			const extensionPlan = "# Extension revision\n\nRetire the service.\n\n";
			await planReady(guestPlan);
			contextUsage(undefined);
			const recorder = planReviewRecorder("external");
			await loadExtensions(recorder.extension);
			const prompt = stubPrompt();
			const host = await startHost(mode);
			const writer = await joinWelcomed(host.link);
			const { settled } = await openReview();
			const { request } = await writer.expect("ui-request");
			if (request.kind !== "select") throw new Error("expected plan choices");
			const reviewId = mode.getPendingPlanReview()!.reviewId;
			const keep = request.options
				.map(option => (typeof option === "string" ? option : option.label))
				.find(label => label.includes("keep context"));
			if (!keep) throw new Error("Keep Context missing");
			const answerExtension = () => mode.resolvePlanReview(reviewId, "keep", { planContent: extensionPlan });
			if (winner === "extension") expect(answerExtension()).toBe(true);
			writer.send({ t: "ui-response", reqId: request.reqId, value: keep });
			await settled;
			expect(answerExtension()).toBe(false);
			expect(await recorder.resolved).toMatchObject({
				reviewId,
				choice: "keep",
				by: winner === "guest" ? "local" : "extension",
			});
			const approved = winner === "guest" ? guestPlan : extensionPlan;
			expect(prompt.mock.calls.filter(isPlanApprovedCall).map(([text]) => text)).toEqual([
				expect.stringContaining(`<plan path="${PLAN}">\n${approved}\n</plan>`),
			]);
			expect(await Bun.file(localPath(PLAN)).text()).toBe(approved);
		});

		it("keeps an oversized review local for both connected and joining writers", async () => {
			// Fits in UTF-16 code units but not the relay's UTF-8 byte budget.
			const plan = `# Rollout\n\n${"界".repeat(Math.ceil(MAX_REPLICATED_PAYLOAD_BYTES / 3))}\nFinal step.`;
			await planReady(plan);
			stubClear();
			const prompt = stubPrompt();
			const host = await startHost(mode);
			const warnings: string[] = [];
			const writer = await joinWelcomed(host.link, {
				onFrame: frame => {
					if (frame.t === "event" && frame.event.type === "notice" && frame.event.level === "warning")
						warnings.push(frame.event.message);
				},
			});
			const { settled } = await openReview();
			expect(host.inputRequired).toBe(false);
			const lateWriter = await joinWelcomed(host.link);
			for (const peer of [writer, lateWriter]) {
				peer.barrier();
				await peer.expect("error"); // No live or replayed request precedes the barrier.
			}
			expect(warnings.some(message => message.includes("host terminal"))).toBe(true);
			pressKey(mode.shell, "enter");
			await settled;
			expect(prompt).toHaveBeenCalledWith(expect.stringContaining(plan), { synthetic: true });
		});

		it("replaces a review after an edit and rejects approvals of the earlier text", async () => {
			await planReady("# First revision\n\nDo the thing.");
			const prompt = stubPrompt();
			const host = await startHost(mode);
			const writer = await joinWelcomed(host.link);
			const review = catchReview();
			const { settled } = await openReview();
			const first = (await writer.expect("ui-request")).request;
			pressKey(mode.shell, "down");
			review.current!.setPlanContent("# Second revision\n\nDo not do the thing.");
			expect((await writer.expect("ui-request-end")).reqId).toBe(first.reqId);
			const second = (await writer.expect("ui-request")).request;
			expect(second.title).toContain("Second revision");
			expect(second.reqId).not.toBe(first.reqId);
			writer.send({ t: "ui-response", reqId: first.reqId, value: "Approve and execute" });
			expect((await writer.expect("ui-request-end")).reqId).toBe(first.reqId);
			expect(host.inputRequired).toBe(true);
			writer.send({ t: "ui-response", reqId: second.reqId });
			await settled;
			expect(mode.planModeEnabled).toBe(true);
			expect(prompt).not.toHaveBeenCalled();
			expect(mode.shell.overlays.open()).toBe(false);
		});

		it("saves from a writer without resolving the plan or opening a local path picker", async () => {
			const plan = "# Rollout\n\nUse two stages.";
			await planReady(plan);
			const saved = Promise.withResolvers<void>();
			vi.spyOn(mode, "showStatus").mockImplementation(message => {
				if (message.startsWith("Saved plan to")) saved.resolve();
			});
			const host = await startHost(mode);
			const writer = await joinWelcomed(host.link);
			const { settled } = await openReview();
			const { request } = await writer.expect("ui-request");
			writer.send({ t: "ui-response", reqId: request.reqId, value: "Save" });
			const next = (await writer.until("ui-request")).request;
			const file = Bun.file(path.join(tempDir.path(), planSaveFileName("Plan")));
			await saved.promise;
			expect(await file.text()).toBe(plan);
			expect(host.inputRequired).toBe(true);
			writer.send({ t: "ui-response", reqId: next.reqId });
			await settled;
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.planModeEnabled).toBe(true);
		});
	});

	it("keeps the review open when a remote answer is stale, disabled, incomplete, or names no selectable tier", async () => {
		session.settings.setModelRole("default", SONNET);
		session.settings.setModelRole("slow", OPUS);
		await planReady();
		contextUsage(9600, 10_000);
		stubClear();
		stubPrompt();
		const refused: boolean[] = [];
		let stayedOpen = false;
		let accepted: boolean | undefined;
		const recorder = planReviewRecorder("remote", (event, ctx) => {
			refused.push(
				ctx.resolvePlanReview("wrong-review", "execute"),
				ctx.resolvePlanReview(event.reviewId, "keep"),
				ctx.resolvePlanReview(event.reviewId, "refine"),
				ctx.resolvePlanReview(event.reviewId, "refine", { feedback: "   " }),
				ctx.resolvePlanReview(event.reviewId, "execute", { role: "ultra" }),
				// A tier only means something for an approval; refine must not silently drop it.
				ctx.resolvePlanReview(event.reviewId, "refine", { feedback: "tighten it", role: "slow" }),
			);
			stayedOpen = mode.shell.overlays.open();
			accepted = ctx.resolvePlanReview(event.reviewId, "execute");
		});
		await loadExtensions(recorder.extension);

		await approve();
		await recorder.resolved;

		expect(refused).toEqual([false, false, false, false, false, false]);
		expect(stayedOpen).toBe(true);
		expect(accepted).toBe(true);
		expect(recorder.requested[0]?.options.find(option => option.id === "keep")?.disabled).toBe(true);
	});

	it("lets a late extension find and execute the open review, ignoring mutated event copies", async () => {
		const planContent = "# Plan\n\nDo the thing.";
		await planReady(planContent);
		contextUsage(9600, 10_000);
		const clear = stubClear();
		const prompt = stubPrompt();
		const opened = Promise.withResolvers<PlanReviewRequestedEvent>();
		let keepAfterMutation: boolean | undefined;
		const recorder = planReviewRecorder("observer", (event, ctx) => {
			const keep = event.options.find(option => option.id === "keep");
			if (keep) keep.disabled = false;
			keepAfterMutation = ctx.resolvePlanReview(event.reviewId, "keep");
			opened.resolve(event);
		});
		const runner = await loadExtensions(recorder.extension);

		const approval = approve();
		const requested = await opened.promise;
		// A context created after delivery, as for an extension that loaded or reconnected late.
		const lateCtx = runner.createContext();
		const pending = lateCtx.getPendingPlanReview();
		const accepted = pending ? lateCtx.resolvePlanReview(pending.reviewId, "execute") : false;
		await approval;

		expect(keepAfterMutation).toBe(false);
		expect(requested).toMatchObject({ sessionId: session.sessionManager.getSessionId(), planFilePath: PLAN });
		expect(pending).toMatchObject({
			reviewId: requested.reviewId,
			title: "PLAN",
			planContent,
			options: [
				{ id: "execute", label: "Approve and execute", disabled: false },
				{ id: "compact", label: "Approve and compact context", disabled: false },
				{ id: "keep", label: "Approve and keep context (~9.6k / 10k)", disabled: true },
				{ id: "refine", label: "Refine plan", disabled: false },
				{ id: "save", label: "Save", disabled: false },
			],
		});
		expect(accepted).toBe(true);
		expect(lateCtx.getPendingPlanReview()).toBeUndefined();
		const resolved = await recorder.resolved;
		expect(resolved).toMatchObject({ reviewId: requested.reviewId, choice: "execute", by: "extension" });
		expect(clear).toHaveBeenCalledTimes(1);
		expect(prompt.mock.calls.some(isPlanApprovedCall)).toBe(true);
	});

	it("executes exactly the externally approved text from a hidden review in the new session", async () => {
		await planReady("# Original");
		const originalSessionId = session.sessionManager.getSessionId();
		const prompt = stubPrompt();
		const opened = Promise.withResolvers<string>();
		const runner = await loadExtensions(
			planReviewRecorder("external", event => opened.resolve(event.reviewId)).extension,
		);
		const clear = mode.handleClearCommand.bind(mode);
		vi.spyOn(mode, "handleClearCommand").mockImplementation(async (...args) => {
			await writePlan("# Late disk change during handoff");
			await clear(...args);
		});
		const approval = approve();
		const id = await opened.promise;
		const ctx = runner.createContext();
		expect(ctx.hidePlanReview?.("wrong-id")).toBe(false);
		expect(ctx.hidePlanReview?.(id)).toBe(true);
		expect(mode.shell.overlays.open()).toBe(false);
		expect(mode.getPendingPlanReview()?.reviewId).toBe(id);
		expect(await mode.openPlanReview()).toBe(true);
		expect(mode.shell.overlays.open()).toBe(true);
		expect(mode.getPendingPlanReview()?.reviewId).toBe(id);
		expect(ctx.hidePlanReview?.(id)).toBe(true);
		await writePlan("# Disk changed");
		expect(await ctx.readPlanReviewContent?.(id)).toBe("# Disk changed");
		const planContent = "  # Reviewed elsewhere\n\n  Keep the spacing. $&\n\n\n";
		expect(mode.resolvePlanReview(id, "save", { planContent })).toBe(false);
		expect(mode.resolvePlanReview(id, "execute", { planContent: " " })).toBe(false);
		expect(ctx.resolvePlanReview(id, "execute", { planContent })).toBe(true);
		expect(ctx.resolvePlanReview(id, "execute", { planContent: "# Too late" })).toBe(false);
		await approval;
		expect(session.sessionManager.getSessionId()).not.toBe(originalSessionId);
		expect(await Bun.file(localPath(PLAN)).text()).toBe(planContent);
		const calls = prompt.mock.calls.filter(isPlanApprovedCall);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.[0]).toContain(planContent);
		expect(calls[0]?.[0]).not.toContain("Late disk change");
	});

	it("inlines the same verbatim plan for native and external approval", async () => {
		const planContent = "  # Preserve indentation\r\n\r\n\r\nKeep $& and trailing spaces.  \r\n\r\n";
		await planReady(planContent);
		contextUsage(undefined);
		const prompt = stubPrompt();
		pick("keep");
		await approve();
		const native = prompt.mock.calls.find(isPlanApprovedCall)?.[0];
		vi.restoreAllMocks();
		await planReady(planContent);
		contextUsage(undefined);
		const externalPrompt = stubPrompt();
		await loadExtensions(
			planReviewRecorder("exact", (event, ctx) => {
				expect(ctx.resolvePlanReview(event.reviewId, "keep", { planContent })).toBe(true);
			}).extension,
		);
		await approve();
		expect(native).toContain(`<plan path="${PLAN}">\n${planContent}\n</plan>`);
		expect(externalPrompt.mock.calls.find(isPlanApprovedCall)?.[0]).toBe(native);
	});

	it("cancels a hidden review before Ctrl+Enter dispatches a model prompt", async () => {
		await planReady();
		const prompt = stubPrompt();
		const { settled } = await openReview();
		const reviewId = mode.getPendingPlanReview()!.reviewId;
		expect(mode.hidePlanReview(reviewId)).toBe(true);
		try {
			mode.composer.setText("Continue exploring instead");
			await new InputController(mode).handleFollowUp();
			expect(prompt.mock.calls.map(([text]) => text)).toEqual(["Continue exploring instead"]);
			expect(mode.getPendingPlanReview()).toBeUndefined();
			expect(mode.resolvePlanReview(reviewId, "execute", { planContent: "# Late" })).toBe(false);
		} finally {
			await mode.prepareSessionSwitch();
			await settled;
		}
	});

	it("never remounts or leaves a hidden review pending after an in-place fork", async () => {
		await planReady();
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Fork fixture", timestamp: 1 });
		manager.appendMessage(assistantWithUsage());
		await manager.flush();
		const recorder = planReviewRecorder("external");
		await loadExtensions(recorder.extension);
		const prompt = stubPrompt();
		const { settled } = await openReview();
		const source = mode.getPendingPlanReview()!;
		expect(mode.hidePlanReview(source.reviewId)).toBe(true);
		const fork = manager.fork.bind(manager);
		const replaced = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(manager, "fork").mockImplementationOnce(async (...args) => {
			const result = await fork(...args);
			replaced.resolve();
			await finish.promise;
			return result;
		});
		const forking = session.fork();
		try {
			await replaced.promise;
			expect(manager.getSessionId()).not.toBe(source.sessionId);
			const reopened = await mode.openPlanReview({ fromExtension: true });
			finish.resolve();
			expect(await forking).toBe(true);
			expect(reopened).toBe(false);
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.getPendingPlanReview()).toBeUndefined();
			expect(mode.resolvePlanReview(source.reviewId, "execute", { planContent: "# Late" })).toBe(false);
			await settled;
			expect(recorder.events.filter(event => event.type === "plan_review_resolved")).toEqual([
				expect.objectContaining({ reviewId: source.reviewId, choice: undefined, by: "local" }),
			]);
			expect(prompt.mock.calls.filter(isPlanApprovedCall)).toEqual([]);
		} finally {
			finish.resolve();
			await forking;
			await mode.prepareSessionSwitch();
			await settled;
		}
	});

	it("does not open a source plan after an in-place fork during plan loading", async () => {
		await planReady("# Source plan");
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Fork fixture", timestamp: 1 });
		manager.appendMessage(assistantWithUsage());
		await manager.flush();
		const sourceId = manager.getSessionId();
		const loaded = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const read = planFiles.readPlanFile;
		vi.spyOn(planFiles, "readPlanFile").mockImplementationOnce(async (...args) => {
			const content = await read(...args);
			loaded.resolve();
			await resume.promise;
			return content;
		});
		const opening = mode.openPlanReview({ fromExtension: true });
		try {
			await loaded.promise;
			expect(await session.fork()).toBe(true);
			expect(manager.getSessionId()).not.toBe(sourceId);
			await writePlan("# Destination plan");
			resume.resolve();
			expect(await opening).toBe(false);
			expect(mode.getPendingPlanReview()).toBeUndefined();
			expect(mode.shell.overlays.open()).toBe(false);
		} finally {
			resume.resolve();
			await opening;
			await mode.prepareSessionSwitch();
		}
	});

	it("does not dispatch external approval when a session switch starts before handoff", async () => {
		await planReady();
		const prompt = stubPrompt();
		const opened = Promise.withResolvers<string>();
		await loadExtensions(planReviewRecorder("external", event => opened.resolve(event.reviewId)).extension);
		const approval = approve();
		const id = await opened.promise;
		expect(mode.resolvePlanReview(id, "execute", { planContent: "# External" })).toBe(true);
		await mode.prepareSessionSwitch();
		await approval;
		expect(prompt).not.toHaveBeenCalled();
		expect(await mode.readPlanReviewContent(id)).toBeUndefined();
	});

	it.each(["keep", "compact"] as const)("uses exact external text for %s", async choice => {
		await planReady();
		contextUsage(undefined);
		const prompt = stubPrompt();
		const compact = vi.spyOn(mode, "handleCompactCommand").mockResolvedValue("ok");
		const planContent = "# External\n\n\nExact spacing\n\n";
		await loadExtensions(
			planReviewRecorder("external", (event, ctx) => {
				expect(ctx.resolvePlanReview(event.reviewId, choice, { planContent })).toBe(true);
			}).extension,
		);
		await approve();
		expect(compact).toHaveBeenCalledTimes(choice === "compact" ? 1 : 0);
		expect(prompt.mock.calls.find(isPlanApprovedCall)?.[0]).toContain(planContent);
		expect(await Bun.file(localPath(PLAN)).text()).toBe(planContent);
	});

	it.each(["teardown", "handoff"] as const)("does not dispatch into a session switched during %s", async phase => {
		await enterPlanMode();
		const prompt = stubPrompt();
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const clear = mode.handleClearCommand.bind(mode);
		if (phase === "teardown") {
			const restore = session.restoreNonMCPToolPresentation.bind(session);
			vi.spyOn(session, "restoreNonMCPToolPresentation").mockImplementationOnce(async (...args) => {
				await restore(...args);
				reached.resolve();
				await resume.promise;
			});
		} else {
			vi.spyOn(mode, "handleClearCommand").mockImplementationOnce(async (...args) => {
				await clear(...args);
				reached.resolve();
				await resume.promise;
			});
		}
		await loadExtensions(
			planReviewRecorder("external", (event, ctx) => {
				expect(ctx.resolvePlanReview(event.reviewId, "execute", { planContent: "# External" })).toBe(true);
			}).extension,
		);
		const approval = approve();
		await reached.promise;
		try {
			await clear();
		} finally {
			resume.resolve();
		}
		await approval;
		expect(prompt.mock.calls.filter(isPlanApprovedCall)).toEqual([]);
		expect(await Bun.file(localPath(PLAN)).exists()).toBe(false);
	});

	it("does not dispatch an approved plan into an in-place fork during handoff", async () => {
		await planReady();
		const prompt = stubPrompt();
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		vi.spyOn(mode, "reloadTodos").mockImplementationOnce(async () => {
			reached.resolve();
			await resume.promise;
		});
		await loadExtensions(
			planReviewRecorder("external", (event, ctx) => {
				expect(ctx.resolvePlanReview(event.reviewId, "execute", { planContent: "# External" })).toBe(true);
			}).extension,
		);
		const approval = approve();
		await reached.promise;
		try {
			const destination = session.sessionManager.getSessionId();
			session.sessionManager.appendMessage({ role: "user", content: "Fork fixture", timestamp: Date.now() });
			session.sessionManager.appendMessage(assistantWithUsage());
			await session.sessionManager.flush();
			expect(await session.fork()).toBe(true);
			expect(session.sessionManager.getSessionId()).not.toBe(destination);
		} finally {
			resume.resolve();
		}
		await approval;
		expect(await Bun.file(localPath(PLAN)).exists()).toBe(false);
		expect(prompt.mock.calls.filter(isPlanApprovedCall)).toEqual([]);
	});

	it("does not replace a fork that wins before queued execution creates its session", async () => {
		await planReady();
		const prompt = stubPrompt();
		const forkStarted = Promise.withResolvers<void>();
		const finishFork = Promise.withResolvers<void>();
		const queued = Promise.withResolvers<void>();
		const opened = Promise.withResolvers<string>();
		await loadExtensions(planReviewRecorder("external", event => opened.resolve(event.reviewId)).extension);
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Fork fixture", timestamp: Date.now() });
		manager.appendMessage(assistantWithUsage());
		await manager.flush();
		const fork = manager.fork.bind(manager);
		let forkId: string | undefined;
		vi.spyOn(manager, "fork").mockImplementationOnce(async (...args) => {
			forkStarted.resolve();
			await finishFork.promise;
			const result = await fork(...args);
			forkId = manager.getSessionId();
			return result;
		});
		const create = session.newSession.bind(session);
		vi.spyOn(session, "newSession").mockImplementationOnce((...args) => {
			const transition = create(...args);
			queued.resolve();
			return transition;
		});
		const approval = approve();
		const id = await opened.promise;
		const forking = session.fork();
		await forkStarted.promise;
		try {
			expect(mode.resolvePlanReview(id, "execute", { planContent: "# External" })).toBe(true);
			await queued.promise;
		} finally {
			finishFork.resolve();
		}
		expect(await forking).toBe(true);
		if (forkId === undefined) throw new Error("Expected the in-place fork to acquire a session ID");
		await approval;
		expect(manager.getSessionId()).toBe(forkId);
		expect(await Bun.file(localPath(PLAN)).text()).not.toBe("# External");
		expect(prompt.mock.calls.filter(isPlanApprovedCall)).toEqual([]);
	});

	it("executes a remote approval on the extension's selected tier and reports the tiers", async () => {
		await enterPlanMode({ default: SONNET, slow: OPUS, plan: SONNET });
		contextUsage(undefined);
		stubPrompt();
		let answered: boolean | undefined;
		const recorder = planReviewRecorder("remote", (event, ctx) => {
			answered = ctx.resolvePlanReview(event.reviewId, "keep", { role: "slow" });
			pressKey(mode.shell, "right");
			pressKey(mode.shell, "left");
		});
		await loadExtensions(recorder.extension);

		await approve();
		const resolved = await recorder.resolved;

		expect(answered).toBe(true);
		expect(recorder.requested[0]?.tiers).toEqual([
			{ role: "default", provider: "anthropic", model: SONNET_ID },
			{ role: "slow", provider: "anthropic", model: OPUS_ID },
		]);
		expect(resolved).toMatchObject({ reviewId: recorder.requested[0]?.reviewId, choice: "keep", by: "extension" });
		expect(session.model?.id).toBe(OPUS_ID);
	});

	it("reopens a dismissed review from an extension and answers it", async () => {
		await planReady();
		stubClear();
		stubPrompt();
		const resolved: PlanReviewResolvedEvent[] = [];
		const bothResolved = Promise.withResolvers<void>();
		const runner = await loadExtensions(
			planReviewExtension("observer", event => {
				if (event.type === "plan_review_resolved" && resolved.push(event) === 2) bothResolved.resolve();
			}),
		);
		const ctx = runner.createContext();
		const { settled } = await openReview();
		const first = ctx.getPendingPlanReview()!;
		// Dismiss like a pinned error does: the pending plan survives, the overlay does not.
		mode.showPinnedError("test dismissal");
		expect(mode.shell.overlays.open()).toBe(false);
		expect(ctx.getPendingPlanReview()).toBeUndefined();

		expect(await ctx.openPlanReview()).toBe(true);
		const second = ctx.getPendingPlanReview()!;
		expect(second.reviewId).not.toBe(first.reviewId);
		expect(ctx.resolvePlanReview(second.reviewId, "execute")).toBe(true);
		await bothResolved.promise;
		await settled;
		expect(resolved).toEqual([
			expect.objectContaining({ reviewId: first.reviewId, choice: undefined, by: "local" }),
			expect.objectContaining({ reviewId: second.reviewId, choice: "execute", by: "extension" }),
		]);
	});

	it("refuses reopening a blank plan without publishing a review", async () => {
		await planReady("\n  \n");
		const recorder = planReviewRecorder("observer");
		const runner = await loadExtensions(recorder.extension);
		expect(await runner.createContext().openPlanReview()).toBe(false);
		expect(runner.createContext().getPendingPlanReview()).toBeUndefined();
		expect(recorder.events).toEqual([]);
	});

	it("delivers a request to every extension before its synchronous refinement, sending the feedback verbatim", async () => {
		await planReady();
		const prompt = stubPrompt();
		let accepted: boolean | undefined;
		const first = planReviewExtension("first", (event, ctx) => {
			if (event.type === "plan_review_requested") {
				accepted = ctx.resolvePlanReview(event.reviewId, "refine", { feedback: "  split step 2\n" });
			}
		});
		const second = planReviewRecorder("second");
		await loadExtensions(first, second.extension);

		await approve();

		expect(await second.resolved).toMatchObject({ choice: "refine", by: "extension" });
		expect(accepted).toBe(true);
		expect(prompt).toHaveBeenCalledWith("  split step 2\n");
		expect(second.events.map(event => event.type)).toEqual(["plan_review_requested", "plan_review_resolved"]);
	});

	it("reports a remote compact approval closed only once its overlay hides", async () => {
		await planReady();
		stubPrompt();
		const compactStarted = Promise.withResolvers<void>();
		const compactDone = Promise.withResolvers<"ok">();
		vi.spyOn(mode, "handleCompactCommand").mockImplementation(() => {
			compactStarted.resolve();
			return compactDone.promise;
		});
		let overlayOpenWhenResolved: boolean | undefined;
		const recorder = planReviewRecorder("remote", (event, ctx) => {
			ctx.resolvePlanReview(event.reviewId, "compact");
		});
		void recorder.resolved.then(() => {
			overlayOpenWhenResolved = mode.shell.overlays.open();
		});
		await loadExtensions(recorder.extension);

		const approval = approve();
		await compactStarted.promise;
		// One macrotask drains queued microtasks: a resolution emitted at the pick would already be here.
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		await tick.promise;
		expect(mode.shell.overlays.open()).toBe(true);
		expect(recorder.events.map(event => event.type)).toEqual(["plan_review_requested"]);

		compactDone.resolve("ok");
		await approval;

		expect(await recorder.resolved).toMatchObject({ choice: "compact", by: "extension" });
		expect(overlayOpenWhenResolved).toBe(false);
	});

	it("accepts only the first synchronous remote refinement", async () => {
		await planReady();
		const prompt = stubPrompt();
		let answers: boolean[] = [];
		const events = observeExtensionEvents(session, event => {
			if (event.type !== "plan_review_requested") return;
			answers = [
				mode.resolvePlanReview(event.reviewId, "refine", { feedback: "FIRST choice" }),
				mode.resolvePlanReview(event.reviewId, "refine", { feedback: "SECOND choice" }),
			];
		});

		await approve();

		expect(answers).toEqual([true, false]);
		expect(prompt).toHaveBeenCalledWith("FIRST choice");
		expect(prompt).not.toHaveBeenCalledWith("SECOND choice");
		const resolved = events.filter(event => event.type === "plan_review_resolved");
		expect(resolved).toHaveLength(1);
		expect(resolved[0]).toMatchObject({ choice: "refine", by: "extension" });
	});

	it("reports a terminal pick as local and rejects a later synchronous remote refinement", async () => {
		await planReady();
		onOverlayShown(() => pressKey(mode.shell, "enter"));
		stubClear();
		const prompt = stubPrompt();
		let remoteAccepted: boolean | undefined;
		const events = observeExtensionEvents(session, event => {
			if (event.type === "plan_review_requested") {
				remoteAccepted = mode.resolvePlanReview(event.reviewId, "refine", { feedback: "late feedback" });
			}
		});

		await approve();

		expect(remoteAccepted).toBe(false);
		expect(prompt).not.toHaveBeenCalledWith("late feedback");
		expect(prompt.mock.calls.some(isPlanApprovedCall)).toBe(true);
		// `mode_changed` also fires (plan mode was flipped on directly); only review order matters.
		expect(events.map(event => event.type).filter(type => type !== "mode_changed")).toEqual([
			"plan_review_requested",
			"plan_review_resolved",
		]);
		expect(events.find(event => event.type === "plan_review_resolved")).toMatchObject({
			choice: "execute",
			by: "local",
		});
	});

	it.each([
		["preparing a session switch", () => mode.prepareSessionSwitch()],
		["the interactive mode stops", () => mode.stop()],
	] as const)("settles an open review once when %s", async (_name, interrupt) => {
		await planReady();
		const prompt = stubPrompt();
		const opened = Promise.withResolvers<PlanReviewRequestedEvent>();
		const settled = Promise.withResolvers<PlanReviewResolvedEvent>();
		const events = observeExtensionEvents(session, event => {
			if (event.type === "plan_review_requested") opened.resolve(event);
			if (event.type === "plan_review_resolved") settled.resolve(event);
		});

		const approval = approve();
		const requested = await opened.promise;
		expect(mode.hidePlanReview(requested.reviewId)).toBe(true);
		await interrupt();
		expect(mode.resolvePlanReview(requested.reviewId, "refine", { feedback: "too late" })).toBe(false);
		await approval;

		expect(await settled.promise).toMatchObject({ reviewId: requested.reviewId, choice: undefined, by: "local" });
		expect(events.filter(event => event.type === "plan_review_resolved")).toHaveLength(1);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("settles a replaced review once without letting its continuation hide the replacement", async () => {
		await planReady();
		stubPrompt();
		const opened = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const requested: PlanReviewRequestedEvent[] = [];
		const events = observeExtensionEvents(session, event => {
			if (event.type !== "plan_review_requested") return;
			requested.push(event);
			opened[requested.length - 1]?.resolve();
		});

		const firstApproval = approve("FIRST");
		await opened[0]!.promise;
		const secondApproval = approve("SECOND");
		await opened[1]!.promise;
		await firstApproval;

		const firstResolutions = events.filter(
			event => event.type === "plan_review_resolved" && event.reviewId === requested[0]!.reviewId,
		);
		expect(firstResolutions).toEqual([expect.objectContaining({ choice: undefined, by: "local" })]);
		expect(mode.shell.overlays.open()).toBe(true);

		await mode.prepareSessionSwitch();
		await secondApproval;
	});

	it("exiting plan mode closes an open review and keeps the unapproved draft", async () => {
		await enterPlanMode({}, "# Plan\n\nEdit files.");
		const prompt = stubPrompt();
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		const { settled } = await openReview();

		await mode.handlePlanModeCommand();
		// A late Enter on the stale review would otherwise pick "Approve and execute".
		term.press("enter");
		await settled;

		expect(session.getPlanModeState()).toBeUndefined();
		expect(await Bun.file(localPath(PLAN)).text()).toBe("# Plan\n\nEdit files.");
		expect(mode.shell.overlays.open()).toBe(false);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("a dismissed review cannot inject an approved plan after /plan exits", async () => {
		mode.stop();
		await mode.shell.stop();
		term.dispose();
		await session.dispose();
		const model = modelRegistry.find("anthropic", SONNET_ID)!;
		const messageCounts: number[] = [];
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: (_model, context) => {
					messageCounts.push(context.messages.length);
					const response = assistantWithUsage({
						content: [{ type: "text", text: "Two steps." }],
						model: model.id,
					});
					const stream = new AssistantMessageEventStream();
					queueMicrotask(() => {
						stream.push({ type: "start", partial: response });
						stream.push({ type: "done", reason: "stop", message: response });
					});
					return stream;
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
		});
		await createMode();

		await enterPlanMode({}, "# Plan\n\nEdit files to answer a question.");
		const { settled } = await openReview();
		term.press("ctrl+c");
		await settled;
		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handlePlanModeCommand();
		await session.prompt("What does the second step mean?");

		expect(session.sessionManager.buildSessionContext().mode).toBe("none");
		expect(messageCounts).toEqual([1]);
	});

	it("saves a remotely chosen plan under the default name without a path prompt, keeping the review open", async () => {
		const planContent = "# Add hello txt\n\nWrite the file.";
		const title = "Add hello txt";
		await planReady(planContent);
		const pathPrompt = vi.spyOn(mode, "showHookCustom");
		stubClear();
		stubPrompt();
		const saved = Promise.withResolvers<void>();
		vi.spyOn(mode, "showStatus").mockImplementation(message => {
			if (message.startsWith("Saved plan to")) saved.resolve();
		});
		let answered: boolean | undefined;
		let stillOpen = false;
		const recorder = planReviewRecorder("remote", (event, ctx) => {
			answered = ctx.resolvePlanReview(event.reviewId, "save");
			stillOpen = ctx.getPendingPlanReview()?.reviewId === event.reviewId && mode.shell.overlays.open();
			// Saved, the review still takes an answer.
			void saved.promise.then(() => ctx.resolvePlanReview(event.reviewId, "execute"));
		});
		await loadExtensions(recorder.extension);

		await approve(title);

		expect(await recorder.resolved).toMatchObject({ choice: "execute", by: "extension" });
		expect(answered).toBe(true);
		expect(stillOpen).toBe(true);
		expect(pathPrompt).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(tempDir.path(), planSaveFileName(title))).text()).toBe(planContent);
	});

	it("restores dismissed or compaction-cancelled annotations only when reopening the same plan", async () => {
		const other = "local://other-plan.md";
		await planReady("# Plan\n\nbody");
		await writePlan("# Other plan\n\nbody", other);
		const state = annotation("Plan", "body", "Add the rollback path.");
		const restored = scriptReviews(
			dialog => {
				dialog.onAnnotationStateChange?.(state);
				return undefined;
			},
			() => "compact",
			() => undefined,
		);
		vi.spyOn(mode, "handleCompactCommand").mockResolvedValue("cancelled");
		const prompt = stubPrompt();

		await approve(); // dismissed
		await approve(); // approved, but compaction cancels before dispatch
		await planReady("# Plan\n\nbody");
		await approve();
		await approve("OTHER", other);

		expect(restored).toEqual([undefined, state, state, undefined]);
		expect(prompt.mock.calls.some(isPlanApprovedCall)).toBe(false);
	});

	const REFINE_FEEDBACK = "Refinement feedback on the plan:\n\n> Line: body\n- Clarify the rollback path.\n";

	it("consumes annotations after Refine dispatches their feedback", async () => {
		await planReady("# Plan\n\nbody");
		const state = annotation("Plan", "body", "Clarify the rollback path.");
		const restored = scriptReviews(
			dialog => {
				dialog.onAnnotationStateChange?.(state);
				dialog.onFeedbackChange?.(REFINE_FEEDBACK);
				return "refine";
			},
			() => undefined,
		);
		const prompt = stubPrompt();

		await approve();
		await approve();

		expect(prompt).toHaveBeenCalledWith(REFINE_FEEDBACK);
		expect(restored).toEqual([undefined, undefined]);
	});

	it("retains queued Refine annotations until the pending submission starts", async () => {
		await planReady("# Plan\n\nbody");
		const state = annotation("Plan", "body", "Clarify the rollback path.");
		const refine: ReviewRound = dialog => {
			dialog.onFeedbackChange?.(REFINE_FEEDBACK);
			return "refine";
		};
		const restored = scriptReviews(
			dialog => {
				dialog.onAnnotationStateChange?.(state);
				return refine(dialog, []);
			},
			refine,
			() => undefined,
		);
		const submissions: SubmittedUserInput[] = [];
		mode.onInputCallback = input => submissions.push(input);
		const prompt = vi.spyOn(session, "prompt");

		await approve();
		expect(mode.cancelPendingSubmission()).toBe(true);
		await approve();
		expect(mode.markPendingSubmissionStarted(submissions[1]!)).toBe(true);
		await approve();

		expect(restored).toEqual([undefined, state, undefined]);
		expect(prompt).not.toHaveBeenCalled();
	});

	it("promotes the reviewed plan path into plan-mode state before refining", async () => {
		const oldPlan = "local://old-plan.md";
		const newPlan = "local://new-draft-plan.md";
		await planReady("# Old\n\nold body", oldPlan);
		await writePlan("# New\n\nnew body", newPlan);
		// State still points at the previously reviewed (older) plan.
		session.setPlanModeState({ enabled: true, planFilePath: oldPlan, workflow: "parallel", reentry: true });
		scriptReviews(dialog => {
			dialog.onFeedbackChange?.("Refinement feedback:\n- add more detail\n");
			return "refine";
		});
		stubPrompt();

		await approve("NEW", newPlan);

		expect(session.getPlanModeState()?.planFilePath).toBe(newPlan);
	});

	it("opens the annotation external editor from the real plan review overlay", async () => {
		// A Bun script, not `#!/bin/sh`: Windows launches $EDITOR through cmd.exe, which cannot run sh scripts.
		const editorScriptPath = path.join(tempDir.path(), "annotation-editor.ts");
		await Bun.write(
			editorScriptPath,
			'await Bun.write(process.argv[2]!, "- add rollback command\\n- include smoke test\\n");\n',
		);
		const keybindings = KeybindingsManager.inMemory({
			"app.editor.external": "ctrl+e",
			"tui.select.cancel": "ctrl+g",
		});
		mode.keybindings = keybindings;
		setKeybindings(keybindings);
		let feedback = "";
		// The terminal comes back once the external editor exits; its output then reaches the draft.
		const editorApplied = Promise.withResolvers<void>();
		vi.spyOn(mode, "suspend").mockImplementation(async run => {
			const result = await run();
			setImmediate(editorApplied.resolve);
			return result;
		});

		await withEnv({ EDITOR: `"${process.execPath}" "${editorScriptPath}"`, VISUAL: undefined }, async () => {
			const choice = mode.showPlanReview(
				"# Plan\n\nIntro\n\n## Rollout\n\nSteps\n\n## Verify\n\nChecks\n",
				"Plan mode - next step",
				[{ id: "execute", label: "Approve and execute" }],
				{
					refine: { id: "refine", label: "Refine plan" },
					onFeedbackChange: value => {
						feedback = value;
					},
				},
			);
			// The review lays out its sections once painted.
			await term.settle();
			const key = (id: string) => pressKey(mode.shell, id);
			key("tab"); // -> toc (Rollout)
			key("a");
			for (const ch of "draft") key(ch);
			key("ctrl+e");
			await editorApplied.promise;
			expect(feedback).toBe("");
			key("enter"); // Explicitly save the returned draft.
			expect(feedback).toContain("## Rollout\n```md\n- add rollback command\n- include smoke test\n```");

			key("down"); // Rollout -> Verify
			key("down"); // toc -> actions, where Refine now leads and is selected
			key("enter");
			expect(await choice).toBe("refine");
		});
	});

	it("captures a plan decision click with inline tracking off, then returns the mouse to the terminal", async () => {
		const report = (x: number, y: number) => term.engine.encodeMouse({ x, y });
		expect(report(0, 0)).toBe("");
		const label = "Apply the reviewed plan";
		const choice = mode.showPlanReview("# Plan\n\nReady.", "Plan review", [{ id: "apply", label }]);
		await term.waitFor(screen => screen.some(row => row.includes(label)));
		const screen = term.screen();
		const row = screen.findIndex(line => line.includes(label));
		const click = report(screen[row]!.indexOf(label), row);
		expect(click).not.toBe("");
		term.feed(click);
		await expect(choice).resolves.toBe("apply");
		// A settled choice remains mounted until its owner replaces the review.
		expect(report(0, 0)).not.toBe("");
		mode.showPinnedError("Cancelled by provider");
		expect(mode.shell.overlays.open()).toBe(false);
		expect(report(0, 0)).toBe("");
	});

	it("dismisses Plan Review and restores input when a provider error is pinned", async () => {
		mode.shell.focus(mode.composer.field);
		const choice = mode.showPlanReview("# Plan\n\nReady.", "Plan mode - next step", [
			{ id: "approve", label: "Approve" },
		]);
		expect(mode.shell.overlays.open()).toBe(true);

		mode.showPinnedError("Codex rate limit reached");

		expect(mode.shell.overlays.open()).toBe(false);
		expect(mode.shell.focused()).toBe(mode.composer.field);
		const banner = mode.shell.dock.slot("errorBanner").view;
		expect(renderRows(() => banner()).join("\n")).toContain("Codex rate limit reached");
		await expect(choice).resolves.toBeUndefined();
	});

	it("copies the overlay's current edited plan markdown from the real plan review overlay", async () => {
		const review = catchReview();
		const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(undefined);
		const status = vi.spyOn(mode, "showStatus");
		const editedPlan = "# Plan\n\nEdited in overlay.\n\n## Verify\n\n- run focused test\n";
		const choice = mode.showPlanReview("# Plan\n\nOriginal body.\n", "Plan mode - next step", [
			{ id: "execute", label: "Approve and execute" },
		]);

		pressKey(mode.shell, "down");
		review.current!.setPlanContent(editedPlan);
		pressKey(mode.shell, "c");
		await Promise.resolve();

		expect(copy.mock.calls).toEqual([[editedPlan]]);
		expect(status).toHaveBeenCalledWith("Copied plan to clipboard");
		pressKey(mode.shell, "escape");
		await expect(choice).resolves.toBeUndefined();
		// showPlanReview does not hide on settle: the approval caller fuses the hide with the replacement paint.
		expect(mode.shell.overlays.open()).toBe(true);
	});

	it("saves the overlay's plan to the chosen path and keeps the review and plan mode", async () => {
		await planReady("# Draft plan\n\noriginal body\n");
		const edited = "# Auto QA\n\nSave the final plan.\n\n## Verify\n\n- run focused tests\n";
		const saved = Promise.withResolvers<string>();
		vi.spyOn(mode, "showStatus").mockImplementation(message => {
			if (message.startsWith("Saved plan to")) saved.resolve(message);
		});
		scriptReviews(async dialog => {
			// Save leaves the review up: the operator dismisses it afterwards.
			dialog.onSave?.(edited);
			await saved.promise;
			return undefined;
		});
		const generateTitle = vi.spyOn(session, "generateTitle").mockResolvedValue("Auto QA");
		// The save dialog suggests a name from the generated title; Enter takes the suggestion.
		onOverlayShown(() => {
			void (async () => {
				await generateTitle.mock.results[0]?.value;
				await Promise.resolve();
				pressKey(mode.shell, "enter");
			})();
		});
		const clear = stubClear();

		await approve("DRAFT");

		expect(generateTitle).toHaveBeenCalledWith(
			"# Auto QA\nSave the final plan.\n## Verify\n- run focused tests",
			expect.any(String),
		);
		expect(await Bun.file(path.join(tempDir.path(), "AUTO_QA_PLAN.md")).text()).toBe(edited);
		expect(clear).not.toHaveBeenCalled();
		expect(mode.planModeEnabled).toBe(true);
	});

	it("saves a typed path and shows the destination without dismissing the review", async () => {
		const planContent = "# Draft plan\n\nSave a copy.\n";
		await planReady(planContent);
		vi.spyOn(session, "generateTitle").mockResolvedValue("Draft");

		const approval = approve("Draft");
		try {
			await term.waitFor(rows => rows.some(row => row.includes("Plan mode - next step")));
			for (let i = 0; i < 3; i++) term.press("down");
			term.press("enter");
			await term.waitFor(rows => rows.some(row => row.includes("Save plan")));
			const fileName = "custom-review.md";
			term.type(fileName);
			term.press("enter");

			await term.waitFor(rows => rows.some(row => row.includes("Saved plan to") && row.includes(fileName)));
			expect(await Bun.file(path.join(tempDir.path(), fileName)).text()).toBe(planContent);
			const screen = term.screen().join("\n");
			expect(screen).toContain("Plan mode - next step");
			expect(screen).not.toContain("Save plan");
			pressKey(mode.shell, "escape");
			await approval;
			expect(mode.shell.overlays.open()).toBe(false);
		} finally {
			mode.stop();
			await approval;
		}
	});

	it("carries local artifacts and in-overlay edits into the fresh approve-and-execute session", async () => {
		const planFilePath = "local://handoff-plan.md";
		const artifactUrl = "local://handoff/nested/context.txt";
		const oldLocalRoot = localPath("local://");
		const oldArtifactPath = localPath(artifactUrl);
		await fs.mkdir(path.dirname(oldArtifactPath), { recursive: true });
		await Bun.write(oldArtifactPath, "pre-approval handoff");
		await planReady("# Plan\n\noriginal body\n", planFilePath);
		const planContent = "# Plan\n\nfinal approved body\n";
		scriptReviews(dialog => {
			dialog.onPlanEdited?.(planContent);
			return "execute";
		});
		vi.spyOn(mode, "handleClearCommand").mockImplementation(async () => {
			await session.sessionManager.newSession();
		});
		const readLocal = async (url: string) => {
			const file = Bun.file(localPath(url));
			return (await file.exists()) ? await file.text() : "<missing>";
		};
		let atPrompt: string[] = [];
		const prompt = vi.spyOn(session, "prompt").mockImplementation(async () => {
			atPrompt = [await readLocal(artifactUrl), await readLocal(planFilePath)];
			return undefined as never;
		});

		await approve("HANDOFF", planFilePath);

		expect(localPath("local://")).not.toBe(oldLocalRoot);
		expect(atPrompt).toEqual(["pre-approval handoff", planContent]);
		expect(await readLocal(artifactUrl)).toBe("pre-approval handoff");
		expect(await readLocal(planFilePath)).toBe(planContent);
		expect(await Bun.file(oldArtifactPath).text()).toBe("pre-approval handoff");
		// The executor receives the final approved text, including in-overlay edits.
		const call = prompt.mock.calls.find(isPlanApprovedCall);
		expect(call?.[1]).toEqual({ synthetic: true });
		expect(call?.[0]).toContain("final approved body");
		expect(call?.[0]).not.toContain("original body");
	});

	it.each([
		{ tokens: 7320, keep: { label: "Approve and keep context", meta: "~7.3k / 10k", disabled: undefined } },
		{ tokens: 9600, keep: { disabled: "Context is over 95% full" } },
		{ tokens: 9500, keep: { disabled: undefined } },
		// Post-compaction: tokens are unknown until the next LLM response.
		{ tokens: undefined, keep: { label: "Approve and keep context", meta: undefined, disabled: undefined } },
	])("offers keep-context approval at $tokens of 10k tokens", async ({ tokens, keep }) => {
		await planReady();
		contextUsage(tokens, 10_000);
		const review = pick("refine");

		await approve();

		const [, title, options, dialog] = review.mock.calls[0]!;
		expect(title).toBe("Plan mode - next step");
		expect(options.map(option => option.id)).toEqual(["execute", "compact", "keep"]);
		expect(options[2]).toMatchObject({ id: "keep", ...keep });
		expect(dialog?.refine).toEqual({ id: "refine", label: "Refine plan" });
	});

	it("ignores aborted zero-usage assistant messages when estimating context usage", () => {
		session.agent.appendMessage(assistantWithUsage({}, 7320));
		session.agent.appendMessage(assistantWithUsage({ stopReason: "aborted" }));

		expect(session.getContextUsage({ contextWindow: 10000 })).toMatchObject({ tokens: 7320, percent: 73.2 });
	});

	it("measures keep-context approval against the execution model restored after plan mode", async () => {
		await enterPlanMode({ plan: "anthropic/claude-opus-4-6" });
		expect(session.model?.id).toBe("claude-opus-4-6");
		const executionWindow = modelRegistry.find("anthropic", SONNET_ID)!.contextWindow!;
		const usage = contextUsage(180_000);
		const review = pick("refine");

		await approve();

		expect(usage).toHaveBeenCalledWith({ contextWindow: executionWindow });
		expect(review.mock.calls[0]?.[2][2]).toMatchObject({
			id: "keep",
			meta: `~${compactNumber(180_000)} / ${compactNumber(executionWindow)}`,
		});
	});

	/** Plan mode on opus-4-6 (1m) with tiers default=sonnet-4-5 (200k) and slow=opus-4-6, at 300k tokens. */
	async function openTieredPlanReview(): Promise<void> {
		await enterPlanMode({ default: SONNET, slow: "anthropic/claude-opus-4-6", plan: "anthropic/claude-opus-4-6" });
		contextUsage(300_000);
		stubPrompt();
	}

	it("re-measures keep-context approval as the slider moves between context tiers", async () => {
		await openTieredPlanReview();
		const kept: boolean[] = [];
		let keepLabelOnSlow: string | undefined;
		const review = catchReview();
		onOverlayShown(() => {
			pressKey(mode.shell, "j");
			const overlay = review.current!;
			kept.push(overlay.selectOption("keep"));
			pressKey(mode.shell, "right");
			keepLabelOnSlow = mode.getPendingPlanReview()?.options.find(option => option.id === "keep")?.label;
			pressKey(mode.shell, "left");
			kept.push(overlay.selectOption("keep"));
			pressKey(mode.shell, "right");
			overlay.selectOption("keep");
		});

		await approve();

		expect(kept).toEqual([false, false]);
		expect(keepLabelOnSlow).toBe(
			`Approve and keep context (~${compactNumber(300_000)} / ${compactNumber(1_000_000)})`,
		);
		expect(session.model?.id).toBe("claude-opus-4-6");
		expect(session.getPlanModeState()?.enabled).not.toBe(true);
	});

	it("judges a remote keep-context approval against the tier it names", async () => {
		await openTieredPlanReview();
		const answers: boolean[] = [];
		const recorder = planReviewRecorder("remote", (event, ctx) => {
			answers.push(
				ctx.resolvePlanReview(event.reviewId, "keep", { role: "default" }),
				ctx.resolvePlanReview(event.reviewId, "keep", { role: "slow" }),
			);
		});
		await loadExtensions(recorder.extension);

		await approve();

		expect(answers).toEqual([false, true]);
		expect(await recorder.resolved).toMatchObject({ choice: "keep", by: "extension" });
		expect(session.model?.id).toBe("claude-opus-4-6");
	});

	it.each([
		{ choice: "keep", clears: 0 },
		{ choice: "execute", clears: 1 },
	])(
		"approves with $choice, clearing the session $clears time(s), and clears the internal-abort flag",
		async ({ choice, clears }) => {
			await planReady("# Plan\n\nKeep context.");
			contextUsage(undefined);
			pick(choice);
			const clear = stubClear();
			const prompt = stubPrompt();
			const markAbort = vi.spyOn(session, "markPlanInternalAbortPending");

			await approve();

			expect(clear).toHaveBeenCalledTimes(clears);
			expect(await Bun.file(localPath(PLAN)).text()).toBe("# Plan\n\nKeep context.");
			expect(prompt).toHaveBeenCalledWith(expect.any(String), { synthetic: true });
			expect(markAbort).toHaveBeenCalledTimes(1);
			expect(session.isPlanInternalAbortPending).toBe(false);
		},
	);

	it("hides the review overlay before the blocking execution turn resolves (#5688)", async () => {
		// The overlay must hide once execution begins, not when the blocking `session.prompt` turn ends.
		await planReady();
		contextUsage(undefined);
		// "Approve and keep context" keeps the session, so no clear machinery runs.
		onOverlayShown(() => {
			pressKey(mode.shell, "j");
			pressKey(mode.shell, "j");
			pressKey(mode.shell, "enter");
		});
		const gate = Promise.withResolvers<boolean>();
		const promptEntered = Promise.withResolvers<boolean>();
		vi.spyOn(session, "prompt").mockImplementation(async () => {
			promptEntered.resolve(mode.shell.overlays.open());
			return gate.promise;
		});

		const approval = approve();

		expect(await promptEntered.promise).toBe(false);
		gate.resolve(true);
		await approval;
	});

	it.each([
		{ name: "a turn is already in flight", streamsDuringReview: true, promptCalls: 0 },
		{ name: "prompt() races into AgentBusyError", streamsDuringReview: false, promptCalls: 1 },
	])("queues the approved plan as a synthetic follow-up when $name", async ({ streamsDuringReview, promptCalls }) => {
		// Aborting the in-flight turn would discard an operator turn just flushed from the compaction queue.
		await planReady();
		let streaming = false;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(session, "abort").mockResolvedValue();
		const prompt = vi.spyOn(session, "prompt").mockRejectedValue(new AgentBusyError());
		const followUp = vi.spyOn(session, "followUp").mockResolvedValue();
		// Keep-context skips clear/compact, so `this.session` stays the spied instance.
		scriptReviews((_dialog, options) => {
			streaming = streamsDuringReview;
			return options[2]!.id;
		});
		const error = vi.spyOn(mode, "showError");

		await approve();

		expect(error).not.toHaveBeenCalledWith(expect.stringContaining(FAILED_FINALIZE));
		expect(prompt).toHaveBeenCalledTimes(promptCalls);
		expect(prompt.mock.calls.every(isPlanApprovedCall)).toBe(true);
		expect(followUp).toHaveBeenCalledTimes(1);
		const [text, images, options] = followUp.mock.calls[0]!;
		expect(isPlanApprovedCall([text, options])).toBe(true);
		expect(images).toBeUndefined();
	});

	it("lands the approved plan behind a user turn queued during approve-and-compact", async () => {
		await planReady();
		let streaming = false;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(session, "abort").mockResolvedValue();
		const calls: { type: "prompt" | "followUp"; text: string; options?: unknown }[] = [];
		vi.spyOn(session, "prompt").mockImplementation(async (text, options) => {
			calls.push({ type: "prompt", text, options });
			if (text === "queued message") streaming = true;
			if (streaming && !(options as { streamingBehavior?: string } | undefined)?.streamingBehavior) {
				throw new AgentBusyError();
			}
			return true;
		});
		vi.spyOn(session, "followUp").mockImplementation(async (text, _images, options) => {
			calls.push({ type: "followUp", text, options });
		});
		// `handleCompactCommand` gates on at least two session messages.
		session.sessionManager.appendMessage({ role: "user", content: "seed one", timestamp: Date.now() - 2 });
		session.sessionManager.appendMessage({ role: "user", content: "seed two", timestamp: Date.now() - 1 });
		vi.spyOn(session, "compact").mockImplementation(async () => {
			// The operator types a follow-up while compaction runs.
			mode.queueCompactionMessage("queued message", "followUp");
			return undefined as never;
		});
		scriptReviews((_dialog, options) => options[1]!.id);
		const error = vi.spyOn(mode, "showError");

		await approve();

		expect(error).not.toHaveBeenCalledWith(expect.stringContaining(FAILED_FINALIZE));
		const queuedIndex = calls.findIndex(call => call.text === "queued message");
		const planIndex = calls.findIndex(call => isPlanApprovedCall([call.text, call.options]));
		expect(queuedIndex).toBeGreaterThanOrEqual(0);
		expect(planIndex).toBeGreaterThan(queuedIndex);
		expect(calls[planIndex]).toMatchObject({ type: "followUp", options: { synthetic: true } });
		// The queued user turn is preserved, not aborted.
		expect(calls[queuedIndex]).toMatchObject({ type: "prompt", options: { streamingBehavior: "followUp" } });
	});

	interface TierCase {
		name: string;
		plan: string;
		tier?: string;
		model: string;
		auto?: boolean;
		choice?: string;
	}
	it.each<TierCase>([
		// plan === default === session model: plan entry records a restore that would clobber an early tier.
		{ name: "applies the slider tier over #exitPlanMode's restore", plan: SONNET, tier: "slow", model: OPUS_ID },
		{ name: "keeps the plan model when the slider picks the plan tier", plan: OPUS, tier: "slow", model: OPUS_ID },
		{ name: "keeps DEFAULT(auto) on the default tier", plan: OPUS, tier: "default", model: SONNET_ID, auto: true },
		{ name: "applies the tier after compaction", plan: OPUS, tier: "default", model: SONNET_ID, choice: "compact" },
		// A lone plan role yields a singleton tier: no slider, no selection, so the pre-plan model returns.
		{ name: "restores the pre-plan model when no slider is shown", plan: OPUS, model: SONNET_ID },
	])("$name", async ({ plan, tier, model, auto, choice = "keep" }) => {
		if (auto) session.setThinkingLevel(AUTO_THINKING, true);
		await enterPlanMode(tier ? { default: SONNET, slow: OPUS, plan } : { plan });
		contextUsage(undefined);
		stubPrompt();
		vi.spyOn(mode, "handleCompactCommand").mockResolvedValue("ok");
		const seen = pickOnTier(choice, tier);

		await approve();

		expect(seen.slider?.segments.map(segment => segment.label)).toEqual(tier ? ["default", "slow"] : undefined);
		expect(session.model?.id).toBe(model);
		if (auto) expect(session.configuredThinkingLevel()).toBe(AUTO_THINKING);
	});

	it("treats matching-model slider tier as explicit when its thinking differs from the pre-plan thinking", async () => {
		// The default tier turns thinking off; the session entered plan mode at high. A model-only match would
		// let #exitPlanMode restore high instead of applying the configured override.
		session.setThinkingLevel(ThinkingLevel.High);
		await enterPlanMode({ default: `${SONNET}:off`, slow: OPUS, plan: OPUS });
		contextUsage(undefined);
		stubPrompt();
		const applyRole = vi.spyOn(session, "applyRoleModel");
		pickOnTier("keep", "default");

		await approve();

		expect(applyRole.mock.calls.find(call => call[0]?.role === "default")?.[0]).toMatchObject({
			model: { id: SONNET_ID },
			thinkingLevel: ThinkingLevel.Off,
			explicitThinkingLevel: true,
		});
	});

	it.each([
		{ outcome: "ok", finalModel: SONNET_ID, dispatched: true },
		// Failure: the approval intent stands, so the plan still dispatches (best-effort) on the plan model.
		{ outcome: "failed", finalModel: OPUS_ID, dispatched: true },
		// Cancel aborts only compaction: the pre-plan model returns but the plan is not dispatched.
		{ outcome: "cancelled", finalModel: SONNET_ID, dispatched: false },
	] as const)(
		"Approve and compact context with a $outcome compaction",
		async ({ outcome, finalModel, dispatched }) => {
			await enterPlanMode({ default: SONNET, plan: OPUS });
			pick("compact");
			const prompt = stubPrompt();
			const setPlanRef = vi.spyOn(session, "setPlanReferencePath");
			const markSent = vi.spyOn(session, "markPlanReferenceSent");
			const warning = vi.spyOn(mode, "showWarning");
			let compactedOn: string | undefined;
			let flushedOn: string | undefined;
			let planRefPinned = false;
			// Mirrors executeCompaction: the queue flushes right after `beforeFlush`, before this returns.
			const compact = vi.spyOn(mode, "handleCompactCommand").mockImplementation(async (_i, _m, beforeFlush) => {
				compactedOn = session.model?.id;
				// Turns flushed from the queue must already see the approved plan path and the execution model.
				planRefPinned = setPlanRef.mock.calls.some(call => call[0] === PLAN);
				await beforeFlush?.(outcome);
				flushedOn = session.model?.id;
				return outcome;
			});

			await approve();

			// Plan guidance rides `internalGuidance`, never the public `customInstructions` of the hook (#4359).
			const [customInstructions, compactMode, , options] = compact.mock.calls[0]!;
			expect(customInstructions).toBeUndefined();
			expect(compactMode).toBeUndefined();
			expect(options?.internalGuidance).toContain(PLAN);
			// The summary is written for the model execution runs on, not the plan model.
			expect(options?.readerModel?.id).toBe(SONNET_ID);
			expect(compactedOn).toBe(OPUS_ID);
			expect(planRefPinned).toBe(true);
			expect(flushedOn).toBe(finalModel);
			expect(session.model?.id).toBe(finalModel);
			expect(prompt.mock.calls.some(isPlanApprovedCall)).toBe(dispatched);
			// A dispatched plan carries its reference; after a cancel the next turn injects it fresh.
			expect(markSent).toHaveBeenCalledTimes(dispatched ? 1 : 0);
			expect(warning.mock.calls.some(([message]) => message.includes("compaction was cancelled"))).toBe(!dispatched);
			expect(session.isPlanInternalAbortPending).toBe(false);
		},
	);

	it("executes on the pre-plan model when approve-and-compact finds nothing to compact", async () => {
		await enterPlanMode({ default: SONNET, plan: OPUS });
		// Two short messages pass the command's gate but fit the kept tail: session.compact() rejects as a no-op.
		session.sessionManager.appendMessage({ role: "user", content: "seed one", timestamp: Date.now() - 2 });
		session.sessionManager.appendMessage({ role: "user", content: "seed two", timestamp: Date.now() - 1 });
		pick("compact");
		let executedOn: string | undefined;
		vi.spyOn(session, "prompt").mockImplementation(async () => {
			executedOn = session.model?.id;
			return undefined as never;
		});
		const error = vi.spyOn(mode, "showError");

		await approve();

		expect(error).not.toHaveBeenCalled();
		expect(executedOn).toBe(SONNET_ID);
		expect(session.model?.id).toBe(SONNET_ID);
	});

	it("surfaces a compaction throw and still clears the internal-abort flag", async () => {
		await planReady();
		pick("compact");
		stubPrompt();
		vi.spyOn(mode, "handleCompactCommand").mockRejectedValue(new Error("synthetic compaction failure"));
		const showError = vi.spyOn(mode, "showError");

		await approve();

		expect(session.isPlanInternalAbortPending).toBe(false);
		expect(showError).toHaveBeenCalledWith(expect.stringContaining("synthetic compaction failure"));
	});

	it.each(["execute", "keep"])("re-enters plan mode on the approved artifact after %s", async choice => {
		await enterPlanMode();
		contextUsage(undefined);
		const review = pick(choice);
		stubClear();
		stubPrompt();
		const showError = vi.spyOn(mode, "showError");

		await approve("APPROVED");
		expect(mode.planModeEnabled).toBe(false);
		expect(session.getPlanReferencePath()).toBe(PLAN);

		await mode.handlePlanModeCommand();
		expect(session.getPlanModeState()).toMatchObject({ enabled: true, planFilePath: PLAN, reentry: true });
		await approve("APPROVED");
		expect(review).toHaveBeenCalledTimes(2);
		expect(showError).not.toHaveBeenCalled();
	});

	it.each([
		{ noTitle: undefined, expected: "Release notes cleanup" },
		{ noTitle: "1", expected: undefined },
	])(
		"seeds the session name from the approved plan title only when titling is enabled (PI_NO_TITLE=$noTitle)",
		async ({ noTitle, expected }) => {
			await withEnv({ PI_NO_TITLE: noTitle }, async () => {
				await enterPlanMode();
				pick("execute");
				stubClear();
				stubPrompt();

				await approve("release-notes-cleanup");

				expect(session.sessionManager.getSessionName()).toBe(expected);
			});
		},
	);

	it.each([
		{ name: "autosaves the approved plan when plan.autosave is enabled", blocked: false },
		{ name: "continues approval with a warning when autosave fails", blocked: true },
	])("$name", async ({ blocked }) => {
		await enterPlanMode({}, "# Plan\n\nAutosave me.");
		cfgPlanAutosave.set(session.settings, true);
		if (blocked) {
			await Bun.write(path.join(tempDir.path(), "blocker"), "x");
			cfgPlanAutosaveDir.set(session.settings, path.join(tempDir.path(), "blocker", "sub"));
		}
		pick("execute");
		stubClear();
		const prompt = stubPrompt();
		const status = vi.spyOn(mode, "showStatus");
		const warning = vi.spyOn(mode, "showWarning");

		await approve("AUTOSAVE");

		expect(prompt.mock.calls.some(isPlanApprovedCall)).toBe(true);
		if (blocked) {
			expect(warning).toHaveBeenCalledWith(expect.stringContaining("Failed to autosave plan"));
		} else {
			const saved = path.join(tempDir.path(), ".omp", "plans", "AUTOSAVE_PLAN.md");
			expect(await Bun.file(saved).text()).toBe("# Plan\n\nAutosave me.");
			expect(status).toHaveBeenCalledWith(expect.stringContaining("Saved plan to"));
		}
	});

	describe("openPlanReview (manual /plan-review)", () => {
		it("opens the newest local plan rather than a stale draft", async () => {
			await writePlan("# Old plan\n\nstale body", "local://old-plan.md");
			await writePlan("# Auth refactor\n\nfresh body", "local://auth-refactor-plan.md");
			// Plans are listed newest mtime first; pin mtimes so the pick is deterministic.
			await fs.utimes(localPath("local://old-plan.md"), new Date(1_000), new Date(1_000));
			await fs.utimes(localPath("local://auth-refactor-plan.md"), new Date(2_000), new Date(2_000));
			// The default points at a file that never exists; the scan must still find the real plan.
			mode.planModeEnabled = true;
			mode.planModePlanFilePath = PLAN;
			const runner = await loadExtensions(planReviewExtension("observer", () => {}));
			stubPrompt();
			const ctx = runner.createContext();

			expect(await ctx.openPlanReview()).toBe(true);
			const review = ctx.getPendingPlanReview();
			expect(review?.title).toBe("Auth-refactor");
			expect(review?.planContent).toContain("fresh body");
			expect(review?.planContent).not.toContain("stale body");
			expect(ctx.resolvePlanReview(review!.reviewId, "refine", { feedback: "revise" })).toBe(true);
		});

		it.each([
			{ name: "plan mode is inactive", enabled: false, writes: true, warning: "Plan mode is not active." },
			{
				name: "no plan was written",
				enabled: true,
				writes: false,
				warning: expect.stringContaining("No plan to review"),
			},
		])("warns without starting approval when $name", async ({ enabled, writes, warning }) => {
			if (writes) await writePlan("# Auth\n\nbody", "local://auth-plan.md");
			mode.planModeEnabled = enabled;
			const approval = vi.spyOn(mode, "handlePlanApproval").mockResolvedValue();
			const warn = vi.spyOn(mode, "showWarning");

			await mode.openPlanReview();

			expect(approval).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledWith(warning);
		});

		it("refuses an extension open while the agent is busy, without aborting or warning", async () => {
			await planReady("# Auth\n\nbody", "local://auth-plan.md");
			const recorder = planReviewRecorder("observer");
			const runner = await loadExtensions(recorder.extension);
			const abort = vi.spyOn(session, "abort");
			const warn = vi.spyOn(mode, "showWarning");
			let streaming = true;
			let compacting = false;
			Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
			Object.defineProperty(session, "isCompacting", { configurable: true, get: () => compacting });

			expect(await runner.createContext().openPlanReview()).toBe(false);
			streaming = false;
			compacting = true;
			expect(await runner.createContext().openPlanReview()).toBe(false);

			expect(abort).not.toHaveBeenCalled();
			expect(warn).not.toHaveBeenCalled();
			expect(mode.shell.overlays.open()).toBe(false);
			expect(recorder.events).toEqual([]);
		});

		it("does not mount a review when plan mode exits while the turn is aborted", async () => {
			await planReady("# Auth\n\nbody", "local://auth-plan.md");
			const recorder = planReviewRecorder("observer");
			await loadExtensions(recorder.extension);
			vi.spyOn(session, "abort").mockImplementation(async () => {
				mode.planModeEnabled = false;
			});

			expect(await mode.openPlanReview()).toBe(false);
			expect(mode.shell.overlays.open()).toBe(false);
			expect(recorder.events).toEqual([]);
		});

		it("keeps an open review when an extension asks to open one", async () => {
			await planReady("# Auth\n\nbody", "local://auth-plan.md");
			stubPrompt();
			const recorder = planReviewRecorder("observer");
			const runner = await loadExtensions(recorder.extension);
			const ctx = runner.createContext();

			expect(await mode.openPlanReview()).toBe(true);
			const first = ctx.getPendingPlanReview();
			expect(await ctx.openPlanReview()).toBe(true);

			expect(ctx.getPendingPlanReview()?.reviewId).toBe(first?.reviewId);
			expect(recorder.events.filter(event => event.type === "plan_review_resolved")).toEqual([]);
			expect(ctx.resolvePlanReview(first!.reviewId, "refine", { feedback: "revise" })).toBe(true);
		});
	});

	it.each<{ name: string; overrides: Partial<AssistantMessage>; generic: boolean }>([
		{
			name: "SILENT_ABORT_MARKER",
			overrides: { errorMessage: SILENT_ABORT_MARKER, content: [{ type: "text", text: "Approved plan." }] },
			generic: false,
		},
		{
			name: "a silent-abort errorId",
			overrides: { errorId: AIError.create(AIError.Flag.SilentAbort) },
			generic: false,
		},
		{ name: "a user-interrupt reason", overrides: { errorMessage: USER_INTERRUPT_LABEL }, generic: false },
		// Over-suppression guard: silence is opt-in, so a bare abort still shows the generic label.
		{ name: "no reason", overrides: {}, generic: true },
	])("replays an aborted assistant message with $name", ({ overrides, generic }) => {
		const ctx = createInteractiveModeContext();
		const message = assistantWithUsage({ stopReason: "aborted", ...overrides });
		ctx.presentAssistant(message).finalized.set(true);
		const rendered = renderTranscript(ctx, 120).join("\n");

		expect(rendered.includes("Operation aborted")).toBe(generic);
		for (const leak of [SILENT_ABORT_MARKER, USER_INTERRUPT_LABEL, "Error:"]) expect(rendered).not.toContain(leak);
	});
});

it.each([
	["PyO3 types", "PYO3_TYPES_PLAN.md"],
	["Auth storage plan", "AUTH_STORAGE_PLAN.md"],
	// Verbose fallback titles trim at a word boundary.
	["Split PyEnvironmentBackend request into PyO3 methods", "SPLIT_PYENVIRONMENTBACKEND_PLAN.md"],
	["  ", "PLAN.md"],
	["Plan", "PLAN.md"],
])("planSaveFileName(%p) is %p", (title, expected) => {
	expect(planSaveFileName(title)).toBe(expected);
});

afterAll(() => {
	resetSettingsForTest();
});
