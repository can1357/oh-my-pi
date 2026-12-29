/**
 * Text bridge: answers {@link Questions} with any model that completes text.
 *
 * Questions render into one system prompt asking for keyword answers (an
 * option label, `yes`/`no`, or a level number); the state is the user text block,
 * with separate media content blocks beside it, so the question part stays
 * byte-identical for prompt caching. Answers are one-hot: a parsed keyword yields
 * probability 1 and confidence 1, since a text completion carries no distribution.
 */
import { escapeXmlAttribute, escapeXmlText, prompt } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import * as AIError from "../error";
import type { ImageContent, Usage } from "../types";
import { hasJudgmentState, materializeMediaBase64, normalizeJudgmentRequest, planJudgmentRequestAsync } from "./media";
import textJudgeRetryTemplate from "./text-judge-retry.md" with { type: "text" };
import textJudgeStateTemplate from "./text-judge-state.md" with { type: "text" };
import textJudgeTemplate from "./text-judge.md" with { type: "text" };
import {
	type Answer,
	idMap,
	type InlineJudgmentMedia,
	type Judge,
	type JudgeOptions,
	type JudgmentCapabilities,
	type JudgmentRequest,
	type JudgmentResult,
	JudgmentParseError,
	type JudgmentState,
	type JsonValue,
	type Question,
	type Questions,
	tokenUsage,
} from "./types";

export interface TextPrompt {
	system: string;
	user: string;
	/** Images are kept as distinct content blocks, never rendered into JSON text. */
	images?: readonly ImageContent[];
	/** Inline multimodal attachments (images and, when supported on the wire, audio). */
	media?: readonly InlineJudgmentMedia[];
	/** Format-correction attempt; chat backends may enforce tool suppression on the wire. */
	retry?: boolean;
}

export interface TextCompletion {
	text: string;
	/** Omitted by backends that do not meter tokens (on-device workers). */
	usage?: Usage;
}

/** Completes a rendered judgment prompt; identifies itself for usage attribution. */
export interface TextBackend {
	readonly api: string;
	readonly provider: string;
	readonly model: string;
	/** Whether this backend can send image content on the wire. */
	readonly supportsImages?: boolean;
	/** Whether this backend can send inline audio content on the wire. */
	readonly supportsAudio?: boolean;
	/** Resolved capability descriptor; defaults to deriving from `supportsImages`/`supportsAudio`. */
	readonly capabilities?: JudgmentCapabilities;
	/** State guard for agent-tuned chat models; on-device classifier workers may disable it. */
	readonly guardState?: boolean;
	/** Format-correction retries after a completion cannot be parsed. */
	readonly parseRetries?: number;
	complete(prompt: TextPrompt, options: JudgeOptions): Promise<TextCompletion>;
}

interface RenderedQuestion {
	id: string;
	instructions: string;
	options?: { label: string; description: string | null }[];
	levels?: { index: number; description: string }[];
	yesno?: boolean;
	yes?: string;
	no?: string;
}

const XML_TAG_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function isJsonArray(value: JudgmentState): value is readonly JsonValue[] {
	return Array.isArray(value);
}

/** Render judgment state as top-level XML fields; nested values use block YAML. */
export function renderJudgmentState(state: JudgmentState): string {
	if (typeof state !== "object" || state === null || isJsonArray(state)) {
		return renderStateField("state", state);
	}
	const fields: string[] = [];
	for (const key in state) {
		if (!Object.hasOwn(state, key)) continue;
		fields.push(renderStateField(key, state[key]));
	}
	return fields.length > 0 ? fields.join("\n") : "<state>{}</state>";
}

function renderStateField(key: string, value: JsonValue): string {
	const validTag = XML_TAG_NAME.test(key);
	const open = validTag ? `<${key}>` : `<field name="${escapeXmlAttribute(key)}">`;
	const close = validTag ? `</${key}>` : "</field>";
	if (typeof value !== "object" || value === null) {
		return `${open}${escapeXmlText(value === null ? "null" : String(value))}${close}`;
	}
	const yaml = YAML.stringify(value, null, 2);
	return `${open}\n${escapeXmlText(yaml)}\n${close}`;
}

function extractInlineImages(
	request: JudgmentRequest,
	media: readonly InlineJudgmentMedia[] | undefined,
): readonly ImageContent[] | undefined {
	// Preserve caller's `request.images` reference when all media came directly from inline images.
	const canReuseImages =
		request.images !== undefined &&
		request.images.length > 0 &&
		(media === undefined || (media.length === request.images.length && media.every(item => item.type === "image"))) &&
		request.images.every(item => item.data !== undefined && item.type === "image");
	if (canReuseImages) return request.images as readonly ImageContent[];

	if (media !== undefined) {
		const out: ImageContent[] = [];
		for (const item of media) {
			if (item.type !== "image") continue;
			out.push({
				type: "image",
				data: item.data,
				mimeType: item.mimeType,
				...(item.detail !== undefined && { detail: item.detail }),
			});
		}
		return out.length > 0 ? out : undefined;
	}

	if (!request.images) return undefined;
	const out: ImageContent[] = [];
	for (const item of request.images) {
		if (item.data === undefined) continue;
		out.push({
			type: "image",
			data: item.data,
			mimeType: item.mimeType,
			...(item.detail !== undefined && { detail: item.detail }),
		});
	}
	return out.length > 0 ? out : undefined;
}

/**
 * Render a request into system and user prompt strings plus optional inline media blocks.
 */
export function renderJudgmentPrompt(
	request: JudgmentRequest,
	options: { guardState?: boolean; inlineMedia?: readonly InlineJudgmentMedia[] } = {},
): TextPrompt {
	const questions: RenderedQuestion[] = [];
	for (const id in request.questions) {
		const question = request.questions[id];
		const rendered: RenderedQuestion = { id, instructions: question.instructions };
		switch (question.type) {
			case "choice": {
				const options: RenderedQuestion["options"] = [];
				for (const label in question.criteria) options.push({ label, description: question.criteria[label] });
				rendered.options = options;
				break;
			}
			case "score":
				rendered.levels = question.criteria.map((description, index) => ({ index, description }));
				break;
			case "noul":
				rendered.yesno = true;
				rendered.yes = question.criteria?.true;
				rendered.no = question.criteria?.false;
				break;
		}
		questions.push(rendered);
	}
	const multi = questions.length > 1;
	const guardState = options.guardState !== false;
	const media = options.inlineMedia;
	const inlineImages = extractInlineImages(request, media);
	return {
		system: prompt.render(textJudgeTemplate, { questions, multi, guardState }),
		user: prompt.render(textJudgeStateTemplate, {
			...questions[0],
			guardState,
			multi,
			state: hasJudgmentState(request.state)
				? renderJudgmentState(request.state)
				: "<state>Evaluate the attached media.</state>",
		}),
		...(inlineImages ? { images: inlineImages } : {}),
		...(media && media.length > 0 ? { media } : {}),
	};
}

const WORD = /[\p{L}\p{N}_]/u;

function indexOfWord(text: string, needle: string): number {
	const lower = text.toLowerCase();
	const target = needle.toLowerCase();
	let from = 0;
	while (from <= lower.length - target.length) {
		const at = lower.indexOf(target, from);
		if (at < 0) return -1;
		const before = at > 0 ? lower[at - 1] : "";
		const after = lower[at + target.length] ?? "";
		const boundedBefore = before === "" || !WORD.test(before) || !WORD.test(target[0]);
		const boundedAfter = after === "" || !WORD.test(after) || !WORD.test(target[target.length - 1]);
		if (boundedBefore && boundedAfter) return at;
		from = at + 1;
	}
	return -1;
}

export function parseChoiceReply<L extends string>(text: string, labels: readonly L[]): L | undefined {
	let best: L | undefined;
	let bestAt = Number.POSITIVE_INFINITY;
	for (const label of labels) {
		const at = indexOfWord(text, label);
		if (at < 0) continue;
		if (at < bestAt || (at === bestAt && best !== undefined && label.length > best.length)) {
			best = label;
			bestAt = at;
		}
	}
	return best;
}

export function parseNoulReply(text: string): boolean | undefined {
	const yes = [indexOfWord(text, "yes"), indexOfWord(text, "true")].filter(at => at >= 0);
	const no = [indexOfWord(text, "no"), indexOfWord(text, "false")].filter(at => at >= 0);
	const yesAt = yes.length > 0 ? Math.min(...yes) : -1;
	const noAt = no.length > 0 ? Math.min(...no) : -1;
	if (yesAt < 0 && noAt < 0) return undefined;
	if (noAt < 0) return true;
	if (yesAt < 0) return false;
	return yesAt < noAt;
}

const INTEGER = /(?<![\p{L}\p{N}_])(?<!\d\.)(\d+)(?![\p{L}\p{N}_])(?!\.\d)/gu;

export function parseScoreReply(text: string, levels: number): number | undefined {
	for (const match of text.matchAll(INTEGER)) {
		const value = Number(match[1]);
		if (value < levels) return value;
	}
	return undefined;
}

export function splitAnswerLines(text: string, ids: readonly string[]): Map<string, string> {
	const byId = new Map<string, string>();
	const wanted = new Set(ids);
	for (const rawLine of text.split("\n")) {
		const line = rawLine.replace(/^[\s\-*•]+/, "").trim();
		const separator = line.search(/\s*[:=]\s*|\s+-\s+/);
		if (separator <= 0) continue;
		const id = line.slice(0, separator).replace(/^[`"']|[`"']$/g, "");
		if (!wanted.has(id) || byId.has(id)) continue;
		byId.set(id, line.slice(separator).replace(/^\s*[:=-]\s*/, ""));
	}
	return byId;
}

function oneHot<L extends string>(labels: readonly L[], chosen: L): Record<L, number> {
	const probabilities = {} as Record<L, number>;
	for (const label of labels) probabilities[label] = label === chosen ? 1 : 0;
	return probabilities;
}

/** Parse one question's keyword reply into its typed, one-hot answer. */
export function parseAnswer(id: string, question: Question, reply: string): Answer {
	switch (question.type) {
		case "choice": {
			const labels = Object.keys(question.criteria);
			const choice = parseChoiceReply(reply, labels);
			if (choice === undefined) throw new JudgmentParseError(id, reply, "no option label in reply");
			return { type: "choice", choice, probabilities: oneHot(labels, choice), confidence: 1 };
		}
		case "noul": {
			const verdict = parseNoulReply(reply);
			if (verdict === undefined) throw new JudgmentParseError(id, reply, "no yes/no in reply");
			return { type: "noul", noul: verdict ? 1 : 0 };
		}
		case "score": {
			const level = parseScoreReply(reply, question.criteria.length);
			if (level === undefined) throw new JudgmentParseError(id, reply, "no level number in reply");
			const probabilities: Record<string, number> = {};
			for (let index = 0; index < question.criteria.length; index++) {
				probabilities[String(index)] = index === level ? 1 : 0;
			}
			return { type: "score", score: level, probabilities, confidence: 1 };
		}
		case "box":
			throw new AIError.ValidationError(`judgment "${id}": text judges cannot answer box questions`);
	}
}

function capabilitiesForTextBackend(backend: TextBackend): JudgmentCapabilities {
	if (backend.capabilities) return backend.capabilities;
	return {
		modalities: {
			...(backend.supportsImages === true && { image: { supportsDetail: true } }),
			...(backend.supportsAudio === true && { audio: {} }),
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: backend.supportsImages === true || backend.supportsAudio === true,
		upload: "none",
	};
}

export class TextJudge implements Judge {
	readonly capabilities: JudgmentCapabilities;
	readonly supportsImages?: boolean;
	readonly label: string;
	readonly #backend: TextBackend;

	constructor(backend: TextBackend) {
		this.#backend = backend;
		this.capabilities = capabilitiesForTextBackend(backend);
		if (this.capabilities.modalities.image !== undefined) this.supportsImages = true;
		this.label = `${backend.provider}/${backend.model}`;
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: JudgeOptions = {},
	): Promise<JudgmentResult<Q>> {
		const ids = Object.keys(request.questions);
		if (ids.length === 0) throw new Error("judgment request has no questions");
		const canonical = normalizeJudgmentRequest(request);
		await planJudgmentRequestAsync(this.label, canonical, canonical.media, this.capabilities, {
			backendPrefix: "Text judgment backend",
		});

		const inlineMedia: InlineJudgmentMedia[] = [];
		for (const item of canonical.media) {
			const data = await materializeMediaBase64(item, options.signal);
			if (item.type === "image") {
				inlineMedia.push({
					type: "image",
					kind: "inline",
					mimeType: item.mimeType,
					data,
					...(item.filename !== undefined && { filename: item.filename }),
					...(item.detail !== undefined && { detail: item.detail }),
				});
			} else if (item.type === "audio") {
				inlineMedia.push({
					type: "audio",
					kind: "inline",
					mimeType: item.mimeType,
					data,
					...(item.filename !== undefined && { filename: item.filename }),
				});
			} else {
				throw new AIError.ValidationError(
					`Text judgment backend ${this.label} does not support ${item.type} inputs`,
				);
			}
		}

		const rendered = renderJudgmentPrompt(request, {
			guardState: this.#backend.guardState,
			inlineMedia: inlineMedia.length > 0 ? inlineMedia : undefined,
		});
		const retries = this.#backend.parseRetries ?? 0;
		for (let attempt = 0; ; attempt++) {
			const textPrompt: TextPrompt =
				attempt === 0
					? rendered
					: {
							system: prompt.render(textJudgeRetryTemplate, {
								system: rendered.system,
								multi: ids.length > 1,
							}),
							user: rendered.user,
							...(rendered.images ? { images: rendered.images } : {}),
							...(rendered.media ? { media: rendered.media } : {}),
							retry: true,
						};
			const completion = await this.#backend.complete(textPrompt, options);
			try {
				const replies =
					ids.length === 1 ? new Map([[ids[0], completion.text]]) : splitAnswerLines(completion.text, ids);
				const answers: Record<string, Answer> = idMap();
				for (const id of ids) {
					const reply = replies.get(id);
					if (reply === undefined) {
						throw new JudgmentParseError(id, completion.text, "no answer line for question");
					}
					answers[id] = parseAnswer(id, request.questions[id], reply);
				}
				return {
					api: this.#backend.api,
					provider: this.#backend.provider,
					model: this.#backend.model,
					answers: answers as JudgmentResult<Q>["answers"],
					usage: completion.usage ?? tokenUsage(0, 0),
				};
			} catch (error) {
				if (!(error instanceof JudgmentParseError) || attempt >= retries) throw error;
			}
		}
	}
}
