/**
 * TypeSafe and OpenRouter use the `{ model, state, questions }` body. Images
 * join `state` without replacing it: TypeSafe as references to a top-level
 * `assets` map (see {@link stateWithImages}), OpenRouter as `image_url` data URL
 * parts of an array. Cloudflare optionally accepts image data URLs in its envelope.
 *
 * - `typesafe`: `POST {baseUrl}/v1/systemone` — TypeSafe and every System One
 *   server (OpenJEV, Kev, self-hosted Clef, OpenCode Zen, Command Code).
 * - `openrouter-decisions`: `POST {baseUrl}/decisions` under OpenRouter's
 *   `/api/alpha`; usage adds the billed `cost` in USD.
 * - `stencil-systemone`: Stencil Cloud's `POST {baseUrl}/v1/systemone`, which
 *   takes the OpenRouter Decisions body whichever provider answers: images ride as
 *   `image_url` parts of `state`, and Cloud refuses TypeSafe's image header (422).
 * - `workers-ai-systemone`: Cloudflare Workers AI's `POST {baseUrl}/{model}`
 *   (`/client/v4/accounts/<account>/ai/run/@cf/cloudflare/clef`, or a proxy
 *   base URL without the placeholder). The body names the model by its last
 *   path segment (`clef`), adds a top-level array of base64 data URLs when
 *   images are supplied, and returns Cloudflare's `{ result, success, errors }`
 *   envelope or, from proxies, the bare System One body. The token travels as
 *   `Authorization: Bearer`; an account id is required only when `baseUrl`
 *   carries `<account>`. Gateway headers (`cf-aig-gateway-id`,
 *   `cf-aig-authorization`) come from the model's configured `headers`.
 * - `liquid-systemone`: Liquid AI's `POST {baseUrl}/decisions/v1/systemone`.
 *   Same body, verbatim model, plus a top-level array of base64 data URLs
 *   when images are supplied.
 * - `nace-systemone`: Nace's Drex at `POST {baseUrl}/v1/systemone`. The
 *   `liquid-systemone` body: Drex rejects TypeSafe's `assets` map, so images
 *   go in a top-level array of base64 data URLs. Drex also rejects any text
 *   holding a base64 media data URL, so each one in `state`, `instructions` or
 *   `criteria` is replaced by a description (see {@link describeMediaDataUrls}).
 * - `ollama-systemone`: local Ollama and Ollama Cloud at
 *   `POST {baseUrl}/v1/systemone`. The same body; images are a top-level array
 *   of bare base64 strings, as Ollama does not accept data URLs. Box questions
 *   are not part of the API.
 * - `subq-systemone`: SubQ Snap at `POST {baseUrl}/v1/systemone`. The same
 *   typed body as System One; images are top-level `{ mediaType, base64 }`
 *   objects rather than assets, data URLs, or `image_url` parts. Box questions
 *   are not part of the API.
 */
import { parseCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { normalizeStencilCloudOrigin } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { subqSystemOneBaseUrl } from "@oh-my-pi/pi-catalog/wire/subq";
import { $env, isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { embeddedImageDataUrl } from "../images/shared";
import type { ImageContent } from "../types";
import {
	type BoxQuestion,
	idMap,
	type JsonValue,
	type JudgmentRequest,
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
	if (!isRecord(state)) return [state, ...items];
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
export function referencedImageAssets(request: JudgmentRequest, assets: JudgmentImageAssets): JudgmentImageAssets {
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

/** The image's bytes as padded standard base64, which strict decoders require. */
function canonicalBase64(image: ImageContent): string {
	return Buffer.from(image.data, "base64").toString("base64");
}

function encodeSystemOneImage(image: ImageContent): SystemOneImageAsset {
	const mimeType = image.mimeType.toLowerCase();
	return {
		type: "image",
		format: mimeType === "image/png" ? "png" : "jpeg",
		data_base64: canonicalBase64(image),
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

/** A System One dialect posting the verbatim request to `path` under the base URL with the key as bearer. */
function systemOneWire(label: string, path: string): JudgmentWire {
	return {
		label,
		path,
		target: (baseUrl, _model, key) => ({ url: `${baseUrl}${path}`, token: key }),
		encode: (request, model) => ({ state: request.state, model, questions: wireQuestions(request.questions) }),
		decode: decodeSystemOne,
	};
}

/** TypeSafe's own route, shared by every System One server. */
export const typesafeWire: JudgmentWire = {
	...systemOneWire("TypeSafe SystemOne", "/v1/systemone"),
	images: { mimeTypes: ["image/png", "image/jpeg"] },
	supportsImageAssets: true,
	imagesRequireOptIn: true,
	imageHeaders: { "TypeSafe-Danger-Zone-Images": "true" },
	ignoresImageDetail: true,
	boxes: true,
	encode(request, model, imageAssets) {
		const suppliedAssets = Object.entries(imageAssets ?? {});
		const images = request.images ?? [];
		if (suppliedAssets.length === 0 && images.length === 0) {
			return { state: request.state, model, questions: wireQuestions(request.questions) };
		}

		const assets: Record<string, SystemOneImageAsset> = Object.fromEntries(
			suppliedAssets.map(([reference, image]) => [reference, encodeSystemOneImage(image)]),
		);
		const references: string[] = [];
		for (const image of images) {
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
function decodePortable(payload: unknown, request: JudgmentRequest): DecodedJudgment | undefined {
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

/**
 * OpenRouter Decisions: System One body under `/api/alpha`. Images follow the state as parts of an array, the one
 * placement every model reads: Gemini Decision rejects parts nested in an object.
 */
export const openrouterDecisionsWire: JudgmentWire = {
	...systemOneWire("OpenRouter Decisions", "/decisions"),
	images: {},
	imagesRequireOptIn: true,
	boxes: true,
	encode(request, model) {
		const imageParts: JsonValue[] = (request.images ?? []).map(image => ({
			type: "image_url",
			image_url: {
				url: embeddedImageDataUrl(image),
				...(image.detail !== undefined ? { detail: image.detail === "original" ? "auto" : image.detail } : {}),
			},
		}));
		let state = request.state;
		if (imageParts.length) state = Array.isArray(state) ? [...state, ...imageParts] : [state, ...imageParts];
		return { state, model, questions: portableQuestions(request.questions) };
	},
	decode: decodePortable,
};

/** Stencil Cloud's System One route: the OpenRouter Decisions dialect posted to `/v1/systemone`. */
export const stencilSystemOneWire: JudgmentWire = {
	...openrouterDecisionsWire,
	label: "Stencil SystemOne",
	path: "/v1/systemone",
	target: (baseUrl, _model, key) => ({ url: `${normalizeStencilCloudOrigin(baseUrl)}/v1/systemone`, token: key }),
};

/** Cloudflare Workers AI decision models (Clef) through the account-scoped `ai/run` route or a proxy. */
export const workersAiWire: JudgmentWire = {
	label: "Workers AI SystemOne",
	path: "/{model}",
	rootHelp: "Keep <account> in the root to fill it from the credential's account ID or CLOUDFLARE_ACCOUNT_ID.",
	// Clef's `images` extension: https://developers.cloudflare.com/workers-ai/models/clef/
	images: {
		mimeTypes: ["image/png", "image/jpeg", "image/webp"],
		maxCount: 4,
		maxBytes: 4 * 1024 * 1024,
		maxTotalBytes: 8 * 1024 * 1024,
		maxPixels: 16_000_000,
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
	encode: (request, model) => ({
		state: request.state,
		model: model.slice(model.lastIndexOf("/") + 1),
		questions: request.questions,
		...(request.images?.length ? { images: request.images.map(embeddedImageDataUrl) } : {}),
	}),
	decode: payload => (isRecord(payload) ? (decodeSystemOne(payload.result) ?? decodeSystemOne(payload)) : undefined),
};

/** The verbatim body plus, when images are supplied, a top-level array of their base64 data URLs. */
function encodeWithImageDataUrls(request: JudgmentRequest, model: string): Record<string, unknown> {
	return {
		state: request.state,
		model,
		questions: wireQuestions(request.questions),
		...(request.images?.length ? { images: request.images.map(embeddedImageDataUrl) } : {}),
	};
}

/** Liquid AI decision models (`d1.2`, `d1.2-ultra`, and the deprecated `d1.1` and `d1-ultra`). */
export const liquidWire: JudgmentWire = {
	...systemOneWire("Liquid SystemOne", "/decisions/v1/systemone"),
	// https://docs.liquid.ai/lfm/models/d1.md#image-requirements: JPEG, PNG and WebP only (the API answers
	// a GIF with 422). The documented 4.5 MB cap covers the whole JSON body; 3 MB of images is 4 MB as
	// base64, leaving room for state and questions.
	images: {
		mimeTypes: ["image/jpeg", "image/png", "image/webp"],
		maxCount: 8,
		maxTotalBytes: 3_000_000,
		maxTotalPatches: 10_000,
	},
	encode: encodeWithImageDataUrls,
};

/**
 * A base64 data URL of an image, audio, video or PDF type, as Drex finds it in any string of `state`,
 * `instructions` or `criteria` (case-insensitive, anywhere in the string, even with an empty payload) to
 * answer 422 `is media (image/png data URL)`. Other types, such as `text/plain`, pass.
 */
const MEDIA_DATA_URL =
	/data:((?:image|audio|video)\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*|application\/pdf)(?:;[^;,\s]*)*;base64,[A-Za-z0-9+/=_-]*/gi;

/** `value` with each media data URL in its strings, never its keys, replaced by `[<type> base64 data URL]`. */
function describeMediaDataUrls(value: unknown): unknown {
	if (typeof value === "string") return value.replace(MEDIA_DATA_URL, "[$1 base64 data URL]");
	if (Array.isArray(value)) return value.map(describeMediaDataUrls);
	if (!isRecord(value)) return value;
	// `fromEntries` defines own properties, so a `__proto__` key stays an ordinary key.
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, describeMediaDataUrls(item)]));
}

/** Nace Drex decision models (`drex-max-v1.1`, `drex-max-finance`, `drex-v2.0`). */
export const naceWire: JudgmentWire = {
	...systemOneWire("Nace SystemOne", "/v1/systemone"),
	// https://console.nace.ai/docs/drex/api-reference/systemone: at most 8 images of at most 40 megapixels,
	// with state, questions and images serialized together at most 4 MiB; 3 MB of images is 4 MB as base64,
	// leaving room for state and questions.
	images: {
		mimeTypes: ["image/png", "image/jpeg", "image/webp"],
		maxCount: 8,
		maxTotalBytes: 3_000_000,
		maxPixels: 40_000_000,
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
};

/**
 * Decision models on a local Ollama server or Ollama Cloud (`clef`, `nimble`).
 * https://docs.ollama.com/api/systemone
 */
export const ollamaWire: JudgmentWire = {
	label: "Ollama SystemOne",
	path: "/v1/systemone",
	// A provider base URL override may name the OpenAI-compatible `/v1` or native `/api` root;
	// System One sits at the server root's `/v1`.
	target: (baseUrl, _model, key) => ({ url: `${baseUrl.replace(/\/(?:v1|api)$/, "")}/v1/systemone`, token: key }),
	decode: decodePortable,
	// The server takes 32 MiB per request including base64 and JSON. Ollama Cloud's tighter bounds are
	// `judgment-image-input` rules.
	images: {
		mimeTypes: ["image/png", "image/jpeg", "image/webp"],
		maxTotalBytes: 23 * 1024 * 1024,
	},
	ignoresImageDetail: true,
	encode: (request, model) => ({
		state: request.state,
		model,
		questions: portableQuestions(request.questions),
		...(request.images?.length ? { images: request.images.map(canonicalBase64) } : {}),
	}),
};

/**
 * SubQ Snap decision models (`subq-snap-1.3`, `subq-snap-latest`, and the
 * retired ids the API routes to 1.3). SubQ posts the System One body to
 * `/v1/systemone` and takes images as `{ mediaType, base64 }` objects rather
 * than TypeSafe's asset map, a data-URL array, or an `image_url` part.
 * https://docs.subq.ai/endpoints/decisions-api
 */
export const subqWire: JudgmentWire = {
	label: "SubQ SystemOne",
	path: "/v1/systemone",
	// A provider base URL override names the chat endpoint, which Snap rows
	// inherit: post beside its `/v1`, not under it.
	target: (baseUrl, _model, key) => ({ url: `${subqSystemOneBaseUrl(baseUrl)}/v1/systemone`, token: key }),
	decode: decodeSystemOne,
	images: {
		mimeTypes: ["image/png", "image/jpeg", "image/webp"],
		maxCount: 16,
		maxBytes: 4 * 1024 * 1024,
		maxTotalBytes: 23 * 1024 * 1024,
	},
	ignoresImageDetail: true,
	encode(request, model) {
		const images = request.images ?? [];
		return {
			state: request.state,
			model,
			questions: wireQuestions(request.questions),
			...(images.length > 0
				? {
						images: images.map(image => ({
							mediaType: image.mimeType.toLowerCase(),
							base64: image.data,
						})),
					}
				: {}),
		};
	},
};
