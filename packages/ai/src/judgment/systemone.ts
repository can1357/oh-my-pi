/**
 * TypeSafe and OpenRouter use the `{ model, state, questions }` body. Media
 * joins `state` without replacing it: TypeSafe carries image references to a
 * top-level `assets` map, OpenRouter carries multimodal state parts (`image_url`,
 * `input_audio`, `video_url`, `file`), and Workers AI / Liquid / Nace / Ollama /
 * SubQ attach top-level modality arrays.
 */
import { parseCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { normalizeStencilCloudOrigin } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { subqSystemOneBaseUrl } from "@oh-my-pi/pi-catalog/wire/subq";
import { $env, isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { embeddedImageDataUrl } from "../images/shared";
import { hasJudgmentState } from "./media";
import {
	type BoxQuestion,
	idMap,
	type JsonValue,
	type JudgmentRequest,
	type PreparedJudgmentMedia,
	type PreparedJudgmentRequest,
	type Question,
	type Questions,
	tokenUsage,
} from "./types";
import { type DecodedJudgment, finiteNumber, type JudgmentImageAssets, type JudgmentWire, questionKey } from "./wire";

function decodeSystemOne(payload: unknown): DecodedJudgment | undefined {
	if (!isRecord(payload) || !isRecord(payload.answers)) return undefined;
	const usage = isRecord(payload.usage) ? payload.usage : {};
	return {
		model: typeof payload.model === "string" ? payload.model : undefined,
		answers: payload.answers,
		refused: refusedQuestions(payload.answers),
		usage: tokenUsage(finiteNumber(usage.input_tokens), finiteNumber(usage.output_tokens), finiteNumber(usage.cost)),
	};
}

/** Ids whose answer is OpenRouter's `{ type: "refusal" }`: the provider declined the question. */
function refusedQuestions(answers: Readonly<Record<string, unknown>>): string[] {
	const refused: string[] = [];
	for (const id in answers) {
		const answer = answers[id];
		if (isRecord(answer) && answer.type === "refusal") refused.push(id);
	}
	return refused;
}

/**
 * `state` with `items` added and every original value kept: arrays gain them at the end, objects
 * under the first free `__omp_judgment_images[_N]` key, and a string root becomes `[state, ...items]`.
 */
function stateWithImages(state: JudgmentRequest["state"], items: readonly JsonValue[]): JudgmentRequest["state"] {
	if (Array.isArray(state)) return [...state, ...items];
	if (!isRecord(state)) return [state ?? "", ...items];
	const baseKey = "__omp_judgment_images";
	let key = baseKey;
	for (let suffix = 1; Object.hasOwn(state, key); suffix++) key = `${baseKey}_${suffix}`;
	return { ...state, [key]: items };
}

function* jsonStrings(value: unknown): Generator<string> {
	if (typeof value === "string") yield value;
	else if (Array.isArray(value)) for (const item of value) yield* jsonStrings(item);
	else if (isRecord(value)) for (const key in value) yield* jsonStrings(value[key]);
}

/**
 * The subset of `assets` that `request` references. TypeSafe substitutes a reference wherever it
 * occurs as text in a string of `state`, a question's `instructions`, or its `criteria` (never in
 * object keys) and rejects a request carrying an unreferenced asset.
 */
export function referencedImageAssets(
	request: Pick<JudgmentRequest, "state" | "questions">,
	assets: JudgmentImageAssets,
): JudgmentImageAssets {
	const pending = new Set(Object.keys(assets));
	const visit = (value: unknown): void => {
		for (const text of jsonStrings(value)) {
			if (pending.size === 0) return;
			for (const reference of pending) if (text.includes(reference)) pending.delete(reference);
		}
	};
	visit(request.state);
	for (const id in request.questions) {
		const question = request.questions[id];
		visit(question.instructions);
		if (question.type !== "box") visit(question.criteria);
	}
	// `fromEntries` defines own properties, so a `__proto__` reference stays an ordinary key.
	return Object.fromEntries(Object.entries(assets).filter(([reference]) => !pending.has(reference)));
}

interface SystemOneImageAsset {
	type: "image";
	format: "png" | "jpeg";
	data_base64: string;
}

/** The media bytes as padded standard base64, which strict decoders require. */
function canonicalBase64(data: string): string {
	return Buffer.from(data, "base64").toString("base64");
}

function inlineDataUrl(item: PreparedJudgmentMedia): string {
	if (item.kind !== "inline") {
		throw new AIError.ValidationError(`System One wire requires inline data for ${item.type}`);
	}
	if (item.type === "image") {
		return embeddedImageDataUrl({ type: "image", data: item.data, mimeType: item.mimeType });
	}
	return `data:${item.mimeType};base64,${item.data}`;
}

function encodeSystemOneImage(image: { data: string; mimeType: string }): SystemOneImageAsset {
	const mimeType = image.mimeType.toLowerCase();
	return {
		type: "image",
		format: mimeType === "image/png" ? "png" : "jpeg",
		data_base64: canonicalBase64(image.data),
	};
}

type WireQuestion = Exclude<Question, BoxQuestion> | Omit<BoxQuestion, "image">;

/** `questions` as System One takes them: a box question's `image` only names the image its edges measure locally. */
function wireQuestions(questions: Questions): Record<string, WireQuestion> {
	const wire: Record<string, WireQuestion> = idMap();
	for (const id in questions) {
		const question = questions[id];
		wire[id] = question.type === "box" ? { type: "box", instructions: question.instructions } : question;
	}
	return wire;
}

/** TypeSafe's own route, shared by every System One server. */
export const typesafeWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${baseUrl}/v1/systemone`, token: key }),
	capabilities: {
		modalities: { image: { mimeTypes: ["image/png", "image/jpeg"] } },
		questionTypes: ["noul", "choice", "score", "box"],
		allowsMediaOnly: false,
		upload: "none",
	},
	supportsImageAssets: true,
	imagesRequireOptIn: true,
	imageHeaders: { "TypeSafe-Danger-Zone-Images": "true" },
	ignoresImageDetail: true,
	decode: decodeSystemOne,
	encode(request, model, imageAssets) {
		const suppliedAssets = Object.entries(imageAssets ?? {});
		const images = request.media.filter(item => item.type === "image");
		if (suppliedAssets.length === 0 && images.length === 0) {
			return { state: request.state, model, questions: wireQuestions(request.questions) };
		}

		const assets: Record<string, SystemOneImageAsset> = Object.fromEntries(
			suppliedAssets.map(([reference, image]) => [reference, encodeSystemOneImage(image)]),
		);
		const references: string[] = [];
		for (const image of images) {
			if (image.kind !== "inline") {
				throw new AIError.ValidationError("TypeSafe System One requires inline image data");
			}
			let reference = crypto.randomUUID();
			while (Object.hasOwn(assets, reference)) reference = crypto.randomUUID();
			assets[reference] = encodeSystemOneImage(image);
			references.push(reference);
		}

		return {
			state: references.length ? stateWithImages(request.state, references) : request.state,
			model,
			questions: wireQuestions(request.questions),
			assets,
		};
	},
};

/** Question ids every OpenRouter decision model and Ollama Cloud take; some (Gemini Decision) reject any other. */
const PORTABLE_QUESTION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether `questions` travel under their positions because an id of theirs is not portable. Ids never reach the model. */
function needsQuestionKeys(questions: Questions): boolean {
	for (const id in questions) if (!PORTABLE_QUESTION_ID.test(id)) return true;
	return false;
}

/** {@link wireQuestions} under ids the server takes: the caller's, or positions when one is not portable. */
function portableQuestions(questions: Questions): Record<string, WireQuestion> {
	const wire = wireQuestions(questions);
	if (!needsQuestionKeys(questions)) return wire;
	const keyed: Record<string, WireQuestion> = {};
	let index = 0;
	for (const id in wire) keyed[questionKey(index++)] = wire[id];
	return keyed;
}

/** Decodes the response to a {@link portableQuestions} request back under the caller's ids. */
function decodePortable(
	payload: unknown,
	request: Pick<PreparedJudgmentRequest, "questions">,
): DecodedJudgment | undefined {
	const decoded = decodeSystemOne(payload);
	if (!decoded || !needsQuestionKeys(request.questions)) return decoded;
	const answers: Record<string, unknown> = idMap();
	let index = 0;
	for (const id in request.questions) {
		const answer = decoded.answers[questionKey(index++)];
		if (answer !== undefined) answers[id] = answer;
	}
	return { ...decoded, answers, refused: refusedQuestions(answers) };
}

const OPENROUTER_AUDIO_FORMATS: Readonly<Record<string, string>> = {
	"audio/wav": "wav",
	"audio/mp3": "mp3",
	"audio/mpeg": "mp3",
	"audio/flac": "flac",
	"audio/ogg": "ogg",
	"audio/opus": "ogg",
	"audio/aac": "aac",
	"audio/webm": "webm",
	"audio/mp4": "m4a",
	"audio/m4a": "m4a",
	"audio/aiff": "aiff",
};

function openRouterMediaPart(item: PreparedJudgmentMedia): JsonValue {
	switch (item.type) {
		case "image":
			return {
				type: "image_url",
				image_url: {
					url: item.kind === "uri" ? item.uri : inlineDataUrl(item),
					...(item.detail !== undefined ? { detail: item.detail === "original" ? "auto" : item.detail } : {}),
				},
			};
		case "audio": {
			if (item.kind !== "inline") {
				throw new AIError.ValidationError("OpenRouter Decisions requires inline base64 audio data");
			}
			const format = OPENROUTER_AUDIO_FORMATS[item.mimeType] ?? item.mimeType.slice("audio/".length);
			return {
				type: "input_audio",
				input_audio: {
					data: item.data,
					format,
				},
			};
		}
		case "video":
			return {
				type: "video_url",
				video_url: {
					url: item.kind === "uri" ? item.uri : inlineDataUrl(item),
				},
			};
		case "document":
			return {
				type: "file",
				file: {
					file_data: item.kind === "uri" ? item.uri : inlineDataUrl(item),
					...(item.filename !== undefined ? { filename: item.filename } : {}),
				},
			};
	}
}

function encodeOpenRouterDecisions(request: PreparedJudgmentRequest, model: string): Record<string, unknown> {
	const mediaParts = request.media.map(openRouterMediaPart);
	let state: unknown = request.state;
	if (mediaParts.length > 0) {
		if (!hasJudgmentState(request.state)) {
			state = mediaParts;
		} else {
			state = Array.isArray(request.state) ? [...request.state, ...mediaParts] : [request.state, ...mediaParts];
		}
	}
	return { state, model, questions: portableQuestions(request.questions) };
}

/**
 * OpenRouter Decisions: System One body under `/api/alpha`. Media parts follow the state as top-level
 * array items, the one placement every model reads: Gemini Decision rejects parts nested in an object.
 */
export const openrouterDecisionsWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${baseUrl}/decisions`, token: key }),
	capabilities: {
		modalities: {
			image: { uriKinds: ["https"], supportsDetail: true },
			audio: { mimeTypes: Object.keys(OPENROUTER_AUDIO_FORMATS) },
			video: {
				mimeTypes: [
					"video/mp4",
					"video/mpeg",
					"video/mov",
					"video/quicktime",
					"video/webm",
					"video/avi",
					"video/x-matroska",
				],
				uriKinds: ["https", "youtube"],
			},
			document: {
				mimeTypes: [
					"application/pdf",
					"text/plain",
					"text/csv",
					"text/markdown",
					"text/html",
					"application/json",
					"application/xml",
					"text/xml",
				],
				uriKinds: ["https"],
			},
		},
		questionTypes: ["noul", "choice", "score", "box"],
		allowsMediaOnly: true,
		forwardsDocumentFilename: true,
		upload: "none",
	},
	imagesRequireOptIn: true,
	encode: encodeOpenRouterDecisions,
	decode: decodePortable,
};

/** Stencil Cloud's System One route: the OpenRouter Decisions dialect posted to `/v1/systemone`. */
export const stencilSystemOneWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${normalizeStencilCloudOrigin(baseUrl)}/v1/systemone`, token: key }),
	capabilities: {
		modalities: {
			image: { supportsDetail: true },
		},
		questionTypes: ["noul", "choice", "score", "box"],
		allowsMediaOnly: false,
		forwardsDocumentFilename: true,
		upload: "none",
	},
	imagesRequireOptIn: true,
	encode: encodeOpenRouterDecisions,
	decode: decodePortable,
};

/** Cloudflare Workers AI decision models (Clef, Clef Flash, Clef Omni) through `ai/run` or a proxy. */
export const workersAiWire: JudgmentWire = {
	// https://developers.cloudflare.com/workers-ai/models/clef/ and /clef-omni/
	capabilities: {
		modalities: {
			image: {
				mimeTypes: ["image/png", "image/jpeg", "image/webp"],
				maxCount: 4,
				maxBytes: 4 * 1024 * 1024,
				maxTotalBytes: 8 * 1024 * 1024,
				maxPixels: 16_000_000,
			},
			audio: {
				mimeTypes: [
					"audio/mpeg",
					"audio/mp3",
					"audio/wav",
					"audio/flac",
					"audio/ogg",
					"audio/opus",
					"audio/aac",
					"audio/webm",
					"audio/mp4",
					"audio/m4a",
				],
				maxCount: 4,
				maxBytes: 8 * 1024 * 1024,
				maxDurationSeconds: 300,
			},
			video: {
				mimeTypes: [
					"video/mp4",
					"video/webm",
					"video/mpeg",
					"video/mov",
					"video/quicktime",
					"video/avi",
					"video/x-matroska",
				],
				maxCount: 2,
				maxBytes: 16 * 1024 * 1024,
				maxDurationSeconds: 60,
			},
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: false,
		preservesCrossModalityOrder: false,
		limits: { maxAudioVideoBytes: 16 * 1024 * 1024 },
		upload: "none",
	},
	target(baseUrl, model, key) {
		const credential = parseCloudflareCredential(key);
		const token = credential?.token ?? key;
		if (!baseUrl.includes("<account>")) {
			return { url: `${baseUrl}/${model}`, token };
		}
		const accountId = credential?.accountId ?? $env.CLOUDFLARE_ACCOUNT_ID?.trim();
		if (!accountId) {
			throw new AIError.ConfigurationError(
				"Cloudflare account ID is required: log in to Cloudflare Workers AI again or set CLOUDFLARE_ACCOUNT_ID",
			);
		}
		return { url: `${baseUrl.replace("<account>", accountId)}/${model}`, token };
	},
	encode(request, model) {
		const images: string[] = [];
		const audio: string[] = [];
		const videos: string[] = [];
		for (const item of request.media) {
			const url = inlineDataUrl(item);
			if (item.type === "image") images.push(url);
			else if (item.type === "audio") audio.push(url);
			else if (item.type === "video") videos.push(url);
		}
		return {
			state: request.state,
			model: model.slice(model.lastIndexOf("/") + 1),
			questions: request.questions,
			...(images.length > 0 ? { images } : {}),
			...(audio.length > 0 ? { audio } : {}),
			...(videos.length > 0 ? { videos } : {}),
		};
	},
	decode: payload => (isRecord(payload) ? (decodeSystemOne(payload.result) ?? decodeSystemOne(payload)) : undefined),
};

/** The verbatim body plus, when images are supplied, a top-level array of their base64 data URLs. */
function encodeWithImageDataUrls(request: PreparedJudgmentRequest, model: string): Record<string, unknown> {
	const images = request.media.filter(item => item.type === "image").map(inlineDataUrl);
	return {
		state: request.state,
		model,
		questions: wireQuestions(request.questions),
		...(images.length > 0 ? { images } : {}),
	};
}

/** Liquid AI decision models (`d1.2`, `d1.2-ultra`, and the deprecated `d1.1` and `d1-ultra`). */
export const liquidWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${baseUrl}/decisions/v1/systemone`, token: key }),
	// https://docs.liquid.ai/lfm/models/d1.md#image-requirements: JPEG, PNG and WebP only.
	capabilities: {
		modalities: {
			image: {
				mimeTypes: ["image/jpeg", "image/png", "image/webp"],
				maxCount: 8,
				maxTotalBytes: 3_000_000,
				maxTotalPatches: 10_000,
			},
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: false,
		upload: "none",
	},
	encode: encodeWithImageDataUrls,
	decode: decodeSystemOne,
};

/**
 * A base64 data URL of an image, audio, video or PDF type, as Drex finds it in any string of `state`,
 * `instructions` or `criteria` to answer 422 `is media (image/png data URL)`.
 */
const MEDIA_DATA_URL =
	/data:((?:image|audio|video)\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*|application\/pdf)(?:;[^;,\s]*)*;base64,[A-Za-z0-9+/=_-]*/gi;

/** `value` with each media data URL in its strings, never its keys, replaced by `[<type> base64 data URL]`. */
function describeMediaDataUrls(value: unknown): unknown {
	if (typeof value === "string") return value.replace(MEDIA_DATA_URL, "[$1 base64 data URL]");
	if (Array.isArray(value)) return value.map(describeMediaDataUrls);
	if (!isRecord(value)) return value;
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describeMediaDataUrls(item)]));
}

/** Nace Drex decision models (`drex-max-v1.1`, `drex-max-finance`, `drex-v2.0`). */
export const naceWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${baseUrl}/v1/systemone`, token: key }),
	capabilities: {
		modalities: {
			image: {
				mimeTypes: ["image/png", "image/jpeg", "image/webp"],
				maxCount: 8,
				maxTotalBytes: 3_000_000,
				maxPixels: 40_000_000,
			},
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: false,
		upload: "none",
	},
	encode: (request, model) =>
		encodeWithImageDataUrls(
			{
				...request,
				state: describeMediaDataUrls(request.state) as JudgmentRequest["state"],
				questions: describeMediaDataUrls(request.questions) as Questions,
			},
			model,
		),
	decode: decodeSystemOne,
};

/**
 * Decision models on a local Ollama server or Ollama Cloud (`clef`, `nimble`).
 * https://docs.ollama.com/api/systemone
 */
export const ollamaWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${baseUrl.replace(/\/(?:v1|api)$/, "")}/v1/systemone`, token: key }),
	decode: decodePortable,
	capabilities: {
		modalities: {
			image: {
				mimeTypes: ["image/png", "image/jpeg", "image/webp"],
				maxTotalBytes: 23 * 1024 * 1024,
			},
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: false,
		upload: "none",
	},
	ignoresImageDetail: true,
	encode: (request, model) => {
		const images = request.media
			.filter(item => item.type === "image")
			.map(item => {
				if (item.kind !== "inline")
					throw new AIError.ValidationError("Ollama System One requires inline image data");
				return canonicalBase64(item.data);
			});
		return {
			state: request.state,
			model,
			questions: portableQuestions(request.questions),
			...(images.length > 0 ? { images } : {}),
		};
	},
};

/**
 * SubQ Snap decision models (`subq-snap-1.3`, `subq-snap-latest`, and the retired ids).
 * https://docs.subq.ai/endpoints/decisions-api
 */
export const subqWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${subqSystemOneBaseUrl(baseUrl)}/v1/systemone`, token: key }),
	decode: decodeSystemOne,
	capabilities: {
		modalities: {
			image: {
				mimeTypes: ["image/png", "image/jpeg", "image/webp"],
				maxCount: 16,
				maxBytes: 4 * 1024 * 1024,
				maxTotalBytes: 23 * 1024 * 1024,
			},
		},
		questionTypes: ["noul", "choice", "score"],
		allowsMediaOnly: false,
		upload: "none",
	},
	ignoresImageDetail: true,
	encode(request, model) {
		const images = request.media.filter(item => item.type === "image");
		return {
			state: request.state,
			model,
			questions: wireQuestions(request.questions),
			...(images.length > 0
				? {
						images: images.map(image => {
							if (image.kind !== "inline") {
								throw new AIError.ValidationError("SubQ System One requires inline image data");
							}
							return {
								mediaType: image.mimeType.toLowerCase(),
								base64: image.data,
							};
						}),
					}
				: {}),
		};
	},
};

function encodeGatewayMediaItem(item: PreparedJudgmentMedia): Record<string, unknown> {
	return {
		type: item.type,
		mimeType: item.mimeType,
		...(item.kind === "uri" ? { uri: item.uri } : { data: item.data }),
		...(item.filename !== undefined ? { filename: item.filename } : {}),
		...(item.type === "image" && item.detail !== undefined ? { detail: item.detail } : {}),
		...("resolution" in item && item.resolution !== undefined ? { resolution: item.resolution } : {}),
		...(item.type === "document" && item.processing !== undefined ? { processing: item.processing } : {}),
	};
}

/**
 * Auth-gateway `pi-native` System One transport (`POST {baseUrl}/v1/systemone`).
 * Sends canonical multimodal attachments and the provider-qualified model ID so the gateway
 * performs provider-specific wire encoding and upstream credential/upload handling server-side.
 */
export const piNativeGatewayWire: JudgmentWire = {
	target: (baseUrl, _model, key) => ({ url: `${baseUrl}/v1/systemone`, token: key }),
	capabilities: {
		modalities: {
			image: { uriKinds: ["https"], supportsDetail: true },
			audio: { uriKinds: ["https"] },
			video: { uriKinds: ["https", "youtube"] },
			document: { uriKinds: ["https"], processingKinds: ["pages", "layers"] },
		},
		questionTypes: ["noul", "choice", "score", "box"],
		allowsMediaOnly: true,
		forwardsDocumentFilename: true,
		upload: "none",
	},
	supportsImageAssets: true,
	decode: decodeSystemOne,
	encode(request, model, imageAssets) {
		const assets: Record<string, SystemOneImageAsset> | undefined =
			imageAssets && Object.keys(imageAssets).length > 0
				? Object.fromEntries(
						Object.entries(imageAssets).map(([reference, image]) => [reference, encodeSystemOneImage(image)]),
					)
				: undefined;
		return {
			...(request.state !== undefined ? { state: request.state } : {}),
			model,
			questions: wireQuestions(request.questions),
			...(request.media.length > 0 ? { media: request.media.map(encodeGatewayMediaItem) } : {}),
			...(assets ? { assets } : {}),
		};
	},
};
