/**
 * Result submission tool for subagent output.
 *
 * Subagents can call this tool incrementally or terminally depending on `type`.
 */
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { TSchema } from "@oh-my-pi/pi-ai/types";
import {
	dereferenceJsonSchema,
	isValidJsonSchema,
	type JsonSchemaValidationResult,
	sanitizeSchemaForStrictMode,
	tryEnforceStrictSchema,
} from "@oh-my-pi/pi-ai/utils/schema";
import {
	errorMessage as getErrorMessage,
	isRecord,
	jsonContainerEnd,
	prompt,
	tryParseJson,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import yieldDescription from "../prompts/tools/yield.md" with { type: "text" };
import yieldDataErrorConflictMessage from "../prompts/tools/yield-data-error-conflict.md" with { type: "text" };
import yieldMalformedJsonHint from "../prompts/tools/yield-malformed-json-hint.md" with { type: "text" };
import yieldSchemaOverriddenReply from "../prompts/tools/yield-schema-overridden.md" with { type: "text" };
import yieldSchemaRetryHint from "../prompts/tools/yield-schema-retry-hint.md" with { type: "text" };
import { isLocalAgentSession } from "../session/agent-session-handle";
import { subprocessToolRegistry } from "../task/subprocess-tool-registry";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { YieldItem } from "../task/task-details";
import { endsRunOnYield, isYieldType, yieldItem } from "../task/yield-sections";
import type { ToolSession } from ".";
import { earlierCalls, everyCall } from "./earlier-calls";
import { buildOutputValidator, formatAllValidationIssues } from "./output-schema-validator";

const YIELD_FORMAT_HINT = 'Submit success as {"data":<your output>} or failure as {"error":"message"}.';

export interface YieldDetails {
	/** Successful result payload; omitted when a terminal `type` finalizes the submitted sections. */
	data?: unknown;
	status: "success" | "aborted";
	error?: string;
	/** Optional result section/classification supplied by the yield caller. */
	type?: string | string[];
	/** True when this incremental workpool yield completed every item in the active batch. */
	complete?: boolean;
	/**
	 * True when a forced-final workpool yield was accepted but the pool is not complete: the run stays open
	 * until every key is submitted, so the remaining keys can arrive in this message or in later ones.
	 */
	batchOpen?: boolean;
	/**
	 * Set when the yield tool exhausted its in-tool schema-retry budget
	 * (MAX_SCHEMA_RETRIES) and accepted the data anyway. Surfaced so the
	 * executor's post-mortem finalizer can honor the override instead of
	 * re-rejecting the same payload with `schema_violation` — keeping the
	 * subagent's acceptance and the parent's view of the result in lockstep.
	 */
	schemaOverridden?: boolean;
}

function formatSchema(schema: unknown): string {
	if (schema === undefined) return "No schema provided.";
	if (typeof schema === "string") return schema;
	try {
		return JSON.stringify(schema, null, 2);
	} catch {
		return "[unserializable schema]";
	}
}

function looseRecordSchema(description: string): Record<string, unknown> {
	return {
		type: "object",
		additionalProperties: true,
		description,
	};
}

function hasUnresolvedRefs(schema: unknown): boolean {
	if (schema == null) return false;
	if (Array.isArray(schema)) {
		for (const item of schema) {
			if (hasUnresolvedRefs(item)) return true;
		}
		return false;
	}
	if (typeof schema !== "object") return false;
	const record = schema as Record<string, unknown>;
	if (typeof record.$ref === "string") return true;
	for (const key in record) {
		if (key === "const" || key === "default" || key === "enum" || key === "examples") continue;
		if (hasUnresolvedRefs(record[key])) return true;
	}
	return false;
}

const yieldTypeSchema: Record<string, unknown> = {
	anyOf: [
		{ type: "string" },
		{
			type: "array",
			minItems: 1,
			items: { type: "string" },
		},
	],
	description:
		"Optional result type. A non-empty string array labels an incremental section; a string is terminal and, without data, finalizes the submitted sections.",
};

function parseYieldType(value: unknown): string | string[] | undefined {
	// Strict-mode providers (OpenAI/Codex) make the optional `type` property
	// required+nullable, so an untyped final yield arrives as `type: null`.
	if (value === undefined || value === null) return undefined;
	if (isYieldType(value)) return value;
	throw new Error("type must be a string or non-empty array of strings");
}
/** Parse any JSON-encoded string value (`"correct"`, `42`, `{"n":4}` …).
 * Returns a `{parsed:true,value}` sentinel — never `undefined`-as-failure —
 * so decoded `null`/`false` stay distinguishable from a parse error.
 * Runs only after raw validation already failed, and the caller adopts the
 * value only if it revalidates. */
function parseJsonEncodedValue(value: string): { parsed: true; value: unknown } | { parsed: false; error: unknown } {
	try {
		return { parsed: true, value: JSON.parse(value) };
	} catch (error) {
		return { parsed: false, error };
	}
}

function renderMalformedJsonHint(value: string, error: unknown, expectedTypes: readonly string[] | undefined): string {
	const start = value.search(/\S/);
	const first = value[start];
	if (first !== "{" && first !== "[") return "";

	const end = jsonContainerEnd(value, start);
	let trailingPreview: string | undefined;
	// Parse the balanced prefix only to report what trails it; never adopt it as the payload.
	if (end !== -1 && end < value.length && tryParseJson(value.slice(0, end)) !== null) {
		const previewEnd = end + 32;
		trailingPreview = `${JSON.stringify(value.slice(end, previewEnd))}${previewEnd < value.length ? "…" : ""}`;
	}
	const shape = first === "{" ? "object" : "array";
	const expectedShape =
		expectedTypes && (expectedTypes.includes(shape) ? shape : shape === "object" ? "array" : "object");
	return prompt.render(yieldMalformedJsonHint, {
		expectedShape,
		trailingOffset: end,
		trailingPreview,
		parseError: trailingPreview === undefined ? getErrorMessage(error) : undefined,
	});
}

/**
 * Read the optional `error` argument, trimmed. Strict-mode providers (OpenAI/Codex) send
 * omitted optionals as `null`; non-strict OpenAI-compatible backends routinely fill the
 * optional string with `""` (or a filler such as `"unused"`) next to a valid `data`
 * payload. `null`, `undefined` and blank strings mean "no error". When `hasData` is true,
 * a known filler string (see {@link PLACEHOLDER_YIELD_ERRORS}) also means "no error"; any
 * other error next to `data` is returned so the caller rejects the conflict.
 *
 * Trimming changes two error-only yields on purpose: `{error:"  boom\n"}` now records
 * `"boom"`, and `{error:"   "}` without data is an empty result that counts toward the
 * empty-result retry budget (`#emptyResultFailures`) instead of aborting with an
 * all-whitespace reason.
 */
function parseYieldError(value: unknown, options: { hasData: boolean }): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw new Error("error must be a string");
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	if (options.hasData && isPlaceholderYieldError(trimmed)) return undefined;
	return trimmed;
}

/**
 * Render an incremental yield's `type: [...]` labels as a quoted, comma-separated list for
 * model-facing retry messages — keeps the failed section labelled even when the yield carried
 * multiple labels at once.
 */
function formatYieldLabels(labels: readonly string[]): string {
	if (labels.length === 0) return '""';
	return labels.map(label => `"${label}"`).join(", ");
}

/**
 * Filler strings that non-strict OpenAI-compatible backends put into the optional `error`
 * field when they have to fill every property next to a valid `data` payload. Consulted
 * only when `data` is present (see {@link parseYieldError}); an error-only yield keeps its
 * text as the failure reason. This is not a general error filter: do not grow it to hide
 * genuine failure messages.
 */
const PLACEHOLDER_YIELD_ERRORS = new Set([
	"ignore",
	"ignored",
	"n/a",
	"none",
	"not applicable",
	"null",
	"placeholder",
	"undefined",
	"unused",
]);

/** Whether an already-trimmed `error` string is one of {@link PLACEHOLDER_YIELD_ERRORS}. Only meaningful next to `data`. */
function isPlaceholderYieldError(value: string): boolean {
	return PLACEHOLDER_YIELD_ERRORS.has(value.toLowerCase());
}

function renderDataErrorConflictMessage(
	errorMessage: string,
	yieldType: string | string[] | undefined,
	workPoolKey?: number,
): string {
	return prompt.render(yieldDataErrorConflictMessage, {
		errorJson: JSON.stringify(errorMessage),
		failureJson: JSON.stringify(
			workPoolKey === undefined ? { error: errorMessage } : { key: workPoolKey, error: errorMessage },
		),
		typeJson: yieldType === undefined ? undefined : JSON.stringify(yieldType),
		isWorkPool: workPoolKey !== undefined,
		workPoolKey,
	});
}

/**
 * Expand a plain-object `data` schema into a strict union that ALSO accepts each
 * top-level section value (and array element) on its own. Agents that yield
 * incrementally (`type: ["findings"]`, `type: ["confidence"]`, …) submit one
 * section per call, so `data` is a single finding object or a lone verdict value
 * — never the full output object. Without this, strict-mode providers constrain
 * `data` to the whole schema and reject/—under constrained decoding—forbid the
 * partial. Every branch is a typed sub-schema, so strict representability holds;
 * the full-output object stays the first (terminal) branch. The assembled whole
 * is still validated against the full schema at finalization. Non-object / loose
 * schemas are returned unchanged.
 */
function withSectionVariants(dataSchema: Record<string, unknown>): Record<string, unknown> {
	if (dataSchema.type !== "object") return dataSchema;
	const props = dataSchema.properties;
	if (props === null || typeof props !== "object") return dataSchema;
	const propRecord = props as Record<string, unknown>;
	const { description, ...fullWithoutDescription } = dataSchema;
	const branches: unknown[] = [];
	const seen = new Set<string>();
	const add = (schema: unknown): void => {
		if (schema === null || typeof schema !== "object") return;
		const key = JSON.stringify(schema);
		if (seen.has(key)) return;
		seen.add(key);
		branches.push(schema);
	};
	add(fullWithoutDescription);
	for (const name in propRecord) {
		const prop = propRecord[name];
		add(prop);
		if (prop !== null && typeof prop === "object") {
			const propObj = prop as Record<string, unknown>;
			if (propObj.type === "array") add(propObj.items);
		}
	}
	if (branches.length <= 1) return dataSchema;
	return description !== undefined ? { description, anyOf: branches } : { anyOf: branches };
}

/**
 * A workpool worker's `yield` shape, for its whole life. Batch- and mode-independent on purpose: a
 * retained worker runs many batches and idles between them, and a schema that changed with either
 * rewrote the worker's whole conversation to its prompt cache. The batch message lists the valid
 * numbers; {@link resolveWorkPoolYieldItem} enforces them, and a yield outside a batch is refused.
 */
const WORK_POOL_YIELD_PARAMETERS: Record<string, unknown> = {
	type: "object",
	additionalProperties: false,
	description: "submit one workpool item outcome",
	properties: {
		key: {
			type: "integer",
			minimum: 1,
			description: "1-based number of an item in the current workpool batch",
		},
		data: { description: "Self-contained outcome and evidence for this item" },
		error: { type: "string", description: "Failure reason for this item" },
	},
	required: ["key"],
};

function resolveWorkPoolYieldItem(items: readonly WorkPoolYieldItem[], value: unknown): WorkPoolYieldItem {
	const item =
		typeof value === "number" && Number.isInteger(value)
			? items.find(candidate => candidate.index === value)
			: undefined;
	if (item) return item;
	throw new Error(`key must be one of: ${items.map(candidate => candidate.index).join(", ")}`);
}

/**
 * Reject root argument keys `parameters` does not declare, skipping `null` (strict-mode
 * filler). They are payload the model put beside `data`; dropping them would publish a
 * success that silently lost part of the result.
 *
 * @throws naming every unsupported field and the allowed ones, so the model can resubmit.
 */
function assertSupportedRootFields(parameters: TSchema, args: Record<string, unknown>): void {
	const declared = isRecord(parameters) && isRecord(parameters.properties) ? parameters.properties : {};
	const unsupported: string[] = [];
	for (const key in args) {
		if (args[key] != null && !Object.hasOwn(declared, key)) unsupported.push(key);
	}
	if (unsupported.length === 0) return;
	throw new Error(
		`yield arguments carry unsupported root field(s) ${formatYieldLabels(unsupported)}; nothing was submitted. ` +
			`Allowed root fields: ${formatYieldLabels(Object.keys(declared))}. Put the entire output inside \`data\`. ${YIELD_FORMAT_HINT}`,
	);
}

function buildYieldParameters(dataSchema: Record<string, unknown>): Record<string, unknown> {
	// `data` xor `error`, and "omitted data requires a `type`", are enforced in
	// `execute()` at runtime, NOT in this schema: a top-level combinator
	// (`allOf`/`anyOf`/`oneOf`/...) makes OpenAI/Codex Responses reject the whole
	// tool with `invalid_function_parameters`, so the parameters stay a plain
	// object with optional properties (strict enforcement makes them nullable).
	return {
		type: "object",
		additionalProperties: false,
		description: "submit data or error",
		properties: {
			type: yieldTypeSchema,
			data: dataSchema,
			error: { type: "string", description: "Failure reason; mutually exclusive with data" },
		},
		required: [],
	};
}

/**
 * Max consecutive schema-validation failures before the yield tool accepts non-conforming data.
 * In strict mode the data is recorded and the run fails with a schema violation at finalize;
 * otherwise validation is overridden. The override is a safety net for schemas the
 * JTD→JSON-Schema converter cannot fully express; it should not be reached during normal
 * model retries. Three matches the existing "3 reminders" pattern elsewhere in the agent
 * runtime.
 */
const MAX_SCHEMA_RETRIES = 3;

/**
 * Max consecutive untyped empty-result submissions before the yield tool fails
 * the child explicitly. Some weak tool callers can acknowledge the required
 * shape in prose while repeatedly sending `{}`; without a hard stop the parent
 * waits forever.
 */
const MAX_EMPTY_RESULT_RETRIES = 3;

export class YieldTool implements AgentTool<TSchema, YieldDetails> {
	readonly name = "yield";
	readonly approval = "read" as const;
	readonly label = "Submit Result";
	readonly intent = "omit" as const;
	lenientArgValidation = true;

	readonly #validate?: (value: unknown) => JsonSchemaValidationResult;
	readonly #validateSection?: ReadonlyMap<string, (value: unknown) => JsonSchemaValidationResult>;
	readonly #normalizeData?: (value: unknown) => unknown;
	readonly #normalizeSection?: (label: string, value: unknown) => unknown;
	#rejectUnknownSections = false;
	#knownSectionLabels: readonly string[] = [];
	#isKnownSection?: (label: string) => boolean;
	#schemaStrict = true;
	#schemaValidationFailures = 0;
	#emptyResultFailures = 0;
	#hasIncrementalSections = false;
	readonly #session: ToolSession;
	readonly #parameters: TSchema;
	/** A workpool worker: its `yield` is the pooled shape in and out of a batch (see {@link ToolSession.workPoolWorker}). */
	readonly #workPoolWorker: boolean;
	#workPoolBatchKey = "";
	/**
	 * Item id → id of the tool call whose accepted yield reserved it, or a private token once no
	 * call may release it any more (see {@link retireReservationOwners}). Cleared when the batch is replaced.
	 */
	readonly #workPoolReservations = new Map<string, string | symbol>();
	/**
	 * Calls holding a reservation whose final result has not landed, by call id: an extension's `tool_result`
	 * hook runs after this tool returns and can still turn the result into an error. Each settles once
	 * {@link settle} sees its final result, when its reservation is released, at the run boundary, or when
	 * the batch is replaced.
	 */
	readonly #unsettledCalls = new Map<string, PromiseWithResolvers<void>>();
	/**
	 * Calls that completed the pool and are waiting before they return. A later one waits for every earlier
	 * call of its message, so an earlier completing call must not wait for it in turn.
	 */
	readonly #waitingCompleters = new Set<string>();

	get strict(): boolean {
		return !this.#workPoolWorker && this.#schemaStrict;
	}

	get description(): string {
		return prompt.render(yieldDescription, {
			hasOutputSchema: this.#validate !== undefined,
			workPoolItems: this.#workPoolWorker,
		});
	}

	/** One schema in and out of pooled mode; the executor enforces which fields each mode takes. */
	get parameters(): TSchema {
		return this.#workPoolWorker ? WORK_POOL_YIELD_PARAMETERS : this.#parameters;
	}

	constructor(session: ToolSession) {
		let validate: ((value: unknown) => JsonSchemaValidationResult) | undefined;
		let normalizeData: ((value: unknown) => unknown) | undefined;
		let normalizeSection: ((label: string, value: unknown) => unknown) | undefined;
		let validateSection: ReadonlyMap<string, (value: unknown) => JsonSchemaValidationResult> | undefined;
		let rejectUnknownSections = false;
		let knownSectionLabels: readonly string[] = [];
		let isKnownSection: ((label: string) => boolean) | undefined;
		let parameters: TSchema;

		try {
			const {
				validator,
				jsonSchema: normalizedSchema,
				normalized,
				error: schemaError,
			} = buildOutputValidator(session.outputSchema);
			if (validator) {
				validate = value => validator.validate(value);
				validateSection = validator.validateSection;
				rejectUnknownSections = validator.rejectUnknownSections;
				knownSectionLabels = validator.knownSectionLabels;
				isKnownSection = label => validator.isKnownSection(label);
			}

			const schemaHint = formatSchema(normalizedSchema ?? session.outputSchema);
			const schemaDescription = schemaError
				? `Structured JSON output (output schema invalid; accepting unconstrained object): ${schemaError}`
				: `Structured output matching the schema:\n${schemaHint}`;
			let sanitizedSchema: Record<string, unknown> | undefined;
			if (!schemaError && normalizedSchema !== undefined) {
				const strictProbe = tryEnforceStrictSchema(normalizedSchema);
				if (strictProbe.strict) {
					if (validator) {
						normalizeData = value => validator.normalize(value);
						normalizeSection = (label, value) => validator.normalizeSection(label, value);
					}
					sanitizedSchema = sanitizeSchemaForStrictMode(normalizedSchema);
				} else {
					sanitizedSchema = normalizedSchema;
					this.#schemaStrict = false;
				}
			} else if (!schemaError && normalized === true) {
				sanitizedSchema = {};
				this.#schemaStrict = false;
			}

			let dataSchema: Record<string, unknown>;
			if (sanitizedSchema !== undefined) {
				const resolved = dereferenceJsonSchema({
					...sanitizedSchema,
					description: schemaDescription,
				}) as Record<string, unknown>;
				if (hasUnresolvedRefs(resolved)) {
					throw new Error("schema contains unresolved $ref after dereferencing");
				}
				dataSchema = withSectionVariants(resolved);
			} else {
				this.#schemaStrict = false;
				dataSchema = looseRecordSchema(
					schemaError ? schemaDescription : "Structured JSON output (no schema specified)",
				);
			}
			parameters = buildYieldParameters(dataSchema);
			JSON.stringify(parameters);
			if (!isValidJsonSchema(parameters)) throw new Error("yield parameters schema is invalid");
		} catch (err) {
			const errorMsg = err instanceof Error ? err.message : String(err);
			parameters = buildYieldParameters(
				looseRecordSchema(`Structured JSON output (schema processing failed: ${errorMsg})`),
			);
			validate = undefined;
			normalizeData = undefined;
			normalizeSection = undefined;
			this.#schemaStrict = false;
		}

		this.#session = session;
		this.#validate = validate;
		this.#normalizeData = normalizeData;
		this.#normalizeSection = normalizeSection;
		this.#validateSection = validateSection;
		this.#rejectUnknownSections = rejectUnknownSections;
		this.#knownSectionLabels = knownSectionLabels;
		this.#isKnownSection = isKnownSection;
		this.#parameters = parameters;
		this.#workPoolWorker = session.workPoolWorker === true;
	}

	/**
	 * Clear per-run accumulator state before a kept-alive session continues with a
	 * new monitored turn. The tool instance is stored once in the session's tool
	 * registry and reused across follow-up turns (`runSubagentFollowUpTurn`), so a
	 * prior run's incremental-section flag and retry counters would otherwise leak
	 * forward: a later data-less `{type:"result"}` would pass as finalizing the
	 * previous run's sections and fail this run post-mortem with no result.
	 * Workpool submission state resets separately via the batch key in
	 * {@link #workPoolItems}.
	 */
	resetTurnState(): void {
		this.#hasIncrementalSections = false;
		this.#schemaValidationFailures = 0;
		this.#emptyResultFailures = 0;
	}

	#workPoolItems(): readonly WorkPoolYieldItem[] {
		const items = this.#session.getWorkPoolYieldItems?.() ?? [];
		const key = items.map(item => `${item.index}:${item.id}`).join("\0");
		if (key !== this.#workPoolBatchKey) {
			this.#workPoolBatchKey = key;
			this.#workPoolReservations.clear();
			this.#settleAll();
		}
		return items;
	}

	async execute(
		toolCallId: string,
		params: unknown,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<YieldDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<YieldDetails>> {
		signal?.throwIfAborted();
		const result = this.#submit(toolCallId, params);
		const forcedFinal = this.#runEndsOnForcedYield();
		const forcedBatchYield = forcedFinal && this.#workPoolBatchKey !== "";
		// Under the forced last reminder a keyed yield ends the run only once the whole pool is in; the
		// model may send the keys in one message or one per message, depending on what its provider allows.
		if (forcedBatchYield && result.details.complete !== true) result.details.batchOpen = true;
		const { status, type } = result.details;
		if (endsRunOnYield(result.details, forcedFinal)) {
			// Returning this result can synchronously abort the batch in afterToolCall.
			const earlier = earlierCalls(context, signal, everyCall);
			// A completing call counted its siblings' reservations, but a sibling's `tool_result` hook may still
			// reject it after this call returns; the run would then end with that key missing.
			const settling = result.details.complete === true && this.#reportsFinalResults();
			if (earlier || settling) {
				const batch = this.#workPoolBatchKey;
				if (settling) this.#waitingCompleters.add(toolCallId);
				try {
					await earlier;
					if (settling) await this.#siblingsSettled(toolCallId, context, signal);
					signal?.throwIfAborted();
				} catch (error) {
					// The reserved item was never delivered; a kept-alive worker can retry it.
					this.releaseRejected(toolCallId);
					throw error;
				} finally {
					this.#waitingCompleters.delete(toolCallId);
				}
				// A sibling of the message may have been rejected after this one counted it (its reservation is
				// released then), or its key may now be held by a sibling still waiting to complete it: the pool
				// is not complete for this call.
				if (result.details.complete === true) {
					const items = this.#workPoolItems();
					// A replaced batch would read as "every key remaining"; its reservations are gone with it.
					const remaining =
						this.#workPoolBatchKey === batch
							? items.filter(item => !this.#countsTowardPool(item.id, toolCallId, settling))
							: [];
					if (remaining.length > 0) {
						result.details.complete = undefined;
						if (forcedBatchYield) result.details.batchOpen = true;
						const submitted = items.find(item => item.id === type?.[0]);
						result.content = [{ type: "text", text: remainingItemsText(submitted?.index, remaining) }];
					}
				}
			}
		}
		// A cancelled submission never breaks a streak of rejected attempts. An error
		// report or data-less finalize ends the empty streak, but did not validate data.
		this.#emptyResultFailures = 0;
		if (status === "success" && result.details.data !== undefined) this.#schemaValidationFailures = 0;
		if (status === "success" && Array.isArray(type)) this.#hasIncrementalSections = true;
		// A complete result supersedes the sections before it: a later data-less finalize needs sections sent after it.
		else if (status === "success" && !Array.isArray(type) && result.details.data !== undefined)
			this.#hasIncrementalSections = false;
		return result;
	}

	/**
	 * Drop the reservation a yield call holds, for a call whose final result is an error after the tool
	 * accepted it (an extension's `tool_result` hook can flip it) or that was aborted while waiting: the
	 * item was not delivered, so its key must be resendable and must not count toward the pool. The call is
	 * settled too, so a completing sibling waiting on it goes on. Only the call that owns a reservation
	 * releases it: a call the tool rejected owns nothing, and a repeated
	 * release, or one after a resend re-reserved the key under another call, finds no reservation of its
	 * own. A replaced batch has no reservations left. Reservations of an earlier run are retired at the run
	 * boundary, so a call that reuses such a run's id, even one rejected before `execute`, frees nothing.
	 */
	releaseRejected(toolCallId: string): void {
		for (const [itemId, owner] of this.#workPoolReservations) {
			if (owner === toolCallId) this.#workPoolReservations.delete(itemId);
		}
		this.#settleCall(toolCallId);
	}

	/**
	 * Record a yield call's final result, after every `tool_result` hook: an error releases its reservation
	 * (see {@link releaseRejected}), and either way a completing sibling waiting on the call goes on.
	 */
	settle(toolCallId: string, isError: boolean): void {
		if (isError) this.releaseRejected(toolCallId);
		else this.#settleCall(toolCallId);
	}

	#settleCall(toolCallId: string): void {
		this.#unsettledCalls.get(toolCallId)?.resolve();
		this.#unsettledCalls.delete(toolCallId);
	}

	#settleAll(): void {
		for (const pending of this.#unsettledCalls.values()) pending.resolve();
		this.#unsettledCalls.clear();
	}

	/**
	 * Only a local `AgentSession` reports final results ({@link settleYield}); elsewhere nothing would, so a
	 * completing call neither waits for its siblings nor discounts their reservations.
	 */
	#reportsFinalResults(): boolean {
		const owner = this.#session.getAgentSession?.();
		return owner !== undefined && isLocalAgentSession(owner);
	}

	/**
	 * Waits until every other call of this call's message that holds a reservation has its final result, except
	 * the ones also waiting to complete the pool. One wait is enough: earlier calls have settled before this
	 * one gets here, so a sibling that reserves during the wait is later in the message and took a key a
	 * rejection freed. The last such reservation saw every key reserved, so it is itself waiting to complete
	 * (behind this call): its key does not count, and the pool is not complete for this call.
	 */
	async #siblingsSettled(
		toolCallId: string,
		context: AgentToolContext | undefined,
		signal: AbortSignal | undefined,
	): Promise<void> {
		const pending = (context?.toolCall?.toolCalls ?? []).flatMap(call =>
			call.id === toolCallId || this.#waitingCompleters.has(call.id)
				? []
				: (this.#unsettledCalls.get(call.id)?.promise ?? []),
		);
		if (pending.length > 0) await untilAborted(signal, Promise.all(pending));
	}

	/**
	 * Whether `itemId` counts toward the pool for the completing call `toolCallId`. When siblings report their
	 * final results (`settling`), a key held by another call still waiting to complete does not count: that
	 * call settles the pool itself (ends the run, gives the key back, or finds a key free and keeps the run open).
	 */
	#countsTowardPool(itemId: string, toolCallId: string, settling: boolean): boolean {
		const owner = this.#workPoolReservations.get(itemId);
		if (owner === undefined) return false;
		return !settling || owner === toolCallId || typeof owner !== "string" || !this.#waitingCompleters.has(owner);
	}

	/**
	 * Re-key reservations to a private token, so no later call under the same id can release them: those of
	 * `toolCallId` once its result is final and accepted (a bridge can run one call twice), and all of them
	 * when a run starts, since provider call ids are unique within one run only while reservations outlive it.
	 */
	retireReservationOwners(toolCallId?: string): void {
		for (const [itemId, owner] of this.#workPoolReservations) {
			if (typeof owner === "string" && (toolCallId === undefined || owner === toolCallId))
				this.#workPoolReservations.set(itemId, Symbol(owner));
		}
		// A single call settled at its own end; its siblings may still be in their hooks.
		if (toolCallId === undefined) this.#settleAll();
	}

	/** True while the last reminder has pinned `toolChoice` to `yield`: a keyed workpool yield ends the run only when it completes the pool. */
	#runEndsOnForcedYield(): boolean {
		const owner = this.#session.getAgentSession?.();
		return owner !== undefined && isLocalAgentSession(owner) && owner.forcedFinalYield;
	}

	#submit(toolCallId: string, params: unknown): AgentToolResult<YieldDetails> & { details: YieldDetails } {
		if (!isRecord(params)) throw new Error("yield arguments must be an object");
		const raw = params;
		const workPoolItems = this.#workPoolItems();
		assertSupportedRootFields(this.parameters, raw);
		if (this.#workPoolWorker && workPoolItems.length === 0) {
			throw new Error(
				"No workpool batch is active, so there is no item to submit; nothing was submitted. Wait for the next batch message.",
			);
		}
		let workPoolItemId: string | undefined;
		let yieldType: string | string[] | undefined;
		// Strict-mode providers send omitted optionals as `null`; treat it as absent.
		let data: unknown = raw.data === null ? undefined : raw.data;
		const errorMessage = parseYieldError(raw.error, { hasData: data !== undefined });
		if (workPoolItems.length > 0) {
			const item = resolveWorkPoolYieldItem(workPoolItems, raw.key);
			workPoolItemId = item.id;
			const owner = this.#workPoolReservations.get(item.id);
			if (owner !== undefined) {
				// A bridge can run one call twice; while the first run is in its hook, the repeat's error must not release its key.
				if (owner === toolCallId) this.retireReservationOwners(toolCallId);
				throw new Error(`workpool item ${item.index} was already submitted`);
			}
			if (data !== undefined && errorMessage !== undefined) {
				throw new Error(renderDataErrorConflictMessage(errorMessage, undefined, item.index));
			}
			if ((data === undefined) === (errorMessage === undefined)) {
				throw new Error("workpool yield requires exactly one of data or error");
			}
			yieldType = [item.id];
		} else {
			yieldType = parseYieldType(raw.type);
			// `["result"]` means the finalize marker unless the schema has a `result` field.
			if (
				Array.isArray(yieldType) &&
				yieldType.length === 1 &&
				yieldType[0] === "result" &&
				!this.#knownSectionLabels.includes("result")
			) {
				yieldType = "result";
			}
		}
		// Incremental array-typed sections carry partial data (one finding, one
		// field) that cannot satisfy the full output schema; the assembled result
		// is validated as a whole at finalization (executor finalizeSubprocessOutput).
		const isIncremental = Array.isArray(yieldType) && yieldType.length > 0;

		if (errorMessage !== undefined && data !== undefined) {
			throw new Error(renderDataErrorConflictMessage(errorMessage, yieldType));
		}
		// A data-less yield carries a result only as a terminal `type` closing
		// sections already submitted; anything else is empty and would fail the
		// run post-mortem, so reject it here while the child can still resubmit.
		const finalizesSections =
			errorMessage === undefined &&
			data === undefined &&
			yieldType !== undefined &&
			!isIncremental &&
			this.#hasIncrementalSections;
		if (errorMessage === undefined && data === undefined && !finalizesSections) {
			if (this.#emptyResultFailures >= MAX_EMPTY_RESULT_RETRIES) {
				const attemptCount = this.#emptyResultFailures + 1;
				const error = `yield result stayed empty after ${attemptCount} consecutive attempt(s); aborting child instead of retrying forever. ${YIELD_FORMAT_HINT}`;
				return {
					content: [{ type: "text", text: `Task aborted: ${error}` }],
					details: {
						data: undefined,
						status: "aborted",
						error,
						type: yieldType,
					},
				};
			}
			this.#emptyResultFailures++;
			const remaining = MAX_EMPTY_RESULT_RETRIES - this.#emptyResultFailures;
			const reason = isIncremental
				? `Section ${formatYieldLabels(yieldType as string[])} carries no \`data\`.`
				: yieldType !== undefined
					? "A data-less `type` only finalizes sections submitted since the last complete result (if any), and there are none. Send the result in `data`."
					: "yield must contain either `data` or `error`.";
			throw new Error(`${reason} ${YIELD_FORMAT_HINT} Empty result retries remaining before abort: ${remaining}.`);
		}

		const status = errorMessage !== undefined && workPoolItemId === undefined ? "aborted" : "success";
		if (workPoolItemId !== undefined && errorMessage !== undefined) data = { error: errorMessage };
		let schemaValidationOverridden = false;
		let schemaValidationFailureCount = 0;
		const strict = this.#session.outputSchemaMode === "strict";
		// Unknown incremental labels are a hard contract mismatch with the closed caller
		// schema: `type: ["findings"], data: {}` would otherwise be accepted as a
		// section the assembled result can never carry, then a sibling
		// section's MAX_SCHEMA_RETRIES override flips schemaOverridden in finalization and the
		// stale section rides along untouched.
		if (status === "success" && isIncremental && workPoolItemId === undefined) {
			const unknownLabels = this.#unknownIncrementalLabels(yieldType as string[]);
			if (unknownLabels.length > 0) {
				const validLabels =
					this.#knownSectionLabels.length > 0 ? formatYieldLabels(this.#knownSectionLabels) : "none";
				throw new Error(
					`Section ${formatYieldLabels(yieldType as string[])} uses unknown incremental yield label(s): ${formatYieldLabels(unknownLabels)}. Resubmit with one of the schema's labels: ${validLabels}.`,
				);
			}
		}
		const normalizeData = (value: unknown): unknown =>
			workPoolItemId !== undefined
				? value
				: Array.isArray(yieldType) && yieldType.length === 1
					? (this.#normalizeSection?.(yieldType[0], value) ?? value)
					: !isIncremental
						? (this.#normalizeData?.(value) ?? value)
						: value;
		if (status === "success" && data !== undefined) data = normalizeData(data);
		if (status === "success" && !finalizesSections) {
			const validateData = (value: unknown): JsonSchemaValidationResult | undefined =>
				workPoolItemId !== undefined
					? undefined
					: isIncremental
						? this.#validateIncrementalSection(yieldType as string[], value)
						: this.#validate
							? this.#validate(value)
							: undefined;
			let sectionFailure = validateData(data);
			let jsonStringHint = "";
			let jsonParseFailure: { error: unknown } | undefined;
			if (sectionFailure && !sectionFailure.success && typeof data === "string") {
				// Lossless recovery: a JSON-encoded payload string parses to exactly
				// the intended value (executor finalization already parses terminal
				// yields the same way). Never the reverse — stringifying objects to
				// fit string-typed fields is silent corruption. The sentinel keeps
				// decoded `false` distinct from a parse error. Decoded `null` is
				// never adopted: finalization treats null data as missing
				// (`resolveYieldPayload`), so accepting it here would report success
				// and then warn post-mortem instead of giving a retryable error.
				const decoded = parseJsonEncodedValue(data);
				if (!decoded.parsed) {
					jsonParseFailure = decoded;
				} else if (decoded.value !== null) {
					const normalized = normalizeData(decoded.value);
					const revalidated = validateData(normalized);
					if (revalidated === undefined || revalidated.success) {
						data = normalized;
						sectionFailure = revalidated;
					} else if (sectionFailure.issues.some(issue => issue.path.length === 0 && issue.keyword === "type")) {
						// Only a string the schema rejects outright was meant as the decoded
						// value; a string it accepts keeps its own violations (`maxLength`, …).
						sectionFailure = revalidated;
						jsonStringHint = " Send `data` as the decoded value, not a JSON string.";
					}
				}
			}
			if (sectionFailure && !sectionFailure.success) {
				if (this.#schemaValidationFailures < MAX_SCHEMA_RETRIES) {
					this.#schemaValidationFailures++;
					const remaining = MAX_SCHEMA_RETRIES - this.#schemaValidationFailures;
					const retryHint = prompt.render(yieldSchemaRetryHint, { remaining, strict });
					const scope = isIncremental ? `Section ${formatYieldLabels(yieldType as string[])}` : "Output";
					// A whole array sent for an array field whose elements each fit.
					const elementsHint =
						isIncremental &&
						Array.isArray(data) &&
						data.length > 0 &&
						data.every(element => validateData(element)?.success !== false)
							? " Send one element per call."
							: "";
					if (jsonParseFailure && typeof data === "string") {
						const typeIssue = sectionFailure.issues.find(
							({ path, keyword, expectedTypes }) =>
								path.length === 0 &&
								keyword === "type" &&
								(expectedTypes?.includes("object") || expectedTypes?.includes("array")),
						);
						if (typeIssue) {
							// A failed union branch cannot prescribe the shape of the resubmission.
							jsonStringHint = renderMalformedJsonHint(
								data,
								jsonParseFailure.error,
								typeIssue.fromUnionBranch ? undefined : typeIssue.expectedTypes,
							);
						}
					}
					throw new Error(
						`${scope} does not match schema: ${formatAllValidationIssues(sectionFailure.issues)}.${jsonStringHint}${elementsHint}${retryHint}`,
					);
				}
				schemaValidationFailureCount = this.#schemaValidationFailures + 1;
				schemaValidationOverridden = true;
			}
		}

		let workPoolComplete = false;
		let submittedWorkPoolItem: WorkPoolYieldItem | undefined;
		let remainingWorkPoolItems: readonly WorkPoolYieldItem[] = [];
		if (workPoolItemId !== undefined) {
			submittedWorkPoolItem = workPoolItems.find(item => item.id === workPoolItemId);
			this.#workPoolReservations.set(workPoolItemId, toolCallId);
			this.#unsettledCalls.set(toolCallId, Promise.withResolvers<void>());
			remainingWorkPoolItems = workPoolItems.filter(item => !this.#workPoolReservations.has(item.id));
			workPoolComplete = remainingWorkPoolItems.length === 0;
		}
		const responseText =
			status === "aborted"
				? `Task aborted: ${errorMessage}`
				: submittedWorkPoolItem !== undefined
					? workPoolComplete
						? `Item ${submittedWorkPoolItem.index} submitted. All workpool items are complete; ending this turn.`
						: remainingItemsText(submittedWorkPoolItem.index, remainingWorkPoolItems)
					: schemaValidationOverridden
						? prompt.render(yieldSchemaOverriddenReply, {
								strict,
								failureCount: schemaValidationFailureCount,
								replaceable: isIncremental && !this.#runEndsOnForcedYield(),
							})
						: "Result submitted.";
		return {
			content: [{ type: "text", text: responseText }],
			details: {
				data,
				status,
				error: errorMessage,
				type: yieldType,
				complete: workPoolComplete || undefined,
				schemaOverridden: schemaValidationOverridden || undefined,
			},
		};
	}

	/**
	 * Return incremental yield labels the closed caller schema does not accept. Closure covers the
	 * root, `allOf` conjuncts, and `oneOf`/`anyOf` unions whose every variant is closed (e.g. JTD
	 * discriminators). Open schemas accept any label.
	 */
	#unknownIncrementalLabels(labels: string[]): string[] {
		if (!this.#rejectUnknownSections) return [];
		const isKnown = this.#isKnownSection;
		if (!isKnown) return [];
		return labels.filter(label => !isKnown(label));
	}

	/**
	 * Validate the `data` payload of an incremental yield (`type: ["<label>", …]`) against
	 * the matching property's sub-validator. Returns the first failure across all known labels,
	 * or `undefined` when no label is recognised (user-defined section labels stay loose) or
	 * when all known labels accept the value. Lets the model see the same retry feedback that
	 * the terminal-yield path already produces, instead of leaking the mismatch through to
	 * the parent's post-mortem `schema_violation`. Unknown labels under a closed schema are
	 * handled separately by `#unknownIncrementalLabels` and never reach this validator.
	 */
	#validateIncrementalSection(labels: string[], data: unknown): JsonSchemaValidationResult | undefined {
		const subValidators = this.#validateSection;
		if (!subValidators || subValidators.size === 0) return undefined;
		for (const label of labels) {
			const sub = subValidators.get(label);
			if (!sub) continue;
			const parsed = sub(data);
			if (!parsed.success) return parsed;
		}
		return undefined;
	}
}
function remainingItemsText(index: number | undefined, remaining: readonly WorkPoolYieldItem[]): string {
	return `Item ${index} submitted. Remaining item(s): ${remaining.map(item => item.index).join(", ")}.`;
}

/**
 * Report a yield call's final result (after every `tool_result` hook) through either a native tool or an
 * `ExtensionToolWrapper` proxy: an error releases the call's reservation, and a completing sibling waiting
 * on the call goes on.
 */
export function settleYield(tool: AgentTool | undefined, toolCallId: string, isError: boolean): void {
	if (tool && "settle" in tool && typeof tool.settle === "function") tool.settle(toolCallId, isError);
}

/** Retire the reservation owner `toolCallId`, or every owner, through either a native tool or an `ExtensionToolWrapper` proxy. */
export function retireYieldReservationOwners(tool: AgentTool | undefined, toolCallId?: string): void {
	if (tool && "retireReservationOwners" in tool && typeof tool.retireReservationOwners === "function")
		tool.retireReservationOwners(toolCallId);
}

interface TurnStateResettable {
	resetTurnState(): void;
}

function canResetTurnState(tool: AgentTool): tool is AgentTool & TurnStateResettable {
	return "resetTurnState" in tool && typeof tool.resetTurnState === "function";
}

/**
 * Reset per-run yield state through either a native tool or an
 * `ExtensionToolWrapper` proxy.
 */
export function resetYieldTurnState(tool: AgentTool | undefined): void {
	if (tool && canResetTurnState(tool)) tool.resetTurnState();
}

// Register subprocess tool handler for extraction.
subprocessToolRegistry.register<YieldItem>("yield", {
	extractData: event => {
		// An extension's tool_result handler can reject a call yet leave success-shaped details.
		if (event.isError) return undefined;
		return yieldItem(event.result?.details);
	},
});
