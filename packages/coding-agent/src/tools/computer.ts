import { type Type, type } from "@oh-my-pi/omptype";
import type { AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import type { DesktopCapabilities } from "@oh-my-pi/pi-natives";
import { once } from "@oh-my-pi/pi-utils";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { callSessionTool } from "../eval/js/tool-bridge";
import type { EvalPreludeContext, HostEvalPreludeDefinition } from "../eval/preludes";
import computerUsePrompt from "../prompts/system/computer-use.md" with { type: "text" };
import { enforceInlineByteCap, saveOutputArtifact } from "./streaming-output";
import { assertActEnabled, describeActDecision, describeExpectVerdict, isActEnabled } from "./act/decide";
import { actInWindow, type ComputerCaller, expectInWindow, type WindowActOptions } from "./computer/act";
import { type ComputerCallStep, isReadOnlyComputerCall, renderComputerCall } from "./computer/call";
import {
	type ComputerScreenshot,
	type ComputerSessionSnapshot,
	modelChoosesTakeover,
	type RunErrorPayload,
	screenStateNotice,
	secureInputNotice,
	secureInputReminder,
} from "./computer/protocol";
import { type ComputerController, ComputerSupervisor } from "./computer/supervisor";
import { computerTurnInFlight, registerComputerController } from "./computer/owner-state";
import { cursorAppearance, cursorSlot } from "./cursor-appearance";
import type { ToolSession } from "./index";
import { renderFunctionRun, renderStatusCallChain } from "./run-code";
import { ToolError, throwIfAborted } from "./tool-errors";
import { clampTimeout } from "./tool-timeouts";
import {
	cfgAgentCursorStyle,
	cfgComputerAgentCursor,
	cfgComputerTakeover,
	cfgComputerDisplay,
	cfgComputerEnabled,
	cfgComputerMaxHeight,
	cfgComputerMaxWidth,
	cfgToolsMaxTimeout,
} from "./settings";

// Image transports that cannot preserve native screenshot detail resize frames
// without returning transformed dimensions. Keep their native coordinate frames
// below the empirically verified threshold so pointer actions match what the
// model sees. Claude paths predate the resolved transport capability and retain
// their established model-family fallback.
const COORDINATE_SAFE_MAX_CAPTURE_WIDTH = 1280;
const COORDINATE_SAFE_MAX_CAPTURE_HEIGHT = 896;

function usesCoordinateSafeImageSizing(model: Model | undefined): boolean {
	if (!model) return false;
	const compat = model.compat;
	return (
		(!!compat && "supportsImageDetailOriginal" in compat && compat.supportsImageDetailOriginal === false) ||
		model.identity.class === "anthropic" ||
		(model.requestModelId !== undefined &&
			classifyModel(model.provider, model.requestModelId, { lenient: true }).class === "anthropic")
	);
}

interface ComputerRunParams {
	action: "run";
	code?: string;
	fn?: string;
	args?: unknown[];
	read_only?: boolean;
	timeout?: number;
}

interface ComputerCallParams {
	action: "call";
	chain: ComputerCallStep[];
	timeout?: number;
}

interface ComputerActParams {
	action: "act";
	window: string | number;
	intent: string;
	type?: string;
	setValue?: string;
	threshold?: number;
	dry_run?: boolean;
	timeout?: number;
}

interface ComputerExpectParams {
	action: "expect";
	window: string | number;
	condition: string;
	threshold?: number;
	timeout?: number;
}

type ComputerParams =
	| ComputerRunParams
	| ComputerCallParams
	| ComputerActParams
	| ComputerExpectParams
	| { action: "capabilities" }
	| { action: "close" };
type ComputerParamsSchema = Type<ComputerParams>;

const getComputerParamsSchema: () => ComputerParamsSchema = once(() =>
	type({
		action: "'run'",
		"code?": type("string").describe(
			"JavaScript executed in the persistent computer session; top-level await allowed; `desktop`, `wait`, `assert` in scope",
		),
		"fn?": type("string").describe("serialized function receiving the computer run scope and positional args"),
		"args?": type("unknown[]").describe("positional function arguments"),
		"read_only?": type("boolean").describe(
			"true = desktop inspection only: screenshots and ax reads allowed, desktop input/mutation blocked",
		),
		"timeout?": type("number").describe("run budget in seconds"),
		"+": "reject",
	})
		.or({
			action: "'call'",
			chain: type({ method: "string", args: "unknown[]" })
				.array()
				.describe("desktop helper invocation with at most one window/element handle hop"),
			"timeout?": type("number").describe("run budget in seconds"),
			"+": "reject",
		})
		.or({
			action: "'act'",
			window: type("string | number").describe("window id the intent acts in"),
			intent: type("string > 0").describe("the element to act on, in words"),
			"type?": type("string").describe("type this text into the element instead of pressing it"),
			"setValue?": type("string").describe("set the element's value instead of pressing it"),
			"threshold?": type("0 < number <= 1").describe("confidence needed"),
			"dry_run?": type("boolean").describe("pick without acting"),
			"timeout?": type("number").describe("budget in seconds"),
			"+": "reject",
		})
		.or({
			action: "'expect'",
			window: type("string | number").describe("window id to check"),
			condition: type("string > 0").describe("what the window should show, in words"),
			"threshold?": type("0 < number <= 1").describe("probability needed"),
			"timeout?": type("number").describe("budget in seconds"),
			"+": "reject",
		})
		.or({ action: "'capabilities'", "+": "reject" })
		.or({ action: "'close'", "+": "reject" }),
);

interface ComputerPreludeDetails extends Partial<
	Pick<DesktopCapabilities, "backend" | "capturePermission" | "inputPermission" | "axPermission">
> {
	code?: string;
	readOnly?: boolean;
	screenshots: ComputerScreenshot[];
	error?: RunErrorPayload;
	value?: unknown;
}

/** Secure-input state as the session's last unlocked run with capabilities reported it. */
interface SecureInputShown {
	held: boolean;
	/** The holder macOS named then. */
	app: string | undefined;
}

/** Creates the session-scoped controller used by the computer prelude. */
export type ComputerControllerFactory = (session: ToolSession) => ComputerController;

/** Capability inspection, explicitly read-only runs, and inspection-only direct calls use read approval. */
export function computerApproval(args: unknown): ToolApprovalDecision {
	if (args === null || typeof args !== "object" || Array.isArray(args) || !("action" in args)) return "exec";
	if (args.action === "capabilities") return "read";
	if (args.action === "call") {
		// Malformed chains fall to exec here and fail schema validation at invoke time.
		try {
			return "chain" in args && Array.isArray(args.chain) && isReadOnlyComputerCall(args.chain) ? "read" : "exec";
		} catch {
			return "exec";
		}
	}
	if (args.action === "expect") return "read";
	if (args.action === "act") return "dry_run" in args && args.dry_run === true ? "read" : "exec";
	return args.action === "run" && "read_only" in args && args.read_only === true ? "read" : "exec";
}

/**
 * Computer prompts rendered per `computer.takeover` mode and act setting; `ompTakeover` says whether omp (under
 * `foreground` and `always`) rather than the model decides takeover. Each template renders once per combination.
 */
const computerPromptRenders = new Map<string, (string | undefined)[]>();
const COMPUTER_TAKEOVER_MODES: readonly ComputerSessionSnapshot["takeover"][] = [
	"fallback",
	"foreground",
	"always",
	"refuse",
];

function renderComputerPrompt(template: string, mode: ComputerSessionSnapshot["takeover"], act: boolean): string {
	const ompTakeover = !modelChoosesTakeover(mode);
	let renders = computerPromptRenders.get(template);
	if (!renders) computerPromptRenders.set(template, (renders = []));
	const slot = COMPUTER_TAKEOVER_MODES.indexOf(mode) * 2 + (act ? 1 : 0);
	return (renders[slot] ??= prompt.render(template, { ompTakeover, takeover: mode, act }));
}

/** Create the enabled-only computer host prelude for one tool session. */
export function createComputerPrelude(
	session: ToolSession,
	createController: ComputerControllerFactory = currentSession =>
		new ComputerSupervisor(currentSession, undefined, undefined, callSessionTool),
): HostEvalPreludeDefinition {
	const controller = createController(session);
	const secureInputShown: SecureInputShown = { held: false, app: undefined };
	const unregisterOwner = registerComputerController(session.getEvalKernelOwnerId?.() ?? undefined, controller);
	// Eval-first-use boundary: source/declaration assets stay unloaded until a
	// JavaScript or Python kernel actually asks for its enabled preludes.
	const { computerPreludeAssets } = require("./computer/prelude-definition");
	session.registerDisposeCallback?.(() => {
		unregisterOwner();
		void controller.close();
	});

	return {
		name: "computer",
		// Read when the prompt is built, so a changed computer.takeover re-announces the prelude with the new text.
		get documentation() {
			return renderComputerPrompt(
				computerPreludeAssets.documentation,
				cfgComputerTakeover.get(session.settings),
				isActEnabled(session),
			);
		},
		get firstCallDocumentation() {
			return renderComputerPrompt(
				computerPreludeAssets.firstCallDocumentation,
				cfgComputerTakeover.get(session.settings),
				isActEnabled(session),
			);
		},
		javascript: computerPreludeAssets.javascript,
		python: computerPreludeAssets.python,
		exports: ["computer"],
		get guidance() {
			return renderComputerPrompt(
				computerUsePrompt,
				cfgComputerTakeover.get(session.settings),
				isActEnabled(session),
			);
		},
		approval: computerApproval,
		// Computer use drives the user's desktop from omp, outside the sandbox, whatever the action.
		sandboxSubjects: () => [{ kind: "exec", target: "computer" }],
		enabled: () => cfgComputerEnabled.get(session.settings) === true,
		invoke: async (parameters, context) => {
			const parsed = getComputerParamsSchema()(parameters);
			if (parsed instanceof type.errors) {
				throw new ToolError(`computer received invalid arguments: ${parsed.summary}`);
			}
			return await invokeComputer(session, controller, secureInputShown, parsed, context);
		},
		status: describeComputerCall,
	};
}

/** Status-tree line for a completed computer call: `desktop.window(3).focus()`, `run(fn)`, `close`. */
function describeComputerCall(parameters: unknown): string | undefined {
	const parsed = getComputerParamsSchema()(parameters);
	if (parsed instanceof type.errors) return undefined;
	switch (parsed.action) {
		case "call":
			return `desktop.${renderStatusCallChain(parsed.chain, step => {
				if (step.method === "paste") return 1; // options include the exact paste contents
				return step.method === "type" || step.method === "setValue" || step.method === "clipboard.write"
					? 0
					: undefined;
			})}`;
		case "run":
			return `run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
		case "act":
			return `desktop.window(${JSON.stringify(parsed.window)}).act(${JSON.stringify(parsed.intent)})`;
		case "expect":
			return `desktop.window(${JSON.stringify(parsed.window)}).expect(${JSON.stringify(parsed.condition)})`;
		case "capabilities":
		case "close":
			return parsed.action;
	}
}

async function invokeComputer(
	session: ToolSession,
	controller: ComputerController,
	secureInputShown: SecureInputShown,
	params: ComputerParams,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	throwIfAborted(context.signal);

	switch (params.action) {
		case "run":
		case "call":
			return await runComputer(session, controller, secureInputShown, params, context);
		case "act": {
			assertActEnabled(session, "win.act");
			const options: WindowActOptions = { dryRun: params.dry_run === true };
			if (params.type !== undefined) options.type = params.type;
			if (params.setValue !== undefined) options.setValue = params.setValue;
			if (params.threshold !== undefined) options.threshold = params.threshold;
			const call = computerCaller(session, controller, params.timeout, context);
			const decision = await actInWindow(session, call, params.window, params.intent, options, context.signal);
			return {
				content: [{ type: "text", text: describeActDecision(params.intent, decision) }],
				details: { screenshots: [], value: decision } satisfies ComputerPreludeDetails,
			};
		}
		case "expect": {
			assertActEnabled(session, "win.expect");
			const call = computerCaller(session, controller, params.timeout, context);
			const verdict = await expectInWindow(
				session,
				call,
				params.window,
				params.condition,
				params.threshold === undefined ? {} : { threshold: params.threshold },
				context.signal,
			);
			return {
				content: [{ type: "text", text: describeExpectVerdict(params.condition, verdict) }],
				details: { screenshots: [], value: verdict.pass } satisfies ComputerPreludeDetails,
			};
		}
		case "capabilities": {
			const capabilities = await controller.capabilities(
				buildComputerSnapshot(session, controller, true),
				context.signal,
			);
			throwIfAborted(context.signal);
			return { content: [], details: capabilities };
		}
		case "close":
			await controller.reset();
			throwIfAborted(context.signal);
			return { content: [{ type: "text", text: "Closed computer session" }] };
	}
}

/**
 * Direct-call runner for the calls one act helper makes, sharing one budget. Each call runs read-only when it
 * only inspects, like a cell's direct call.
 * @throws the call's own error, by name and message, when it fails.
 */
function computerCaller(
	session: ToolSession,
	controller: ComputerController,
	timeout: number | undefined,
	context: EvalPreludeContext,
): ComputerCaller {
	const budgetMs = clampTimeout("computer", timeout, cfgToolsMaxTimeout.get(session.settings)) * 1000;
	const deadline = Date.now() + budgetMs;
	return async request => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new ToolError(`Computer act helper timed out after ${budgetMs}ms`);
		const direct = Array.isArray(request);
		const snapshot = buildComputerSnapshot(session, controller, !direct || isReadOnlyComputerCall(request));
		const code = direct
			? renderComputerCall(request)
			: renderFunctionRun(
					`async ({ desktop }, id) => {
						const tree = await desktop.windowAccess(String(id)).ax();
						const { app, title, bounds } = await desktop.window(id);
						return { tree, app, title, bounds };
					}`,
					["desktop"],
					[request.readActTarget],
				);
		const run = await controller.run(code, remaining, snapshot, context.signal, context.context);
		throwIfAborted(context.signal);
		if (run.error) throw new ToolError(`${run.error.name}: ${run.error.message}`);
		return run.returnValue;
	};
}

/** Names a `computer.run(fn)` function receives; `computer` is the run's `desktop` under the name models also write. */
const COMPUTER_RUN_SCOPE: readonly string[] = ["desktop", "computer", "wait", "assert"];

function resolveComputerRunCode(params: ComputerRunParams | ComputerCallParams): string {
	if (params.action === "call") return renderComputerCall(params.chain);
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	if (!code === !fn) throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	return fn ? renderFunctionRun(fn, COMPUTER_RUN_SCOPE, params.args ?? []) : code!;
}

/** Freezes the current session settings into the snapshot every worker command carries. */
function buildComputerSnapshot(
	session: ToolSession,
	controller: ComputerController,
	readOnly: boolean,
): ComputerSessionSnapshot {
	const coordinateSafe = usesCoordinateSafeImageSizing(session.getActiveModel?.());
	const cap = (configured: number, safe: number) => (coordinateSafe ? Math.min(configured, safe) : configured);
	const agentId = session.getAgentId?.() ?? undefined;
	const agentCursor = controller.activeAgentCursor ?? cfgComputerAgentCursor.get(session.settings);
	return {
		cwd: session.cwd,
		sessionId: session.getEvalSessionId?.() ?? session.getSessionId?.() ?? "computer",
		agentId,
		captureMaxWidth: cap(cfgComputerMaxWidth.get(session.settings), COORDINATE_SAFE_MAX_CAPTURE_WIDTH),
		captureMaxHeight: cap(cfgComputerMaxHeight.get(session.settings), COORDINATE_SAFE_MAX_CAPTURE_HEIGHT),
		display: cfgComputerDisplay.get(session.settings),
		agentCursor,
		// Resolving an agent's palette assigns its slot. Inspections don't need one.
		cursorAppearance:
			agentCursor && !readOnly
				? cursorAppearance(cursorSlot(agentId), cfgAgentCursorStyle.get(session.settings) === "umbra")
				: undefined,
		readOnly,
		takeover: cfgComputerTakeover.get(session.settings),
		displayTurn: computerTurnInFlight(session.getEvalKernelOwnerId?.() ?? undefined),
	};
}

async function runComputer(
	session: ToolSession,
	controller: ComputerController,
	secureInputShown: SecureInputShown,
	params: ComputerRunParams | ComputerCallParams,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	const signal = context.signal;
	const code = resolveComputerRunCode(params);
	// Direct inspection calls run read-only so the desktop guard backs the read approval tier.
	const readOnly = params.action === "call" ? isReadOnlyComputerCall(params.chain) : (params.read_only ?? false);
	const timeoutSeconds = clampTimeout("computer", params.timeout, cfgToolsMaxTimeout.get(session.settings));
	const snapshot = buildComputerSnapshot(session, controller, readOnly);
	const run = await controller.run(code, timeoutSeconds * 1000, snapshot, signal, context.context);
	throwIfAborted(signal);

	const details: ComputerPreludeDetails = {
		// Executable direct-call code includes the reviewed paste contents; keep it out of result details as well as status.
		code:
			params.action === "call" && params.chain.some(step => step.method === "paste")
				? `desktop.${renderStatusCallChain(params.chain, step => (step.method === "paste" ? 1 : undefined))}`
				: code,
		readOnly: snapshot.readOnly,
		screenshots: run.screenshots,
		error: run.error,
	};
	if (run.returnValue !== undefined) details.value = run.returnValue;
	const capabilities = run.capabilities;
	if (capabilities) {
		details.backend = capabilities.backend;
		details.capturePermission = capabilities.capturePermission;
		details.inputPermission = capabilities.inputPermission;
		details.axPermission = capabilities.axPermission;
	}

	const text = run.displays
		.filter((content): content is { type: "text"; text: string } => content.type === "text")
		.map(content => content.text)
		.join("\n");
	const cappedText = await enforceInlineByteCap(text, {
		saveArtifact: full => saveOutputArtifact(session, full),
	});
	const content: AgentToolResult<ComputerPreludeDetails>["content"] = [];
	for (const text of [
		screenStateNotice(capabilities),
		secureInputNoteForRun(secureInputShown, capabilities),
		cappedText,
	]) {
		if (text) content.push({ type: "text", text });
	}
	for (const image of run.displays) {
		if (image.type === "image") content.push({ ...image, detail: "original" });
	}
	if (run.error) content.push({ type: "text", text: `${run.error.name}: ${run.error.message}` });
	return { content, details, ...(run.error ? { isError: true } : {}) };
}

/**
 * The secure-input text for a run: the full note when secure input turned on or its reported holder changed since
 * the last unlocked run with capabilities, else one line that stands on its own, so a model whose context lost the
 * note (compaction, pruning, `/clear`, a resumed session) still reads what holds. A run without capabilities, or one
 * that ended locked (the lock note already says keys fail), leaves the record as it was.
 */
function secureInputNoteForRun(
	shown: SecureInputShown,
	capabilities: DesktopCapabilities | undefined,
): string | undefined {
	if (!capabilities || capabilities.screenLocked) return undefined;
	const repeat = capabilities.secureInput && shown.held && capabilities.secureInputApp === shown.app;
	shown.held = capabilities.secureInput;
	shown.app = capabilities.secureInputApp;
	return repeat ? secureInputReminder(capabilities) : secureInputNotice(capabilities);
}
