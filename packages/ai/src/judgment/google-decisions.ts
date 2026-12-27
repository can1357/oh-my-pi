/**
 * Gemini Decisions dialect (`POST {baseUrl}/decisions`, `gemini-decision-1` and `gemini-decision-2`).
 * https://aistudio.google.com/docs/decisions-api
 *
 * The API evaluates up to 1,000 independent `noul`, `choice`, and `score` questions
 * against one shared multimodal `input` (text/JSON, images, audio, video, and PDF
 * documents — inline base64, public HTTP(S)/YouTube URLs, or Gemini Files API URIs)
 * with zero output tokens.
 *
 * Question keys are limited to 64 characters of `[A-Za-z0-9_-]`, which caller
 * ids need not satisfy, so each question travels under its position (`q<index>`)
 * and its answer is read back from the same position. The key goes in
 * `x-goog-api-key`. Billing is input tokens only, so cost is priced from the
 * catalog model.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { hasJudgmentState } from "./media";
import {
	type Answer,
	idMap,
	type JudgmentDocumentProcessing,
	type PreparedJudgmentMedia,
	type Question,
	tokenUsage,
} from "./types";
import { finiteNumber, type JudgmentWire, questionKey } from "./wire";

const GEMINI_FILES_MAX_BYTES = 2_000_000_000;
const GEMINI_INLINE_REQUEST_MAX_BYTES = 100_000_000;
const GEMINI_PDF_INLINE_MAX_BYTES = 50_000_000;

function encodeQuestion(id: string, question: Question): Record<string, unknown> {
	switch (question.type) {
		case "noul": {
			const yes = question.criteria?.true;
			const no = question.criteria?.false;
			if (yes === undefined && no === undefined) return { type: "noul", instructions: question.instructions };
			return {
				type: "noul",
				instructions: question.instructions,
				criteria: {
					...(yes !== undefined && { true_description: yes }),
					...(no !== undefined && { false_description: no }),
				},
			};
		}
		case "choice": {
			const criteria: Record<string, string> = {};
			for (const option in question.criteria) criteria[option] = question.criteria[option] ?? "";
			return { type: "choice", instructions: question.instructions, criteria };
		}
		case "score":
			return { type: "score", instructions: question.instructions, criteria: question.criteria };
		case "box":
			throw new AIError.ValidationError(`Gemini Decisions has no box question type (question "${id}")`);
	}
}

function encodeDocumentProcessing(processing: JudgmentDocumentProcessing): Record<string, unknown> | undefined {
	let startPage: number | undefined;
	let endPage: number | undefined;
	if (processing.pages !== undefined) {
		const pages = processing.pages;
		if (Array.isArray(pages)) {
			const sorted = [...pages].sort((a, b) => a - b);
			const unique = sorted.filter((page, idx) => idx === 0 || page !== sorted[idx - 1]);
			const contiguous = unique.every((page, idx) => idx === 0 || page === unique[idx - 1] + 1);
			if (!contiguous) {
				throw new AIError.ValidationError(
					"Gemini Decisions document processing.pages requires a contiguous 1-based page range ({ start?, end? })",
				);
			}
			startPage = unique[0];
			endPage = unique[unique.length - 1];
		} else {
			const range = pages as { start?: number; end?: number };
			startPage = range.start;
			endPage = range.end;
		}
	}
	const pageOptions: Record<string, unknown> = {
		...(startPage !== undefined && { start_page: startPage }),
		...(endPage !== undefined && { end_page: endPage }),
		...(processing.layers !== undefined && { content_layers: [...processing.layers] }),
	};
	if (Object.keys(pageOptions).length === 0) return undefined;
	return { type: "static", page_options: pageOptions };
}

function encodeMediaBlock(item: PreparedJudgmentMedia): Record<string, unknown> {
	const block: Record<string, unknown> = {
		type: item.type,
		mime_type: item.mimeType,
		...(item.kind === "uri" ? { uri: item.uri } : { data: item.data }),
	};
	if ("resolution" in item && item.resolution !== undefined) {
		block.resolution = item.resolution;
	}
	if (item.type === "document" && item.processing !== undefined) {
		const encodedProcessing = encodeDocumentProcessing(item.processing);
		if (encodedProcessing) block.processing = encodedProcessing;
	}
	return block;
}

/** `value` as a probability map; `undefined` when it is not an object of numbers. */
function probabilityMap(value: unknown): Record<string, number> | undefined {
	if (!isRecord(value)) return undefined;
	const map: Record<string, number> = {};
	for (const key in value) {
		const probability = value[key];
		if (typeof probability !== "number") return undefined;
		map[key] = probability;
	}
	return map;
}

/** The System One answer for one Decisions answer, without its `legend`; `undefined` when malformed. */
function decodeAnswer(entry: Record<string, unknown>): Answer | undefined {
	switch (entry.type) {
		case "noul":
			return typeof entry.noul === "number" ? { type: "noul", noul: entry.noul } : undefined;
		case "choice": {
			const probabilities = probabilityMap(entry.probabilities);
			if (!probabilities || typeof entry.choice !== "string" || typeof entry.confidence !== "number") {
				return undefined;
			}
			return { type: "choice", choice: entry.choice, probabilities, confidence: entry.confidence };
		}
		case "score": {
			const probabilities = probabilityMap(entry.probabilities);
			if (!probabilities || typeof entry.score !== "number" || typeof entry.confidence !== "number") {
				return undefined;
			}
			return { type: "score", score: entry.score, probabilities, confidence: entry.confidence };
		}
		default:
			return undefined;
	}
}

/** The Gemini API's `/v1beta/decisions` route. */
export const googleDecisionsWire: JudgmentWire = {
	capabilities: {
		modalities: {
			image: {
				mimeTypes: [
					"image/png",
					"image/jpeg",
					"image/webp",
					"image/heic",
					"image/heif",
					"image/gif",
					"image/bmp",
					"image/tiff",
				],
				maxBytes: GEMINI_FILES_MAX_BYTES,
				uriKinds: ["https", "google-files"],
				resolutions: ["low", "medium", "high", "ultra_high"],
			},
			audio: {
				mimeTypes: [
					"audio/wav",
					"audio/mp3",
					"audio/mpeg",
					"audio/mp4",
					"audio/aiff",
					"audio/aac",
					"audio/ogg",
					"audio/flac",
					"audio/m4a",
					"audio/opus",
					"audio/webm",
					"audio/l16",
					"audio/alaw",
					"audio/mulaw",
				],
				maxBytes: GEMINI_FILES_MAX_BYTES,
				uriKinds: ["https", "google-files"],
			},
			video: {
				mimeTypes: [
					"video/mp4",
					"video/mpeg",
					"video/mov",
					"video/quicktime",
					"video/avi",
					"video/webm",
					"video/wmv",
					"video/x-flv",
					"video/3gpp",
				],
				maxBytes: GEMINI_FILES_MAX_BYTES,
				uriKinds: ["https", "google-files", "youtube"],
				resolutions: ["low", "medium", "high"],
			},
			document: {
				mimeTypes: ["application/pdf"],
				maxBytes: GEMINI_FILES_MAX_BYTES,
				maxInlineBytes: GEMINI_PDF_INLINE_MAX_BYTES,
				uriKinds: ["https", "google-files"],
				resolutions: ["low", "medium", "high"],
				processingKinds: ["pages", "layers"],
			},
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: true,
		limits: { maxInlineBytes: GEMINI_INLINE_REQUEST_MAX_BYTES },
		upload: "google-files",
	},
	ignoresImageDetail: true,
	target: (baseUrl, _model, key) => ({ url: `${baseUrl}/decisions`, token: key, tokenHeader: "x-goog-api-key" }),
	encode: (request, model) => {
		const stateText = hasJudgmentState(request.state)
			? typeof request.state === "string"
				? request.state
				: JSON.stringify(request.state)
			: undefined;
		const questions: Record<string, unknown> = {};
		let index = 0;
		for (const id in request.questions) questions[questionKey(index++)] = encodeQuestion(id, request.questions[id]);

		let input: unknown;
		if (request.media.length === 0) {
			input = stateText ?? "";
		} else {
			const blocks: Record<string, unknown>[] = [];
			if (stateText !== undefined) blocks.push({ type: "text", text: stateText });
			for (const item of request.media) blocks.push(encodeMediaBlock(item));
			input = blocks;
		}
		return { model, input, questions };
	},
	decode(payload, request) {
		if (!isRecord(payload) || !isRecord(payload.answers)) return undefined;
		const answers: Record<string, Answer> = idMap();
		let index = 0;
		for (const id in request.questions) {
			const entry = payload.answers[questionKey(index++)];
			const answer = isRecord(entry) ? decodeAnswer(entry) : undefined;
			if (answer) answers[id] = answer;
		}
		const usage = isRecord(payload.usage) ? payload.usage : {};
		return {
			model: undefined,
			answers,
			refused: [],
			usage: tokenUsage(finiteNumber(usage.total_input_tokens), finiteNumber(usage.total_output_tokens)),
		};
	},
};
