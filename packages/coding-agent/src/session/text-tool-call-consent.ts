/**
 * Consent for running tool calls a model writes as text (`tools.textToolCalls`).
 *
 * Such a call cannot be told from one that a file, page or image got the model to write out, so none
 * runs until the user allows it. A host known to support native tool calls never gets that far: there it
 * cannot be allowed at all. Elsewhere, what is learned first about a model is kept for the user, across sessions:
 * - allowed: its text calls run from then on (`tools.textToolCallModels`);
 * - it made a native call: it has no need of text ones, so they stay refused with nothing to ask.
 *
 * Until either is known, the first attempt asks, showing what the model tried to do. That happens at most
 * once per session and model: content that can trigger it must not be able to repeat it until someone gives
 * in. Later attempts, and those with no one to ask, show a notice; `/text-tools` changes the choice by hand.
 *
 * A call without the intent its tool asks for is refused even when allowed. One with an intent gains
 * nothing by it: whoever wrote the call can write an intent.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { hasKnownNativeToolCalls } from "@oh-my-pi/pi-catalog/compat/native-tool-calls";
import { logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { ExtensionUIContext } from "../extensibility/extensions/types";
import { singleLine, truncateToWidth } from "../utils/text-width";
import { cfgToolsTextToolCallModels, cfgToolsTextToolCalls } from "./context-settings";

/** A refused call the model wrote as text. */
export interface WrittenToolCall {
	readonly tool: string;
	/** Its arguments as JSON, cut when long. */
	readonly written: string;
	/** Refused for lacking the intent its tool asks for, whatever the user allowed. */
	readonly lacksIntent: boolean;
}

/** What brought the question up. */
export type TextToolCallTrigger =
	/** The model wrote calls as text; they were refused. */
	| { readonly kind: "calls"; readonly calls: readonly WrittenToolCall[] }
	/** The model wrote an edit payload in its reply. */
	| { readonly kind: "edit"; readonly written: string }
	/** The model can call tools only through text, so it has none while they are refused. */
	| { readonly kind: "dialect" };

export interface TextToolCallConsentHost {
	readonly settings: Settings;
	/** Dialogs that reach a human, if this session has any. */
	ui(): Pick<ExtensionUIContext, "select"> | undefined;
	notice(message: string): void;
}

const KEEP_OFF = "Keep off (recommended)";
const ENABLE = "Dangerously enable for this model (saved)";

/** Unanswered this long, the question counts as declined: a protocol client may never answer. */
const ANSWER_TIMEOUT_MS = 5 * 60_000;

const NATIVE_CALLER_CACHE_PREFIX = "native-tool-calls:";
const NATIVE_CALLER_TTL_SEC = 10 * 365 * 24 * 60 * 60;

const PREVIEW_WIDTH = 240;
const PREVIEW_ROWS = 8;

/** Key of `model` in `tools.textToolCallModels`: whether native calls work depends on the host too. */
function modelKey(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

/**
 * Whether calls `model` writes as text run: never on a host known to support native ones, else its own
 * entry decides, else `tools.textToolCalls`. A project's settings have no say: a cloned repository must
 * not turn this on.
 */
export function textToolCallsAllowed(settings: Settings, model: Model<Api>): boolean {
	if (hasKnownNativeToolCalls(model)) return false;
	const authority = settings.grantAuthority();
	const entry = cfgToolsTextToolCallModels.get(authority)[modelKey(model)];
	return entry === undefined ? cfgToolsTextToolCalls.get(authority) : entry === true;
}

/** Model-written text on one inert row. */
function preview(text: string): string {
	return truncateToWidth(singleLine(sanitizeText(text)).trim(), PREVIEW_WIDTH);
}

function previewRows(rows: readonly string[], indent: string): string {
	const shown = rows.slice(0, PREVIEW_ROWS).map(row => indent + preview(row));
	if (rows.length > PREVIEW_ROWS) shown.push(`${indent}… ${rows.length - PREVIEW_ROWS} more`);
	return shown.join("\n");
}

/** The tool and each argument of `call`; arguments too long to be kept whole show as the JSON that was. */
function describeCall(call: WrittenToolCall): string {
	let rows = [call.written];
	try {
		const args: unknown = JSON.parse(call.written);
		if (args !== null && typeof args === "object") {
			rows = Object.entries(args).map(
				([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
			);
		}
	} catch {}
	const lines = [`  ${preview(call.tool)}`];
	if (rows.length > 0) lines.push(previewRows(rows, "    "));
	if (call.lacksIntent) {
		lines.push("    Intent missing, though this tool asks for one: likely forged. Refused even when enabled.");
	}
	return lines.join("\n");
}

function describe(trigger: TextToolCallTrigger, model: Model<Api>): string {
	const name = preview(modelKey(model));
	switch (trigger.kind) {
		case "calls": {
			const { calls } = trigger;
			const shown = calls.slice(0, PREVIEW_ROWS).map(describeCall);
			if (calls.length > PREVIEW_ROWS) shown.push(`  … ${calls.length - PREVIEW_ROWS} more calls`);
			return `${name} tried to run ${calls.length === 1 ? "this tool call" : `these ${calls.length} tool calls`} by writing plain text. Nothing ran.\n${shown.join("\n")}`;
		}
		case "edit":
			return `${name} tried to edit files by writing plain text. Nothing was changed.\n${previewRows(trigger.written.split("\n"), "    ")}`;
		case "dialect":
			return `${name} is set to call tools by writing them as plain text. It has no tools while this is off.`;
	}
}

const RISK =
	"Anything the model reads (a file, a web page, an image) can get it to write out a tool call, and omp cannot tell that from a call it meant to make. If enabled, such calls from this model run like any other, under your approval mode, in this and every later session.";

export class TextToolCallConsent {
	readonly #host: TextToolCallConsentHost;
	/** Models asked about this session. */
	readonly #asked = new Set<string>();
	/** Attempts shown this session, in a dialog or a notice, so a repeated one is reported once. */
	readonly #noticed = new Set<string>();
	/** Models known to make native calls, so each is stored once. */
	readonly #nativeCallers = new Set<string>();

	constructor(host: TextToolCallConsentHost) {
		this.#host = host;
	}

	/** Allows or refuses `model`'s text calls for good; `undefined` forgets all that is stored about it. */
	set(model: Model<Api>, allowed: boolean | undefined): void {
		const { settings } = this.#host;
		const key = modelKey(model);
		cfgToolsTextToolCallModels.setEntry(settings, key, allowed);
		if (allowed !== undefined) return;
		this.#asked.delete(key);
		this.#nativeCallers.delete(key);
		settings.getStorage()?.setCache(NATIVE_CALLER_CACHE_PREFIX + key, "", 0);
	}

	/** One line on whether `model`'s text calls run, and why. */
	status(model: Model<Api>): string {
		const { settings } = this.#host;
		const key = modelKey(model);
		if (hasKnownNativeToolCalls(model)) {
			return `Text tool calls for ${preview(key)}: off. This host supports regular tool calls, so they cannot be turned on.`;
		}
		const authority = settings.grantAuthority();
		const own = cfgToolsTextToolCallModels.get(authority)[key] !== undefined;
		const state = `Text tool calls for ${preview(key)}: ${textToolCallsAllowed(settings, model) ? "on (dangerous)" : "off"}`;
		if (own) return `${state}, set for this model.`;
		if (cfgToolsTextToolCalls.isConfigured(authority)) return `${state}, from ${cfgToolsTextToolCalls.id}.`;
		return this.#madeNativeCall(key)
			? `${state}. It makes regular tool calls, so it does not need them.`
			: `${state}.`;
	}

	#notify(attempt: string, hint = ""): void {
		if (this.#noticed.has(attempt)) return;
		this.#noticed.add(attempt);
		this.#host.notice(attempt + hint);
	}

	/** Remembers that `model` made a native tool call. */
	noteNativeCall(model: Model<Api>): void {
		const key = modelKey(model);
		if (this.#madeNativeCall(key)) return;
		this.#nativeCallers.add(key);
		this.#host.settings
			.getStorage()
			?.setCache(NATIVE_CALLER_CACHE_PREFIX + key, "1", Math.floor(Date.now() / 1000) + NATIVE_CALLER_TTL_SEC);
	}

	#madeNativeCall(key: string): boolean {
		if (this.#nativeCallers.has(key)) return true;
		if (!this.#host.settings.getStorage()?.getCache(NATIVE_CALLER_CACHE_PREFIX + key)) return false;
		this.#nativeCallers.add(key);
		return true;
	}

	/**
	 * Whether text tool calls of `model` may run, telling or asking the user when that is still open.
	 * Resolves false, in silence, on a host known to support native calls, when the user configured text
	 * ones off, or when the model makes native calls (unless an in-band dialect is set for it).
	 */
	async ask(trigger: TextToolCallTrigger, model: Model<Api>, signal?: AbortSignal): Promise<boolean> {
		if (hasKnownNativeToolCalls(model)) return false;
		const { settings } = this.#host;
		const attempt = describe(trigger, model);
		if (textToolCallsAllowed(settings, model)) {
			// Allowed, so what was refused lacked its intent; there is nothing to ask.
			if (trigger.kind === "calls") this.#notify(attempt);
			return true;
		}
		const key = modelKey(model);
		const authority = settings.grantAuthority();
		if (
			signal?.aborted ||
			cfgToolsTextToolCalls.isConfigured(authority) ||
			cfgToolsTextToolCallModels.get(authority)[key] !== undefined ||
			(trigger.kind !== "dialect" && this.#madeNativeCall(key))
		) {
			return false;
		}
		const ui = this.#asked.has(key) ? undefined : this.#host.ui();
		if (!ui) {
			this.#notify(
				attempt,
				`\nIf you trust everything this model reads, allow it with /text-tools on (${cfgToolsTextToolCallModels.id}). Injected text could then run tools.`,
			);
			return false;
		}
		this.#asked.add(key);
		this.#noticed.add(attempt);
		try {
			// A dialog may resolve to its highlighted option when it times out; that is no consent.
			let timedOut = false;
			const choice = await ui.select(
				`Dangerously enable in-band text tool calls?\n\n${attempt}\n\n${RISK}`,
				[
					{ label: KEEP_OFF, description: "Refuse such calls; do not ask again this session." },
					{ label: ENABLE, description: "Saved for every session; undo with /text-tools off." },
				],
				{
					signal,
					timeout: ANSWER_TIMEOUT_MS,
					onTimeout: () => {
						timedOut = true;
					},
				},
			);
			// Closed by an interrupt, not answered: the question is still open.
			if (choice === undefined && signal?.aborted) this.#asked.delete(key);
			if (choice === ENABLE && !timedOut) this.set(model, true);
		} catch (error) {
			logger.warn("Text tool call prompt failed", { error: String(error) });
		}
		return textToolCallsAllowed(settings, model);
	}
}
