/**
 * Ask Tool - the model asks the user to fill in one HTML `<form>`.
 *
 * Hosts with a form surface (`ui.formDialog`: the interactive TUI, ACP, RPC)
 * render the form whole; every other host walks its named fields one prompt
 * at a time through `select`/`input`/`editor`, each prompt
 * titled with the form text around its field and then its question. The model
 * receives the submitted form data as JSON. Outside plan mode a configurable
 * timeout submits the form's preselected values.
 */

import { type as arkType } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import {
	cardQuestion,
	fieldError,
	fieldQuestions,
	formAnswers,
	type HtmlFormData,
	type OptionNote,
} from "./html-form/data";
import { type HtmlForm, parseHtmlForm, spansText } from "./html-form/parse";
import { shiftImageMarkers } from "../modes/view-model/prompt/composer-attachments";
import { earlierCalls, everyCall, type FileTouchingTool } from "./earlier-calls";
import type { AskToolDetails } from "./details/ask";
import { ToolError } from "./tool-errors";
import { AbortError } from "@oh-my-pi/pi-utils/abortable";
import { formatAsyncJobLabel } from "../async/job-manager";
import { MAIN_AGENT_ID } from "../registry/agent-registry";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { isRecord, logger, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import type { ExtensionFormDialogResult } from "../extensibility/extensions";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { askTimeoutMs } from "../modes/settings";
import { createUiAskDialogHost, linkUserSteeringSignal } from "./ask-host";
import askDescription from "../prompts/tools/ask.md" with { type: "text" };
import askAsyncDispatchedTemplate from "../prompts/tools/ask-async-dispatched.md" with { type: "text" };
import askHeadlessForkMessage from "../prompts/tools/ask-headless-fork.md" with { type: "text" };
import askResultTemplate from "../prompts/tools/ask-result.md" with { type: "text" };
import askSplitRadioGroupsTemplate from "../prompts/tools/ask-split-radio-groups.md" with { type: "text" };
import askBooldeckInvalidTemplate from "../prompts/tools/ask-booldeck-invalid.md" with { type: "text" };
import { renderAttachmentSourceNotice } from "../session/attachment-source-notice";
import { cfgSpeechEnabled } from "../tts/settings";
import { vocalizer } from "../tts/vocalizer";
import { describeAttachedImagesForTextModel, shouldDescribeImagesForTextModel } from "../utils/image-vision-fallback";
import type { ToolSession } from ".";
import { ToolAbortError } from "./tool-errors";

/** Returned to a headless fork's model instead of aborting its run. */
const HEADLESS_FORK_ASK_ERROR = prompt.render(askHeadlessForkMessage);

const NO_NAMED_CONTROLS_ERROR =
	"Error: the form has no named controls. Put at least one <input>, <select> or <textarea> with a `name` attribute inside the <form>.";

const ASK_TIMED_OUT_UNANSWERED = "The ask timed out before the user answered its required fields; no answer was given.";
const ASK_CANCELLED_NON_ABORTING =
	"Ask cancelled by the user (no answer given). Do not re-open this form unless the user asks.";
const INVALID_ASK_ERROR = "Error: ask takes one `html` string holding a <form>.";
const askSchema = arkType({
	html: arkType("string").describe("one HTML <form>"),
	"async?": arkType("boolean").describe("dispatch without blocking; answers arrive via background job result"),
	"timeout?": arkType("number").describe("auto-submit timeout in seconds (async defaults to no timeout)"),
	"title?": arkType("string").describe("short heading shown on the form card"),
});

export type AskParams = typeof askSchema.infer;

/**
 * The form an `ask` call asks: its `html`, a bare string, or the pre-HTML `questions` list
 * (`[{id, question, options: [{label, description?}], multi?, recommended?}]`) rebuilt as a form.
 * Also reads persisted and streamed calls for `/tree` re-answer and status lines.
 */
export function recoverAskHtml(toolCallArguments: unknown): string | undefined {
	if (typeof toolCallArguments === "string") return toolCallArguments;
	if (!isRecord(toolCallArguments)) return undefined;
	const html = toolCallArguments.html;
	if (typeof html === "string") return html;
	const questions = toolCallArguments.questions;
	return Array.isArray(questions) && questions.length > 0 ? legacyQuestionsHtml(questions) : undefined;
}

function legacyQuestionsHtml(questions: unknown[]): string | undefined {
	const fieldsets: string[] = [];
	for (const [index, item] of questions.entries()) {
		if (!isRecord(item) || typeof item.question !== "string") return undefined;
		const name = Bun.escapeHTML(typeof item.id === "string" && item.id ? item.id : `q${index + 1}`);
		const kind = item.multi === true ? "checkbox" : "radio";
		const options = Array.isArray(item.options) ? item.options : [];
		const inputs: string[] = [];
		for (const [optionIndex, option] of options.entries()) {
			const label = isRecord(option) ? option.label : option;
			if (typeof label !== "string") return undefined;
			const description =
				isRecord(option) && typeof option.description === "string"
					? ` — ${Bun.escapeHTML(option.description)}`
					: "";
			const checked = item.recommended === optionIndex ? " checked" : "";
			inputs.push(
				`<label><input type="${kind}" name="${name}" value="${Bun.escapeHTML(label)}"${checked}> ${Bun.escapeHTML(label)}${description}</label>`,
			);
		}
		const control = inputs.length > 0 ? inputs.join("") : `<textarea name="${name}"></textarea>`;
		fieldsets.push(`<fieldset><legend>${Bun.escapeHTML(item.question)}</legend>${control}</fieldset>`);
	}
	return `<form>${fieldsets.join("")}</form>`;
}

/**
 * Fieldsets whose radios each sit in a group of their own — one `name` per
 * input. HTML submits every checked radio under its own name, so a preselected
 * option returns next to the user's pick as a second answer to one question.
 * Separate questions belong in separate fieldsets, so this is an authoring slip.
 */
function splitRadioFieldsets(form: HtmlForm): { legend: string; names: string[] }[] {
	const split: { legend: string; names: string[] }[] = [];
	for (const section of form.sections) {
		if (!section.fieldset) continue;
		const names: string[] = [];
		for (const block of section.blocks) {
			if (block.kind !== "field") continue;
			const field = block.field;
			if (field.kind !== "choice" || field.multi || field.select) continue;
			if (field.name && field.options.length === 1) names.push(field.name);
		}
		if (names.length > 1) split.push({ legend: spansText(section.title), names });
	}
	return split;
}

/**
 * What keeps a `<booldeck>` form from being asked: named controls beside its cards (the deck is a mode of its
 * own), cards without a name (their answer has nowhere to go) and names two cards share (one answer would
 * overwrite the other). Undefined for a form without cards or a sound deck.
 */
function deckProblems(form: HtmlForm): { fields: string[]; unnamed: string[]; duplicates: string[] } | undefined {
	if (form.cards.length === 0) return undefined;
	const fields = [...new Set(form.fields.flatMap(field => (field.name ? [field.name] : [])))];
	const unnamed = form.cards.flatMap((card, index) => (card.name ? [] : [cardQuestion(card) || `card ${index + 1}`]));
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const { name } of form.cards) {
		if (name && seen.has(name)) duplicates.add(name);
		seen.add(name);
	}
	if (fields.length === 0 && unnamed.length === 0 && duplicates.size === 0) return undefined;
	return { fields, unnamed, duplicates: [...duplicates] };
}

// =============================================================================
// Tool Class
// =============================================================================

/** Asks the user to fill in one HTML form and returns the submitted form data. */
export class AskTool implements AgentTool<typeof askSchema, AskToolDetails>, FileTouchingTool {
	readonly name = "ask";
	readonly approval = "read" as const;
	/** Touches no file: later edits run while the user answers. */
	touchedFiles(): readonly string[] {
		return [];
	}
	readonly label = "Ask";
	readonly summary = "Ask the user to fill in a form";
	readonly parameters = askSchema;
	readonly strict = true;
	// Raw args reach execute() on schema failure, so a bare string or a legacy `questions` list still asks.
	readonly lenientArgValidation = true;

	// Run alone in its tool batch: `execute` waits for earlier calls in its batch
	// so the user sees earlier tool results before answering, and sync `ask`
	// calls serialize one after another.
	readonly loadMode = "discoverable";

	constructor(private readonly session: ToolSession) {}

	readonly description = prompt.render(askDescription);

	static createIf(session: ToolSession): AskTool | null {
		return (session.canPromptUser ?? session.hasUI) ||
			Boolean(session.askHost?.isAvailable()) ||
			session.advertiseHeadlessAsk
			? new AskTool(session)
			: null;
	}

	async #answerImageBlocks(
		images: ImageContent[],
		signal: AbortSignal | undefined,
	): Promise<Array<TextContent | ImageContent>> {
		if (images.length === 0) return [];
		let descriptions: TextContent[] | undefined;
		const model = this.session.getActiveModel?.();
		const modelRegistry = this.session.modelRegistry;
		if (modelRegistry && shouldDescribeImagesForTextModel(model, this.session.settings)) {
			try {
				descriptions = await describeAttachedImagesForTextModel(
					images,
					{
						activeModel: model,
						modelRegistry,
						settings: this.session.settings,
						localProtocolOptions: sessionLocalProtocolOptions(this.session),
						activeModelString: this.session.getActiveModelString?.(),
						telemetryConfig: this.session.getTelemetry?.(),
						sessionId: this.session.getSessionId?.() ?? undefined,
						costGate: this.session.costGate,
						usageLedger: this.session.sessionManager,
					},
					signal,
				);
			} catch (error) {
				logger.warn("ask answer image description failed; image left undescribed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		const blocks: Array<TextContent | ImageContent> = [];
		for (const [index, image] of images.entries()) {
			const notice = renderAttachmentSourceNotice(image, index + 1, { askAnswer: true });
			if (notice) blocks.push({ type: "text", text: notice.content });
			blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
			const description = descriptions?.[index];
			if (description) blocks.push(description);
		}
		return blocks;
	}

	#formatAnsweredResult(
		form: HtmlForm,
		answered: ExtensionFormDialogResult,
	): {
		text: string;
		details: AskToolDetails;
		answerImages: ImageContent[];
	} {
		const notes = answered.notes?.length ? answered.notes : undefined;
		// Each note and each free-text answer numbers its markers from 1; shift them so `[Image #N]`
		// indexes every result image, in the order the images ride along in `content`.
		const answerImages: ImageContent[] = [];
		const resultNotes: OptionNote[] = [];
		for (const { images, ...note } of notes ?? []) {
			resultNotes.push({ ...note, text: shiftImageMarkers(note.text, answerImages.length, images?.length ?? 0) });
			if (images) answerImages.push(...images);
		}
		const data: HtmlFormData = { ...answered.data };
		for (const [name, images] of answered.images ?? []) {
			const offset = answerImages.length;
			answerImages.push(...images);
			const value = data[name];
			if (value === undefined) continue;
			// A checkbox group's Other answer is one entry of the array; shift every string the markers could sit in.
			data[name] = Array.isArray(value)
				? value.map(entry => (typeof entry === "string" ? shiftImageMarkers(entry, offset, images.length) : entry))
				: typeof value === "string"
					? shiftImageMarkers(value, offset, images.length)
					: value;
		}
		const details: AskToolDetails = {
			answers: formAnswers(form, data),
			...(notes ? { notes: resultNotes } : {}),
			...(answered.timedOut ? { timedOut: true } : {}),
		};
		const text = prompt.render(askResultTemplate, {
			timedOut: answered.timedOut,
			json: JSON.stringify(data, null, 2),
			notes: notes && resultNotes.map(note => ({ ...note, text: note.text.replace(/\s+/g, " ").trim() })),
		});
		return { text, details, answerImages };
	}

	async execute(
		_toolCallId: string,
		params: AskParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<AskToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<AskToolDetails>> {
		const earlier = earlierCalls(context, signal, everyCall);
		if (earlier) await earlier;
		const localUi = context?.hasUI && context.ui ? context.ui : undefined;
		const host = localUi
			? createUiAskDialogHost(() => localUi, this.session.settings, {
					allowNotify: this.session.tuiTranscript === true,
				})
			: this.session.askHost;
		if (!host?.isAvailable()) {
			// A headless fork (`/tan`) keeps `ask` advertised only to share the parent's
			// prompt-cache prefix. Aborting would end its run with no final answer, and the
			// parent would receive an empty result; let the model put the question there.
			if (this.session.advertiseHeadlessAsk) throw new ToolError(HEADLESS_FORK_ASK_ERROR);
			context?.abort();
			throw new ToolAbortError("Ask tool requires interactive mode");
		}
		const html = recoverAskHtml(params);
		if (html === undefined) {
			return { content: [{ type: "text", text: INVALID_ASK_ERROR }], details: { answers: [] }, isError: true };
		}
		const form = parseHtmlForm(html);
		const questions = fieldQuestions(form);
		const named = form.fields.filter(field => field.name);
		const deckError = deckProblems(form);
		if (deckError) {
			return {
				content: [{ type: "text", text: prompt.render(askBooldeckInvalidTemplate, deckError) }],
				details: { answers: [] },
			};
		}
		const cards = form.cards.filter(card => card.name);
		if (named.length === 0 && cards.length === 0) {
			return { content: [{ type: "text", text: NO_NAMED_CONTROLS_ERROR }], details: { answers: [] } };
		}
		const splitRadios = splitRadioFieldsets(form);
		if (splitRadios.length > 0) {
			return {
				content: [{ type: "text", text: prompt.render(askSplitRadioGroupsTemplate, { fieldsets: splitRadios }) }],
				details: { answers: [] },
			};
		}

		const isAsync = params.async === true;
		const sourceAgentId = (this.session.taskDepth ?? 0) > 0 ? (this.session.getAgentId?.() ?? undefined) : undefined;
		const title =
			typeof params.title === "string" ? flattenLine(sanitizeText(params.title)).trim() || undefined : undefined;
		if (
			params.timeout !== undefined &&
			(typeof params.timeout !== "number" ||
				!Number.isFinite(params.timeout) ||
				params.timeout < 1 ||
				Math.round(params.timeout * 1000) > 2_147_483_647)
		) {
			throw new ToolError("timeout must be between 1 and 2147483 seconds.");
		}

		const planModeEnabled = this.session.getPlanModeState?.()?.enabled ?? false;
		const timeoutMs = planModeEnabled
			? undefined
			: params.timeout !== undefined
				? Math.round(params.timeout * 1000)
				: isAsync
					? undefined
					: askTimeoutMs(this.session.settings);
		const notifyAndSpeak = (): void => {
			host.notifyAsk();
			// Speak the questions aloud before surfacing them. Ask vocalizes in every
			// mode — it's the assistant addressing the user — gated only by speech.enabled
			// (the vocalizer re-checks the setting and no-ops when disabled).
			if (cfgSpeechEnabled.get(this.session.settings)) {
				vocalizer.speak(
					[...named.map(field => questions.get(field) ?? field.name), ...cards.map(cardQuestion)].join("\n"),
				);
			}
		};
		const isTimedOutUnanswered = (answered: ExtensionFormDialogResult): boolean =>
			Boolean(answered.timedOut && named.some(field => fieldError(field, answered.data[field.name!]) !== undefined));

		if (isAsync) {
			const manager = this.session.asyncJobManager;
			if (!manager) {
				throw new ToolError("Async job manager unavailable for this session.");
			}
			const firstQuestion =
				named.length > 0
					? (questions.get(named[0]!) ?? named[0]!.name)
					: cards[0]
						? cardQuestion(cards[0])
						: undefined;
			const label = formatAsyncJobLabel(title ?? firstQuestion ?? "ask");
			const ownerId = this.session.getAgentId?.() ?? MAIN_AGENT_ID;
			const jobId = manager.register(
				"ask",
				label,
				async ctx => {
					notifyAndSpeak();
					const answered = await host.presentForm(html, {
						signal: ctx.signal,
						timeout: timeoutMs,
						acceptImages: true,
						title,
						nonBlocking: true,
						sourceAgentId,
						cwd: this.session.cwd,
					});
					if (ctx.signal.aborted) {
						throw new AbortError(ctx.signal);
					}
					if (!answered) {
						return ASK_CANCELLED_NON_ABORTING;
					}
					if (isTimedOutUnanswered(answered)) {
						return ASK_TIMED_OUT_UNANSWERED;
					}
					const formatted = this.#formatAnsweredResult(form, answered);
					let text = formatted.text;
					if (formatted.answerImages.length > 0) {
						const imageBlocks = await this.#answerImageBlocks(formatted.answerImages, ctx.signal);
						const textNotes = imageBlocks
							.filter((block): block is TextContent => block.type === "text")
							.map(block => block.text);
						if (textNotes.length > 0) {
							text = `${text}\n\n${textNotes.join("\n\n")}`;
						}
						await ctx.reportProgress(text, { images: formatted.answerImages });
					}
					return text;
				},
				{ ownerId, slug: "ask", intent: title ?? label },
			);
			return {
				content: [
					{
						type: "text",
						text: prompt.render(askAsyncDispatchedTemplate, { jobId }),
					},
				],
				details: { answers: [], asyncJobId: jobId },
			};
		}

		// A message the user queues closes the dialog without cancelling the turn: they moved on, and the
		// message reaches the agent at the batch boundary. Peer IRC, asides and finished background jobs are
		// not the user's answer, so the dialog stays open for it.
		const steering = linkUserSteeringSignal(signal, context?.toolCall?.steeringSignal);
		// What the user answered before a message closed the form; the model gets it with the interruption.
		let given: ExtensionFormDialogResult | undefined;
		const abortError = (): ToolAbortError => {
			if (!steering.userSteered()) return new ToolAbortError("Ask input was cancelled");
			if (!given) return new ToolAbortError("Ask interrupted by message");
			const notes = given.notes?.map(({ images: _images, ...note }) => ({
				...note,
				text: note.text.replace(/\s+/g, " ").trim(),
			}));
			return new ToolAbortError(
				prompt.render(askResultTemplate, {
					interrupted: true,
					json: JSON.stringify(given.data, null, 2),
					notes: notes?.length ? notes : undefined,
				}),
			);
		};
		const cancelAsk = (): AgentToolResult<AskToolDetails> => {
			if (steering.userSteered()) throw abortError();
			if (!localUi) {
				return {
					content: [{ type: "text", text: ASK_CANCELLED_NON_ABORTING }],
					details: { answers: [], cancelled: true },
				};
			}
			context?.abort();
			throw new ToolAbortError("Ask tool was cancelled by the user");
		};

		notifyAndSpeak();

		let answered: ExtensionFormDialogResult | undefined;
		try {
			const presentSync = () =>
				host.presentForm(html, {
					timeout: timeoutMs,
					signal: steering.signal,
					acceptImages: true,
					title,
					sourceAgentId,
					cwd: this.session.cwd,
					onAbandon: partial => {
						given = partial;
					},
				});
			answered =
				!localUi && timeoutMs === undefined && this.session.trackUserWait
					? await this.session.trackUserWait(presentSync)
					: await presentSync();
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") throw abortError();
			throw error;
		} finally {
			steering.dispose();
		}
		if (!answered) return cancelAsk();
		// A timeout submits what the form holds; with a required field still empty that is no answer, not data.
		if (isTimedOutUnanswered(answered)) {
			return {
				content: [{ type: "text", text: ASK_TIMED_OUT_UNANSWERED }],
				details: { answers: [], timedOut: true },
			};
		}

		const formatted = this.#formatAnsweredResult(form, answered);
		const imageBlocks = await this.#answerImageBlocks(formatted.answerImages, signal);
		return {
			content: [{ type: "text", text: formatted.text }, ...imageBlocks],
			details: formatted.details,
		};
	}
}
