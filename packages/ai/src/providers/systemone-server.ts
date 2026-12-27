/**
 * Server side of TypeSafe's System One wire format (`POST /v1/systemone` and
 * `POST /alpha/decisions`), served by the auth-gateway so TypeSafe SDKs and
 * omp's own `NativeJudge` can point at the gateway and never hold the real key.
 *
 * Accepts text/JSON `state` (optional when media is provided on a media-only
 * backend), `questions`, inline TypeSafe `assets`, and multimodal attachments
 * (`images`, `audio`, `videos`, `documents`, or ordered `media` — inline base64
 * or HTTP(S) URIs only, never client filesystem paths). Validation failures
 * answer `422` like TypeSafe.
 */
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../error";
import { isEmbeddedImageContent } from "../images/shared";
import { hasJudgmentState, normalizeJudgmentRequest } from "../judgment/media";
import type { CanonicalJudgmentRequest, JudgmentRequest, JudgmentResult } from "../judgment/types";
import type { JudgmentImageAssets } from "../judgment/wire";

const systemOneAssetSchema = type({
	"type?": "'image'",
	format: "'png' | 'jpg' | 'jpeg'",
	data_base64: "string > 0",
	"part?": "never",
});

const systemOneAssetsSchema = type({ "[string]": systemOneAssetSchema }).narrow(
	(assets, context) => !Array.isArray(assets) || context.mustBe("an object map"),
);

const systemOneRequestSchema = type({
	model: "string > 0",
	"state?": "string | object",
	questions: type({ "[string]": { type: "'noul' | 'choice' | 'score' | 'box'", instructions: "string | object" } }),
	"images?": "unknown[]",
	"audio?": "unknown[]",
	"videos?": "unknown[]",
	"documents?": "unknown[]",
	"media?": "unknown[]",
	"assets?": systemOneAssetsSchema,
});

export interface SystemOneParsedRequest {
	modelId: string;
	request: JudgmentRequest;
	canonical: CanonicalJudgmentRequest;
	imageAssets?: JudgmentImageAssets;
}

/** `POST /v1/systemone` response body; `cost` (USD) appears only when the route billed one. */
export interface SystemOneResponseBody {
	model: string;
	answers: JudgmentResult["answers"];
	usage: { input_tokens: number; output_tokens: number; cost?: number };
}

/**
 * Validate the routing-relevant parts of a System One / multimodal judgment request body.
 *
 * @throws {AIError.ValidationError} when required routing fields are missing
 * or malformed, supplied media/image data is invalid, or an asset uses multipart
 * `part`, which this JSON ingress cannot read.
 */
export function parseRequest(body: unknown): SystemOneParsedRequest {
	const parsed = systemOneRequestSchema(body);
	if (parsed instanceof type.errors) throw new AIError.ValidationError(`systemone: ${parsed.summary}`);

	const imageAssets: JudgmentImageAssets | undefined =
		parsed.assets === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(parsed.assets).map(([reference, asset]) => {
						const image = {
							type: "image",
							data: asset.data_base64,
							mimeType: asset.format === "png" ? "image/png" : "image/jpeg",
						};
						if (!isEmbeddedImageContent(image)) {
							throw new AIError.ValidationError(
								`systemone: assets[${JSON.stringify(reference)}] must contain non-empty base64 data`,
							);
						}
						return [reference, image];
					}),
				);

	const candidate = {
		...(parsed.state !== undefined ? { state: parsed.state } : {}),
		questions: parsed.questions,
		...(parsed.images !== undefined ? { images: parsed.images } : {}),
		...(parsed.audio !== undefined ? { audio: parsed.audio } : {}),
		...(parsed.videos !== undefined ? { videos: parsed.videos } : {}),
		...(parsed.documents !== undefined ? { documents: parsed.documents } : {}),
		...(parsed.media !== undefined ? { media: parsed.media } : {}),
	} as JudgmentRequest;

	let canonical: CanonicalJudgmentRequest;
	try {
		canonical = normalizeJudgmentRequest(candidate);
	} catch (error) {
		throw new AIError.ValidationError(
			`systemone: ${error instanceof Error ? error.message.replace(/^judgment:\s*/, "") : String(error)}`,
		);
	}

	if (
		!hasJudgmentState(canonical.state) &&
		canonical.media.length === 0 &&
		Object.keys(imageAssets ?? {}).length === 0
	) {
		throw new AIError.ValidationError("systemone: state or at least one media attachment is required");
	}

	return {
		modelId: parsed.model,
		request: candidate,
		canonical,
		...(imageAssets === undefined ? {} : { imageAssets }),
	};
}

/** Re-encode a judgment result in TypeSafe's response shape. */
export function encodeResponse(result: JudgmentResult): SystemOneResponseBody {
	const usage: SystemOneResponseBody["usage"] = {
		input_tokens: result.usage.input,
		output_tokens: result.usage.output,
	};
	if (result.usage.cost.total > 0) usage.cost = result.usage.cost.total;
	return { model: result.model, answers: result.answers, usage };
}

/** @deprecated Use `noStoreErrorResponse` from `auth-gateway/http`. */
export { noStoreErrorResponse as formatError } from "../auth-gateway/http";
