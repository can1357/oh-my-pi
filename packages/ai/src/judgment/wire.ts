/**
 * Wire dialects of the native judgment APIs: how {@link NativeJudge} addresses,
 * encodes, and decodes one request for each API it serves. Internal to the
 * judgment module; `native.ts` maps every judgment API to its dialect.
 */
import type {
	JudgmentMediaAggregateLimits,
	JudgmentMediaInputBounds,
	JudgmentModality,
	JudgmentQuestionKind,
	JudgmentUploadMode,
} from "@oh-my-pi/pi-catalog/compat/judgment-media";
import type { ImageContent, Usage } from "../types";
import type { PreparedJudgmentRequest } from "./types";

/** Where one attempt posts and which token it sends. */
export interface JudgmentTarget {
	url: string;
	token: string;
	/** Header that carries the bare token; unset sends `Authorization: Bearer <token>`. */
	tokenHeader?: string;
}

/** One decoded response. */
export interface DecodedJudgment {
	/** Model that answered, when the response names one. */
	model: string | undefined;
	/** Wire answers keyed by question id; {@link NativeJudge} checks each against its question's type. */
	answers: Readonly<Record<string, unknown>>;
	/** Question ids the model declined to answer. */
	refused: readonly string[];
	usage: Usage;
}

/** Image assets kept separately from judgment state for asset-aware native wires. */
export type JudgmentImageAssets = Readonly<Record<string, ImageContent>>;

/** Protocol-level media and question capabilities of one native judgment wire dialect. */
export interface JudgmentWireCapabilities {
	/** Per-modality transport bounds; absent key means this wire cannot encode that modality. */
	modalities: Readonly<Partial<Record<JudgmentModality, JudgmentMediaInputBounds>>>;
	/** Question primitives this dialect can encode and decode. */
	questionTypes: readonly JudgmentQuestionKind[];
	/** Whether this dialect accepts media-only requests without text/JSON `state`. */
	allowsMediaOnly?: boolean;
	/** Whether cross-modality ordering in `media` is preserved on the wire; defaults to true. */
	preservesCrossModalityOrder?: boolean;
	/** Whether this dialect forwards document `filename` metadata on the wire. */
	forwardsDocumentFilename?: boolean;
	/** Cross-modality aggregate payload limits enforced by the wire protocol. */
	limits?: JudgmentMediaAggregateLimits;
	/** Out-of-band upload transport natively supported by this wire. */
	upload?: JudgmentUploadMode;
}

/** How one judgment API addresses, encodes, and decodes a request. */
export interface JudgmentWire {
	/**
	 * Target of one attempt made with credential `key` against `model`.
	 * Throws when the credential cannot address the endpoint (e.g. no account id).
	 */
	target(baseUrl: string, model: string, key: string): JudgmentTarget;
	/** Request body for `model`, with optional asset context for dialects that preserve references. */
	encode(request: PreparedJudgmentRequest, model: string, imageAssets?: JudgmentImageAssets): Record<string, unknown>;
	/** Protocol-level multimodal and primitive capabilities of this dialect. */
	capabilities: JudgmentWireCapabilities;
	/** Headers this dialect adds to requests that carry images. */
	imageHeaders?: Readonly<Record<string, string>>;
	/** Whether raw asset maps can be transported without loss by this dialect. */
	supportsImageAssets?: boolean;
	/** Whether image support must be enabled explicitly for direct NativeJudge construction. */
	imagesRequireOptIn?: boolean;
	/** Whether this wire drops per-image detail metadata. */
	ignoresImageDetail?: boolean;
	/** The response's answers and usage for `request`; `undefined` when the payload is not this API's response shape. */
	decode(payload: unknown, request: Pick<PreparedJudgmentRequest, "questions">): DecodedJudgment | undefined;
}

/** Wire key of the question at `index` in request order, for dialects that cannot carry its caller id. */
export function questionKey(index: number): string {
	return `q${index}`;
}

/** `value` when it is a finite number. */
export function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
