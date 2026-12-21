import type * as BabelParser from "@babel/parser";
import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { type EvalCompletionHandleResult, getCompletionHandle } from "../completion-bridge";

export type SpeculationLanguage = "js" | "py";

/**
 * The only speculated bridge tool: stateless, so an unclaimed launch wastes only tokens.
 * Never add `agent()` or a writing tool; they mutate the repo on untaken branches.
 */
export const SPECULATED_BRIDGE_TOOL = "__completion__";

/** A streamed eval cell worth scanning. */
export interface StreamedEvalCell {
	code: string;
	language: SpeculationLanguage;
}

type AuthorizeEvalSpeculation = (
	toolCall: ToolCall,
	args: Readonly<Record<string, unknown>>,
) => boolean | Promise<boolean>;

/** A source prefix cannot rule out a binding that appears later in the cell. */
export function streamedEvalCell(
	event: AgentEvent,
	authorize?: AuthorizeEvalSpeculation,
): StreamedEvalCell | undefined | Promise<StreamedEvalCell | undefined> {
	if (event.type !== "message_update" || event.message.role !== "assistant") return undefined;
	const assistantEvent = event.assistantMessageEvent;
	if (assistantEvent.type !== "toolcall_delta" && assistantEvent.type !== "toolcall_end") return undefined;
	const contentIndex = assistantEvent.contentIndex ?? 0;
	const content = event.message.content;
	if (!Array.isArray(content) || contentIndex < 0 || contentIndex >= content.length) return undefined;
	const toolCall = content[contentIndex] as ToolCall;
	if (toolCall?.name !== "eval") return undefined;
	let args: unknown = toolCall.arguments;
	if (assistantEvent.type === "toolcall_delta") {
		const raw = getStreamingPartialJson(toolCall)?.trimEnd();
		if (!raw?.endsWith("}")) return undefined;
		try {
			args = JSON.parse(raw);
		} catch {
			return undefined;
		}
	}
	if (!isRecord(args) || args.language !== "js" || typeof args.code !== "string") return undefined;
	const cell: StreamedEvalCell = { code: args.code, language: args.language };
	if (!authorize) return cell;
	const allowed = authorize(toolCall, args);
	if (typeof allowed === "boolean") return allowed ? cell : undefined;
	return allowed.then(ok => (ok ? cell : undefined));
}

/** A complete, fully-literal bridge call recovered from partial cell source. */
export interface SpeculatableCall {
	/** Bridge tool name as the prelude would send it. */
	name: string;
	/** Bridge args as the prelude would send them. */
	args: Record<string, unknown>;
}

/**
 * Stable identity for a speculated call. Equal-argument call sites share a key and the
 * store separates them by occurrence, so one result never satisfies two calls.
 */
export function speculationKey(name: string, args: Record<string, unknown>): string {
	const keys = Object.keys(args).sort();
	const parts = keys.map(key => `${key}=${JSON.stringify(args[key])}`);
	return `${name}\u0000${parts.join("\u0000")}`;
}

let babelParser: typeof BabelParser | undefined;

/** Scan a complete JS cell. Any other use of the helper name makes its binding ambiguous. */
export function findSpeculatableCalls(code: string, language: SpeculationLanguage): SpeculatableCall[] {
	if (language !== "js" || !code.includes("completion")) return [];
	const found: SpeculatableCall[] = [];
	function visit(value: unknown): boolean {
		if (Array.isArray(value)) return value.every(visit);
		if (!isRecord(value) || typeof value.type !== "string") return true;
		if (value.type === "Identifier") {
			return value.name !== "completion" && value.name !== "eval" && value.name !== "globalThis";
		}
		if (value.type === "ThisExpression" || value.type === "WithStatement") return false;
		if (
			value.type === "CallExpression" &&
			isRecord(value.callee) &&
			value.callee.type === "Identifier" &&
			value.callee.name === "completion" &&
			Array.isArray(value.arguments)
		) {
			const [arg] = value.arguments;
			if (value.arguments.length === 1 && isRecord(arg)) {
				const prompt = arg.type === "StringLiteral" ? arg.value : literalTemplateValue(arg);
				if (
					typeof prompt === "string" &&
					prompt &&
					!code.slice(Number(arg.start), Number(arg.end)).includes("\\")
				) {
					found.push({ name: SPECULATED_BRIDGE_TOOL, args: { prompt } });
				}
			}
			return value.arguments.every(visit);
		}
		for (const key in value) {
			if (!visit(value[key])) return false;
		}
		return true;
	}
	try {
		const { parse } = (babelParser ??= require("@babel/parser") as typeof BabelParser);
		const { program } = parse(code, {
			sourceType: "module",
			allowReturnOutsideFunction: true,
			attachComment: false,
		});
		return visit(program) ? found : [];
	} catch {
		return [];
	}
}

function literalTemplateValue(arg: Record<string, unknown>): unknown {
	if (arg.type !== "TemplateLiteral" || !Array.isArray(arg.quasis) || arg.quasis.length !== 1) return undefined;
	const [quasi] = arg.quasis;
	return isRecord(quasi) && isRecord(quasi.value) ? quasi.value.cooked : undefined;
}

export type SpeculationRunner = (
	name: string,
	args: Record<string, unknown>,
	signal: AbortSignal,
) => Promise<EvalCompletionHandleResult>;

/** Outcome of claiming a speculation. `ok: false` means the caller must run the call itself. */
export type SpeculationClaim = { ok: true; value: EvalCompletionHandleResult } | { ok: false };

/** Launch/settle times for one speculation, created before the run so callbacks can close over it. */
interface SpeculationTiming {
	launchedAt: number;
	settledAt?: number;
}

interface SpeculationEntry {
	promise: Promise<SpeculationClaim>;
	controller: AbortController;
	claimed: boolean;
	timing: SpeculationTiming;
}

export interface EvalSpeculationOptions {
	run: SpeculationRunner;
	isEnabled: () => boolean;
	/** Ceiling on launches per turn. Speculation is billable, so this is not optional. */
	maxPerTurn: () => number;
}

/** Per-session store of in-flight speculations. Lifetime is one turn; {@link reset} aborts unclaimed ones. */
export class EvalSpeculationStore {
	readonly #run: SpeculationRunner;
	readonly #isEnabled: () => boolean;
	readonly #maxPerTurn: () => number;
	#entries = new Map<string, SpeculationEntry[]>();
	#launched = 0;
	#approvalEpoch = 0;

	constructor(options: EvalSpeculationOptions) {
		this.#run = options.run;
		this.#isEnabled = options.isEnabled;
		this.#maxPerTurn = options.maxPerTurn;
	}

	/** Launches so far this turn, for tests and diagnostics. */
	get launched(): number {
		return this.#launched;
	}

	observeEvent(event: AgentEvent, authorize: AuthorizeEvalSpeculation): void {
		if (!this.#isEnabled() || this.#launched >= this.#maxPerTurn()) return;
		const epoch = this.#approvalEpoch;
		const cell = streamedEvalCell(event, authorize);
		if (cell instanceof Promise) {
			void cell.then(
				approved => {
					if (approved && this.#approvalEpoch === epoch) this.observe(approved.code, approved.language);
				},
				() => logger.debug("Skipping eval speculation after approval failed"),
			);
		} else if (cell) {
			this.observe(cell.code, cell.language);
		}
	}

	/**
	 * Launch calls from a complete cell. The final delta and the end event can both contain it.
	 * Skip a key already launched as often as it appears in the source.
	 */
	observe(code: string, language: SpeculationLanguage): void {
		if (!this.#isEnabled()) return;
		const seen = new Map<string, number>();
		for (const call of findSpeculatableCalls(code, language)) {
			const key = speculationKey(call.name, call.args);
			const occurrence = (seen.get(key) ?? 0) + 1;
			seen.set(key, occurrence);
			if ((this.#entries.get(key)?.length ?? 0) >= occurrence) continue;
			if (this.#launched >= this.#maxPerTurn()) return;
			this.#launch(key, call);
		}
	}

	#launch(key: string, call: SpeculatableCall): void {
		const controller = new AbortController();
		const timing: SpeculationTiming = { launchedAt: performance.now() };
		const promise = this.#run(call.name, call.args, controller.signal)
			.then(async handle => {
				const entry = getCompletionHandle(handle.id);
				if (!entry) throw new Error("Speculative completion handle was not retained");
				await entry.promise;
				if (!entry.result) throw new Error(entry.error ?? "Speculative completion did not produce a result");
				return handle;
			})
			.then(
				(value): SpeculationClaim => {
					timing.settledAt = performance.now();
					return { ok: true, value };
				},
				(error): SpeculationClaim => {
					// A speculation must never become the cell's failure; the caller runs the real call.
					timing.settledAt = performance.now();
					logger.debug("eval speculation failed, falling back", { tool: call.name, error: String(error) });
					return { ok: false };
				},
			);
		const list = this.#entries.get(key);
		const entry: SpeculationEntry = { promise, controller, claimed: false, timing };
		if (list) list.push(entry);
		else this.#entries.set(key, [entry]);
		this.#launched++;
		// Detects a broken streaming hook or an uninjected store. Prompt text omitted.
		logger.debug("eval speculation launched", { tool: call.name, launched: this.#launched });
	}

	/**
	 * Claim a parked result, or `undefined` when none matches. Each entry is claimable
	 * once: completions are non-deterministic, so two call sites must not share a result.
	 */
	claim(name: string, args: Record<string, unknown>): Promise<SpeculationClaim> | undefined {
		// Once the real call starts, a late approval would bill it twice.
		this.#approvalEpoch++;
		if (!this.#isEnabled()) return undefined;
		const entry = this.#entries.get(speculationKey(name, args))?.find(candidate => !candidate.claimed);
		if (!entry) return undefined;
		entry.claimed = true;
		const claimedAt = performance.now();
		// Log after settlement so claims that were still in flight are measured too.
		void entry.promise.then(result => {
			const settledAt = entry.timing.settledAt ?? performance.now();
			const resolveMs = Math.round(settledAt - entry.timing.launchedAt);
			const claimWaitMs = Math.round(Math.max(0, settledAt - claimedAt));
			logger.debug("eval speculation claimed", {
				tool: name,
				ok: result.ok,
				leadMs: Math.round(claimedAt - entry.timing.launchedAt),
				resolveMs,
				claimWaitMs,
				savedMs: result.ok ? resolveMs - claimWaitMs : 0,
				addedWaitMs: result.ok ? 0 : claimWaitMs,
			});
		});
		return entry.promise;
	}

	/** Abort every unclaimed speculation and drop the turn's state. */
	reset(): void {
		this.#approvalEpoch++;
		let aborted = 0;
		for (const list of this.#entries.values()) {
			for (const entry of list) {
				if (entry.claimed) continue;
				entry.controller.abort();
				aborted++;
			}
		}
		// Unclaimed launches are the cost of being wrong. Surfacing the count makes
		// the speculation ceiling tunable against real waste instead of guesswork.
		if (aborted > 0) logger.debug("eval speculations abandoned unclaimed", { aborted });
		this.#entries = new Map();
		this.#launched = 0;
	}
}

/**
 * Store lookup keyed by the `ToolSession` a speculation dispatches through. A side
 * table, not a `ToolSession` member, to keep that shared interface unwidened.
 */
const STORES_BY_SESSION = new WeakMap<object, EvalSpeculationStore>();

/** Bind a store to the tool session its speculations dispatch through. */
export function registerEvalSpeculation(session: object, store: EvalSpeculationStore): void {
	STORES_BY_SESSION.set(session, store);
}

/** The store bound to this tool session, if speculation is wired for it. */
export function evalSpeculationFor(session: object): EvalSpeculationStore | undefined {
	return STORES_BY_SESSION.get(session);
}
