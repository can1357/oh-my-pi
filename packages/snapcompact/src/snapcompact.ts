/**
 * Snapcompact compaction: archive conversation history as dense bitmap images.
 *
 * Instead of asking an LLM to summarize discarded history, the serialized
 * conversation is rendered into PNG frames using a single font (installed, else the
 * natives' bundled DejaVu Sans Mono subset) that vision
 * models read back directly, like an archivist at a snapcompact frame
 * reader. Frames are `frameSize` wide; their height hugs the text rows
 * actually printed, with a 64px floor for vision processors that reject
 * smaller images.
 *
 * The frame shape is provider-aware. Original choices came from the SQuAD
 * prose evals (`packages/snapcompact`, 200k-token monolithic runs); the
 * spacing choices below come from the tool-result legibility bench
 * (`research/toolbench.py`, real search/read/find output with structure QA),
 * which exposed that the prose-tuned dense cells erase the line numbers and
 * indentation that code/search output depends on:
 *
 * - **Anthropic** (`11on16-bw`): 11px advance (extra
 *   letter-spacing), black ink. On the tool-result bench, tracking the
 *   readable cell beat plain `8on16-bw` (opus-4.8 f1 .806 vs .755) and far
 *   beat the prior dense `6x12-dim` (.351, which fell below the OCR ~16px/char
 *   floor and abstained). Opus 4.7+/Fable/Mythos ingest high-res natively
 *   (2576px edge, 4,784 visual-token cap), so those lines get 1932px frames:
 *   same bill, fewer frames. Older Claude lines downscale past 1568px.
 * - **Google** (`8on22-bw` @2048): 22px pitch (extra line
 *   spacing), black ink. Leading lifted gemini-3.5-flash to f1 .934 vs .807
 *   for `8on16-bw` and .287 for the prior `doc-8on16-sent-dim`. Gemini 3.x
 *   bills a fixed `media_resolution` budget per image (default 1,120 tokens)
 *   regardless of pixels, so the 2048px frame carries more chars at the same
 *   bill.
 * - **OpenAI** (`8on22-bw`): same leading win (gpt-5.5/gpt-5.4-mini). Patch
 *   billing (32px × 1.2, 10k-patch budget at `detail: "original"`) is
 *   area-proportional, so resolution cannot improve chars/$ — 1568 stays.
 *   `detail: "high"` would downgrade (2,500-patch cap); `original` is sent.
 * - **Unknown providers** default to `8on22-bw`. `providerImageBudget` caps
 *   per-request images at the deployment's catalog `image-count-budget`, so
 *   inline imaging cannot flood a request with attachments.
 *
 * The per-frame token estimate follows the reading model's catalog
 * `image-tokenization` rule (its lineage, not the gateway), so Claude behind
 * OpenRouter is billed as Claude and Opus 4.6 under its 1,568-token cap.
 * Models without a lineage rule fall back to the catalog rule for their wire
 * API; a reader with neither costs {@link FRAME_TOKEN_ESTIMATE} per frame.
 *
 * A host that downscales every image before the model reads it (catalog
 * `image-max-edge`, e.g. Cursor) gets frames rendered at that edge instead,
 * so glyphs reach the model at the size they were drawn.
 *
 * Frame generation is local — no LLM call or API key. Glyph appearance
 * depends on the installed font. Rasterization and PNG encoding happen in native
 * code (`renderSnapcompactPng` in `crates/natives/src/snapcompact.rs`).
 * Frames persist in the compaction entry's `preserveData` and are
 * re-attached to the compaction summary message on every context rebuild.
 */

import { type } from "@oh-my-pi/omptype";
import type { Api, ImageContent, Message, Model, TextContent, UserContentBlock } from "@oh-my-pi/pi-ai";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { reachesBudgetedHost } from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { isCatalogEndpointUrl } from "@oh-my-pi/pi-catalog/compat/catalog-endpoint";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import {
	type ImageSize,
	type ImageTokenization,
	type ImageTokenizationTarget,
	imageTokens,
	resolveImageMaxEdge,
	resolveImageTokenization,
	resolveSnapcompactDenseMaxFrameSize,
	resolveSnapcompactFrameSize,
	resolveSnapcompactVariant,
} from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import { resolveImageCountBudget, resolveInlineImageByteBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { renderSnapcompactPng, resolveSnapcompactFont } from "@oh-my-pi/pi-natives";
import { formatGroupedPaths, isRecord, prompt, VERSION, withLoopPhase } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import fileOperationsTemplate from "./prompts/file-operations.md" with { type: "text" };
import snapcompactSummaryPrompt from "./prompts/snapcompact-summary.md" with { type: "text" };
import archiveFormatStalenessTemplate from "./prompts/archive-format-staleness.md" with { type: "text" };

// ============================================================================
// Shapes
// ============================================================================

/** One frame shape: cell geometry, ink, repetition, and size. */
export interface Shape {
	/** Target cell advance in pixels. */
	cellWidth: number;
	/** Target cell pitch in pixels. */
	cellHeight: number;
	/** CJK grids use one cell per glyph; narrower grids use two for wide glyphs. */
	wideCells?: false;
	/** Ink: `sent` cycles six hues at sentence boundaries; `bw` is black. */
	variant: "sent" | "bw";
	/** Print stopwords in dim ink (research `dim`/`sent-dim` variants). */
	stopwordDim?: boolean;
	/** 1/undefined = row-major grid; 2 = two word-wrapped newspaper columns
	 *  (research `doc`). */
	columns?: number;
	/** Each text line is printed this many times; copies after the first sit
	 *  on a pale highlight band (redundancy coding). */
	lineRepeat: number;
	/** Frame edge in pixels. */
	frameSize: number;
	/** Per-frame billed-token estimate for the shape's target provider. */
	frameTokenEstimate: number;
	/** `frameTokenEstimate` comes from a catalog rule measured against provider billing. */
	frameTokensVerified?: boolean;
	/** Resolution hint attached to frame images (OpenAI-only). */
	imageDetail?: ImageContent["detail"];
}

/** Geometry half of a {@link Shape}: everything except provider billing. */
export type ShapeGeometry = Omit<Shape, "frameTokenEstimate" | "frameTokensVerified" | "imageDetail">;

/** Grid variants retain their historical names; all render with one installed face. */
export const SHAPE_VARIANTS = {
	"8x8r-bw": { cellWidth: 8, cellHeight: 8, variant: "bw", lineRepeat: 2, frameSize: 1568 },
	"8x8r-sent": { cellWidth: 8, cellHeight: 8, variant: "sent", lineRepeat: 2, frameSize: 1568 },
	"8x8u-bw": { cellWidth: 8, cellHeight: 8, variant: "bw", lineRepeat: 1, frameSize: 1568 },
	"8x8u-sent": { cellWidth: 8, cellHeight: 8, variant: "sent", lineRepeat: 1, frameSize: 1568 },
	"6x6u-bw": { cellWidth: 6, cellHeight: 6, variant: "bw", lineRepeat: 1, frameSize: 1568 },
	"6x6u-sent": { cellWidth: 6, cellHeight: 6, variant: "sent", lineRepeat: 1, frameSize: 1568 },
	"5x8-bw": { cellWidth: 5, cellHeight: 8, variant: "bw", lineRepeat: 1, frameSize: 2576 },
	"5x8-sent": { cellWidth: 5, cellHeight: 8, variant: "sent", lineRepeat: 1, frameSize: 2576 },
	"6x12-dim": {
		cellWidth: 6,
		cellHeight: 12,
		variant: "bw",
		stopwordDim: true,
		lineRepeat: 1,
		frameSize: 1568,
	},
	"8x13-bw": { cellWidth: 8, cellHeight: 13, variant: "bw", lineRepeat: 1, frameSize: 1568 },
	"8on16-bw": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"8on22-bw": {
		cellWidth: 8,
		cellHeight: 22,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"11on16-bw": {
		cellWidth: 11,
		cellHeight: 16,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"cjk16-bw": {
		wideCells: false,
		cellWidth: 16,
		// Extra leading makes the row direction unambiguous to vision readers.
		cellHeight: 22,
		variant: "bw",
		lineRepeat: 1,
		frameSize: 1568,
	},
	"doc-8on16-bw": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "bw",
		columns: 2,
		lineRepeat: 1,
		frameSize: 1568,
	},
	"doc-8on16-sent": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "sent",
		columns: 2,
		lineRepeat: 1,
		frameSize: 1568,
	},
	"doc-8on16-sent-dim": {
		cellWidth: 8,
		cellHeight: 16,
		variant: "sent",
		stopwordDim: true,
		columns: 2,
		lineRepeat: 1,
		frameSize: 1568,
	},
} as const satisfies Record<string, ShapeGeometry>;

/** Research name of one renderable frame variant. */
export type ShapeVariantName = keyof typeof SHAPE_VARIANTS;

/** All variant names, in declaration order (for settings enums). */
export const SHAPE_VARIANT_NAMES = Object.keys(SHAPE_VARIANTS) as readonly ShapeVariantName[];

/** Runtime guard for variant names loaded from config. */
export function isShapeVariantName(value: unknown): value is ShapeVariantName {
	return typeof value === "string" && value in SHAPE_VARIANTS;
}

/** Smallest configurable frame edge: the renderer's 64px floor, which still
 *  fits at least one row and column of every variant's cell. */
export const MIN_CONFIGURED_FRAME_SIZE = 64;
/** Largest configurable frame edge: the largest any variant renders at. */
export const MAX_CONFIGURED_FRAME_SIZE = 2576;

/** Whether `value` is a frame edge a configured shape may set: an integer in
 *  [{@link MIN_CONFIGURED_FRAME_SIZE}, {@link MAX_CONFIGURED_FRAME_SIZE}]. */
export function isConfigurableFrameSize(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= MIN_CONFIGURED_FRAME_SIZE &&
		value <= MAX_CONFIGURED_FRAME_SIZE
	);
}

/** Wire API families with distinct default shapes and request hints. */
type ApiFamily = "anthropic" | "google" | "openai" | "unknown";

function apiFamily(api?: Api): ApiFamily {
	switch (api) {
		case "anthropic-messages":
		case "bedrock-converse-stream":
			return "anthropic";
		case "openai-completions":
		case "openai-responses":
		case "openai-codex-responses":
		case "azure-openai-responses":
			return "openai";
		case "google-generative-ai":
		case "google-vertex":
			return "google";
		default:
			return "unknown";
	}
}

/**
 * How a reader is billed per frame: its catalog `image-tokenization` rule
 * (the model's lineage, else its wire API's fallback) and the `detail` hint
 * snapcompact sends. OpenAI-family wires send `detail: "original"` (`high`
 * caps the frame at 2,500 patches). Without a rule, every frame costs
 * {@link FRAME_TOKEN_ESTIMATE}.
 */
export interface FrameBilling {
	rule?: ImageTokenization;
	imageDetail?: ImageContent["detail"];
}

/** Resolve the frame billing of `target`. */
export function frameBilling(target: ShapeTarget | undefined): FrameBilling {
	const rule = target ? resolveImageTokenization(target) : undefined;
	const imageDetail = apiFamily(target?.api) === "openai" ? "original" : undefined;
	return { ...(rule && { rule }), ...(imageDetail && { imageDetail }) };
}

/** Identity of a frame price list: equal keys price every frame alike. */
export function frameBillingKey(billing: FrameBilling): string {
	return `${billing.imageDetail ?? "auto"}:${billing.rule ? JSON.stringify(billing.rule) : "ceiling"}`;
}

/** Billed-token estimate for one rendered frame of `size` under `billing`. */
export function frameTokens(billing: FrameBilling, size: ImageSize): number {
	return billing.rule ? imageTokens(billing.rule, size, billing.imageDetail) : FRAME_TOKEN_ESTIMATE;
}

/**
 * Attach the reader's billing to a variant geometry. The square price is a
 * planning bound: shorter frames can bill differently.
 */
function priceShape(base: ShapeGeometry, target: ShapeTarget | undefined): Shape {
	const billing = frameBilling(target);
	const frameTokenEstimate = frameTokens(billing, { width: base.frameSize, height: base.frameSize });
	return {
		...base,
		frameTokenEstimate,
		...(billing.rule?.verified && { frameTokensVerified: true }),
		...(billing.imageDetail && { imageDetail: billing.imageDetail }),
	};
}

/**
 * Per-frame tokens archive sizing charges `shape`: its own price when provider
 * billing verified it, else at least {@link FRAME_TOKEN_ESTIMATE}.
 */
export function plannedFrameTokens(shape: Shape): number {
	return shape.frameTokensVerified
		? shape.frameTokenEstimate
		: Math.max(FRAME_TOKEN_ESTIMATE, shape.frameTokenEstimate);
}

/** Eval-validated shapes, keyed by the provider family they won on. */
export const SHAPES = {
	/** `11on16-bw`: 11px advance (extra tracking), black ink.
	 *  Tool-result legibility bench (real search/read/find output, structure QA)
	 *  on opus-4.8: f1 .806 vs .755 for plain `8on16-bw` and .351 for the prior
	 *  `6x12-dim` default — letter-spacing the readable cell wins; the dense
	 *  6x12 was below the OCR ~16px/char floor and abstained. */
	anthropic: priceShape(SHAPE_VARIANTS["11on16-bw"], { api: "anthropic-messages" }),
	/** `8on22-bw`: 8x13 glyphs on a 22px pitch (extra leading), black ink.
	 *  Tool-result legibility bench on gemini-3.5-flash: f1 .934 vs .807 for
	 *  plain `8on16-bw` and .287 for the prior `doc-8on16-sent-dim`; the
	 *  line-spacing reduces row crowding so line numbers stay legible. */
	google: priceShape(SHAPE_VARIANTS["8on22-bw"], { api: "google-generative-ai" }),
	/** `8on22-bw`: 8x13 glyphs on a 22px pitch (extra leading), black ink.
	 *  Same line-spacing win for OpenAI; bench on gpt-5.5/gpt-5.4-mini showed
	 *  leading lifts recall on the readable cell over plain `8on16-bw`. */
	openai: priceShape(SHAPE_VARIANTS["8on22-bw"], { api: "openai-responses" }),
	/** Original 5x8 X.org shape (pre-shape-table sessions rendered this). */
	legacy: priceShape(SHAPE_VARIANTS["5x8-sent"], { api: "anthropic-messages" }),
} satisfies Record<string, Shape>;

/** In-memory shapes may carry optional keys as `undefined`. */
const ShapeSchema = type({
	cellWidth: "number > 0",
	cellHeight: "number > 0",
	"wideCells?": "false | undefined",
	variant: "'sent' | 'bw'",
	"stopwordDim?": "boolean | undefined",
	"columns?": "1 | 2 | undefined",
	lineRepeat: "number > 0",
	frameSize: "number > 0",
	frameTokenEstimate: "number > 0",
	"frameTokensVerified?": "boolean | undefined",
	"imageDetail?": "'auto' | 'low' | 'high' | 'original' | undefined",
});

/** Runtime guard for shape overrides loaded from config or preserve data. */
export function isShape(value: unknown): value is Shape {
	return ShapeSchema.allows(value);
}

/** Eval-winning variant per wire family (fallback when the catalog has no
 *  `snapcompact-variant` rule for the reader). */
const FAMILY_VARIANT: Record<ApiFamily, ShapeVariantName> = {
	anthropic: "11on16-bw",
	google: "8on22-bw",
	openai: "8on22-bw",
	unknown: "8on22-bw",
};

/** Denser companion variant per family for the foveated archive middle: same
 *  pixels (identical per-frame bill) but a tighter 8px cell, trading some
 *  legibility for ~40% more chars per frame so the least-important middle of a
 *  long archive compresses into fewer frames. */
const FAMILY_VARIANT_LOW: Record<ApiFamily, ShapeVariantName> = {
	anthropic: "8on16-bw",
	google: "8on16-bw",
	openai: "8on16-bw",
	unknown: "8on16-bw",
};

/** One model line's ideal format: variant plus an optional frame-size
 *  override when the line reads larger frames at no extra cost. */
export interface IdealShape {
	variant: ShapeVariantName;
	frameSize?: number;
}

/** Eval-ideal format for a model, from its catalog `snapcompact-variant` and
 *  `snapcompact-frame-size` rules, keyed by the reader's lineage: the wire API
 *  only identifies the gateway, so a Claude served through Vertex or
 *  OpenRouter still reads best with its own shape. A frame size without a grid
 *  rule sizes the wire family's grid, and one outside
 *  {@link isConfigurableFrameSize} leaves the grid's own. Undefined when
 *  unmeasured. */
export function idealShapeVariant(modelId: string, target?: ShapeTarget): IdealShape | undefined {
	const reader = { ...target, id: modelId };
	const pinned = resolveSnapcompactVariant(reader);
	const size = resolveSnapcompactFrameSize(reader);
	const frameSize = isConfigurableFrameSize(size) ? size : undefined;
	const variant = isShapeVariantName(pinned) ? pinned : undefined;
	if (variant === undefined && frameSize === undefined) return undefined;
	const ideal: IdealShape = { variant: variant ?? FAMILY_VARIANT[apiFamily(target?.api)] };
	if (frameSize !== undefined) ideal.frameSize = frameSize;
	return ideal;
}

/** What will read the frames: the model id (shape and billing), the wire API
 *  (request hints, fallback billing), and optionally the host, parsed
 *  identity and configured shape of a built model. */
export interface ShapeTarget {
	api?: Api;
	id?: string;
	provider?: string;
	identity?: ImageTokenizationTarget["identity"];
	snapcompactShape?: Model["snapcompactShape"];
}

/**
 * Pick the frame shape for a reader. An explicit `variant` (anything but
 * `"auto"`) forces that geometry; otherwise the model's configured shape
 * (`snapcompactShape`), else its catalog shape rules, select the shape — and
 * frame size — falling back to the API family's winner when the model is
 * unmeasured. Either way the frame is no wider than the host's catalog
 * `image-max-edge`. Billing (token estimate, detail hint) is computed for
 * the resolved frame size from the model's catalog image rule. Accepts a
 * full pi-ai `Model` or any `{ api, id }` subset.
 */
export function resolveShape(model?: ShapeTarget, variant?: ShapeVariantName | "auto"): Shape {
	if (variant && variant !== "auto") return priceShape(fitHostImageEdge(SHAPE_VARIANTS[variant], model), model);
	const ideal = configuredShape(model) ?? (model?.id ? idealShapeVariant(model.id, model) : undefined);
	const base = SHAPE_VARIANTS[ideal?.variant ?? FAMILY_VARIANT[apiFamily(model?.api)]];
	return priceShape(fitHostImageEdge(ideal?.frameSize ? { ...base, frameSize: ideal.frameSize } : base, model), model);
}

/** The model's configured shape. An unknown variant name is ignored, and a
 *  frame size outside {@link isConfigurableFrameSize} falls back to the
 *  variant's own. */
function configuredShape(target: ShapeTarget | undefined): IdealShape | undefined {
	const configured = target?.snapcompactShape;
	if (!configured || !isShapeVariantName(configured.variant)) return undefined;
	const { frameSize } = configured;
	return isConfigurableFrameSize(frameSize)
		? { variant: configured.variant, frameSize }
		: { variant: configured.variant };
}

/** Shrink `base` to the longest image edge `target`'s host passes to the model. */
function fitHostImageEdge(base: ShapeGeometry, target: ShapeTarget | undefined): ShapeGeometry {
	const maxEdge = target ? resolveImageMaxEdge(target) : undefined;
	return maxEdge !== undefined && base.frameSize > maxEdge ? { ...base, frameSize: maxEdge } : base;
}

const CJK_HEAVY_MIN_WIDE_CHARS = 8;
const CJK_HEAVY_WIDE_RATIO = 0.25;

function isCjkHeavyText(text: string): boolean {
	const chars = normalizedInputChars(text);
	let graphicChars = 0;
	let wideChars = 0;
	for (const ch of chars) {
		if (ch === " " || ch === DIM_ON || ch === DIM_OFF || ch === NEWLINE_GLYPH) continue;
		const cp = ch.codePointAt(0);
		if (cp === undefined || UNRENDERABLE.test(ch)) continue;
		graphicChars++;
		if (isWideCodePoint(cp)) wideChars++;
	}
	return wideChars >= CJK_HEAVY_MIN_WIDE_CHARS && wideChars / graphicChars >= CJK_HEAVY_WIDE_RATIO;
}

/** Pick the reader's grid, using wider cells with extra leading for CJK-heavy text in auto mode. */
export function resolveShapeForText(text: string, model?: ShapeTarget, variant?: ShapeVariantName | "auto"): Shape {
	const shape = resolveShape(model, variant);
	if ((variant === undefined || variant === "auto") && !configuredShape(model) && isCjkHeavyText(text)) {
		return resolveShape(model, "cjk16-bw");
	}
	return shape;
}

/** A shape picked for a text, with its whole-transcript renderability verdict. */
export interface ShapeScan extends RenderabilityScan {
	shape: Shape;
}

/** Select grid geometry and check that a single installed font can cover the text. */
export async function resolveShapeAndScan(
	text: string,
	model?: ShapeTarget,
	variant?: ShapeVariantName | "auto",
): Promise<ShapeScan> {
	return { shape: resolveShapeForText(text, model, variant), ...(await scanRenderability(text)) };
}

// ============================================================================
// Constants
// ============================================================================

/** Legacy frame edge in pixels (the 5x8 shape's eval-validated size). New
 *  shapes carry their own `frameSize`. */
export const FRAME_SIZE = 2576;

/** Default upper bound on archive frames carried per compaction. Sized to hold
 *  ~400k tokens of the high-res Anthropic frame Opus reads (1932px ≈ 5,000
 *  billed tokens each → 80 frames) while staying under the ~100-image
 *  per-request wire cap. Oldest frames are dropped first once the budget is
 *  exceeded (mirrors how iterative text summaries fade the oldest detail); a
 *  caller may pass a lower `maxFrames` upper limit, and per-model context
 *  fitting is handled by the caller's overflow guard. */
export const MAX_FRAMES_DEFAULT = 80;

/** High-quality (legible) frames rendered at each chronological edge of a
 *  foveated archive — the session head (oldest) and the slice just before the
 *  text region (newest) — with the denser low-quality tier filling the middle. */
export const HQ_EDGE_FRAMES = 3;

/** Conservative per-frame token estimate for sizing archives whose frame price
 *  is not billing-verified, and for frames of unknown size — the upper bound
 *  across shapes: high-res Claude frames hit the 4,784 visual-token cap, billed
 *  at +5% margin (ceil(4784 * 1.05)). Keeps the overflow guard from
 *  undercounting a high-res archive at the raised {@link MAX_FRAMES_DEFAULT}. */
export const FRAME_TOKEN_ESTIMATE = 5024;

/** Conservative upper bound for one persisted frame's base64 payload. The
 *  measured high-res Anthropic `8x13`/`11on16` PNG frames sit around 159 KB;
 *  170 KB leaves margin for denser glyph pages without permitting multi-MB
 *  standing request bodies at large context windows. */
export const FRAME_DATA_BYTES_ESTIMATE = 170_000;

/** Frame edge {@link FRAME_DATA_BYTES_ESTIMATE} was measured at. */
const FRAME_DATA_BYTES_EDGE = 1932;

/** Frame payload cap for a deployment without a catalog `inline-image-byte-budget`:
 *  an unmeasured backend can accept the HTTP body and still fail mid-stream
 *  with opaque 5xx errors. Keep this independent from visual-token budgeting:
 *  a 1M-token model can afford 70 images on paper, but not the resulting
 *  ~11 MB JSON payload on every turn. */
export const DEFAULT_FRAME_DATA_BYTES_BUDGET = 3_000_000;

/** Base64 image bytes the archive frames riding every request to `model` may
 *  carry: half the deployment's inline-image byte budget, else
 *  {@link DEFAULT_FRAME_DATA_BYTES_BUDGET}. Frames are the oldest images in the
 *  request, so the send-time byte clamp evicts them first; the other half stays
 *  free for live screenshots. */
export function frameDataBytesBudget(model: Model | undefined): number {
	const inlineBudget = model ? resolveInlineImageByteBudget(model, reachesBudgetedHost(model)) : undefined;
	return inlineBudget === undefined ? DEFAULT_FRAME_DATA_BYTES_BUDGET : Math.floor(inlineBudget / 2);
}

/** Default edge variants whose frames shrink with pixel area. Inkier variants
 *  keep the full {@link FRAME_DATA_BYTES_ESTIMATE} at any frame size. */
const AREA_PRICED_VARIANTS: readonly ShapeGeometry[] = [SHAPE_VARIANTS["8on22-bw"], SHAPE_VARIANTS["11on16-bw"]];

/** Frame-count cap a `budget` of base64 bytes implies for frames rendered by
 *  `shape`. {@link AREA_PRICED_VARIANTS} below {@link FRAME_DATA_BYTES_EDGE} are charged
 *  {@link FRAME_DATA_BYTES_ESTIMATE} scaled by pixel area; every other shape
 *  pays the full estimate. */
export function maxFramesForDataBudget(shape: ShapeGeometry, budget: number): number {
	const areaPriced = AREA_PRICED_VARIANTS.some(
		variant =>
			variant.cellWidth === shape.cellWidth &&
			variant.cellHeight === shape.cellHeight &&
			variant.wideCells === shape.wideCells &&
			variant.variant === shape.variant &&
			variant.stopwordDim === shape.stopwordDim &&
			variant.columns === shape.columns &&
			variant.lineRepeat === shape.lineRepeat,
	);
	const areaRatio = areaPriced ? (shape.frameSize / FRAME_DATA_BYTES_EDGE) ** 2 : 1;
	const frameBytes = Math.min(FRAME_DATA_BYTES_ESTIMATE, Math.ceil(FRAME_DATA_BYTES_ESTIMATE * areaRatio));
	return Math.max(1, Math.floor(budget / frameBytes));
}

/** Base64 byte length for persisted snapcompact frames. */
export function frameDataBytes(frames: readonly Pick<Frame, "data">[]): number {
	return frames.reduce((sum, frame) => sum + frame.data.length, 0);
}

/** Safe floor for a deployment whose catalog rules set no `image-count-budget`
 *  (strictest mainstream measured: Groq ~5). */
export const DEFAULT_PROVIDER_IMAGE_BUDGET = 5;

let fallbackProviderImageBudget = DEFAULT_PROVIDER_IMAGE_BUDGET;

/** Set the budget for a deployment no catalog rule or model entry budgets (models.yml
 *  `fallbackImageCountBudget`): a positive count, `"off"` for no count clamp, or
 *  `undefined` for {@link DEFAULT_PROVIDER_IMAGE_BUDGET}. */
export function setFallbackProviderImageBudget(budget: number | "off" | undefined): void {
	fallbackProviderImageBudget =
		budget === "off" ? Number.POSITIVE_INFINITY : (budget ?? DEFAULT_PROVIDER_IMAGE_BUDGET);
}

/** Most images one request to `model`'s deployment may carry, archive,
 *  system-prompt and tool-result imaging combined. */
export function providerImageBudget(model: Model | undefined): number {
	return (
		(model ? resolveImageCountBudget(model, reachesBudgetedHost(model)) : undefined) ?? fallbackProviderImageBudget
	);
}

/**
 * Archive frame cap for `model`: half its image budget (at least one frame), never above {@link MAX_FRAMES_DEFAULT}.
 * Archive frames are a request's oldest images, so an archive that filled the budget would lose a frame to the
 * eviction of every later screenshot, each loss rewriting the cached prompt from message 0. Half leaves live images
 * the other half.
 */
export function providerFrameBudget(model: Model | undefined): number {
	return Math.min(Math.max(1, Math.floor(providerImageBudget(model) / 2)), MAX_FRAMES_DEFAULT);
}

/** Whether `model` may get a fresh `read` result as frames (catalog `snapcompact-image-reads`, opt-in). */
export function readerImagesReadResults(model: Model): boolean {
	const policy = resolveCatalogPolicy(model).snapcompactImageReads;
	if (policy === true) return true;
	if (policy === "catalog-endpoint") {
		return (
			!model.transport && !getProviderHooks(model.provider)?.stream && isCatalogEndpointUrl(model, model.baseUrl)
		);
	}
	return false;
}

/** Whether `model` reads an archive's kept text in place of its frames (catalog `snapcompact-text-archive`, opt-in). */
export function readerTakesArchiveText(model: Model): boolean {
	return resolveCatalogPolicy(model).snapcompactTextArchive === true;
}

/** Key under `CompactionEntry.preserveData` holding the frame archive. */
export const PRESERVE_KEY = "snapcompact";

// ============================================================================
// Types
// ============================================================================

/** One developed snapcompact frame: a base64 PNG plus its reading geometry. */
export interface Frame {
	/** Base64-encoded PNG. */
	data: string;
	mimeType: string;
	/** Characters per row in the frame grid (per-column width on doc frames). */
	cols: number;
	/** Text rows in the frame grid (unique lines, not repeated copies). */
	rows: number;
	/** Characters actually printed onto this frame. */
	chars: number;
	/** Font label on frames written by the old bundled-font renderer. */
	font?: string;
	/** Shape ink metadata (absent on legacy frames, which used `sent`). */
	variant?: Shape["variant"];
	lineRepeat?: number;
	/** 2 on two-column doc frames; absent on row-major grid frames. */
	columns?: number;
	/** True when stopwords were printed in dim ink. */
	stopwordDim?: boolean;
	/** Resolution hint forwarded to the provider when re-attaching. */
	detail?: ImageContent["detail"];
}

/** Frame archive persisted under `preserveData[PRESERVE_KEY]`. */
export interface Archive {
	/** Rendered frames ordered oldest to newest, re-derived from {@link text}
	 *  each compaction with foveated quality tiers (HQ/LQ/HQ inside the imaged
	 *  middle). May be empty when the whole archive fits in text. */
	frames: Frame[];
	/** Characters currently readable across all frames plus the text regions. */
	totalChars: number;
	/** Characters dropped so far to respect the archive budget. */
	truncatedChars: number;
	/** Full kept archive source (oldest to newest, normalized, bounded to the
	 *  rendered budget) — the single source re-rendered each compaction. */
	text?: string;
	/** Oldest text region kept verbatim around the imaged middle. */
	textHead?: string;
	/** Newest text region kept verbatim around the imaged middle. */
	textTail?: string;
	/** The same history re-rendered for a reader that excludes assistant
	 *  reasoning ({@link SerializeOptions.includeThinking} `false`), when this
	 *  archive carries it. Read through {@link viewWithoutThinking}. */
	withoutThinking?: ArchiveView;
	/** omp version that wrote this archive. A newer runtime uses it to flag
	 *  archived tool calls that may use outdated tool formats
	 *  (see {@link archiveFormatStalenessNote}). Absent on legacy archives. */
	runtimeVersion?: string;
}

/** What a reader gets for one compaction: the summary text and the archive it introduces. */
export interface ArchiveView {
	summary: string;
	archive: Archive;
}

export interface Geometry {
	/** Characters per row (per-column line width when `columns === 2`). */
	cols: number;
	rows: number;
	/** Characters that fit one frame (nominal upper bound on doc shapes,
	 *  where real consumption is wrap-dependent). */
	capacity: number;
}

export interface Options<TMessage = Message> extends SerializeOptions {
	/** App-level message transformer (same contract as agent-core's `SummaryOptions.convertToLlm`). */
	convertToLlm?: ConvertToLlm<TMessage>;
	/** Model whose provider API and id select the frame shape. */
	model?: ShapeTarget;
	/** Explicit shape override; wins over `model`. */
	shape?: Shape;
	/** Frame edge in pixels. Defaults to the shape's `frameSize`. */
	frameSize?: number;
	/** Upper limit on archive frames; clamped to (and defaulting to) {@link MAX_FRAMES_DEFAULT}. */
	maxFrames?: number;
}

/** Result of rendering one frame. */
export interface RenderedFrame {
	/** Base64-encoded PNG, as returned by the native renderer. */
	data: string;
	cols: number;
	rows: number;
	/** Characters printed (ink toggles excluded; input may be shorter than capacity). */
	chars: number;
}

// ============================================================================
// Compaction data contracts
// ============================================================================

export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

export interface CompactionPreparation<TMessage = Message> {
	/** UUID of first entry to keep. */
	firstKeptEntryId: string;
	/** Messages that will be archived and discarded. */
	messagesToSummarize: TMessage[];
	/** Messages that will be archived as the split-turn prefix, if any. */
	turnPrefixMessages: TMessage[];
	tokensBefore: number;
	/** Summary from previous compaction, for continuity when no prior snapcompact archive exists. */
	previousSummary?: string;
	/** Preserved opaque compaction payload from the previous compaction, if any. */
	previousPreserveData?: Record<string, unknown>;
	/** File operations extracted by the host agent. */
	fileOps: FileOperations;
}

export interface CompactionResult<T = CompactionDetails> {
	summary: string;
	shortSummary?: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	details?: T;
	preserveData?: Record<string, unknown>;
}

export type ConvertToLlm<TMessage = Message> = (messages: TMessage[]) => Message[];

function defaultConvertToLlm<TMessage>(messages: TMessage[]): Message[] {
	return messages as unknown as Message[];
}

// ============================================================================
// File operation helpers
// ============================================================================

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}
const URL_SCHEME_RE = /[a-z][a-z0-9+.-]*:\/\//i;

export function isUrlSchemePath(path: string): boolean {
	return URL_SCHEME_RE.test(path);
}

export function computeFileLists(fileOps: FileOperations): CompactionDetails {
	const modified = new Set([...fileOps.edited, ...fileOps.written].filter(file => !isUrlSchemePath(file)));
	const readFiles = [...fileOps.read].filter(file => !isUrlSchemePath(file) && !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles, modifiedFiles };
}

/**
 * Format file operations as one `<files>` tag: a grouped, prefix-folded
 * directory tree (find-tool shape) with a ` (Read)` / ` (Write)` / ` (RW)`
 * marker per file. `readSet` is the cumulative read set (`fileOps.read`),
 * used to tell modified files that were also read (RW) from blind writes.
 */
const FILE_OPERATION_SUMMARY_LIMIT = 20;

function stripFileOperationTags(summary: string): string {
	// Legacy <read-files>/<modified-files> tags are still stripped so summaries
	// written before the combined <files> tag self-heal on the next compaction.
	return summary
		.replace(/<files>[\s\S]*?<\/files>\s*/g, "")
		.replace(/<read-files>[\s\S]*?<\/read-files>\s*/g, "")
		.replace(/<modified-files>[\s\S]*?<\/modified-files>\s*/g, "")
		.trimEnd();
}

function formatFileList(readFiles: string[], modifiedFiles: string[], readSet?: ReadonlySet<string>): string {
	if (readFiles.length === 0 && modifiedFiles.length === 0) return "";
	const mode = new Map<string, "Read" | "Write" | "RW">();
	for (const file of readFiles) mode.set(file, "Read");
	for (const file of modifiedFiles) mode.set(file, readSet?.has(file) ? "RW" : "Write");
	const all = [...mode.keys()].sort();
	let files = formatGroupedPaths(all.slice(0, FILE_OPERATION_SUMMARY_LIMIT), path => ` (${mode.get(path)})`);
	if (all.length > FILE_OPERATION_SUMMARY_LIMIT) {
		files += `\n[…${all.length - FILE_OPERATION_SUMMARY_LIMIT} files elided…]`;
	}
	return files;
}

function formatFileOperations(readFiles: string[], modifiedFiles: string[], readSet?: ReadonlySet<string>): string {
	const files = formatFileList(readFiles, modifiedFiles, readSet);
	return files.length > 0 ? prompt.render(fileOperationsTemplate, { files }) : "";
}

export function upsertFileOperations(
	summary: string,
	readFiles: string[],
	modifiedFiles: string[],
	readSet?: ReadonlySet<string>,
): string {
	const baseSummary = stripFileOperationTags(summary);
	const fileOperations = formatFileOperations(readFiles, modifiedFiles, readSet);
	if (!fileOperations) return baseSummary;
	if (!baseSummary) return fileOperations;
	return `${baseSummary}\n\n${fileOperations}`;
}

// ============================================================================
// Message serialization
// ============================================================================

/** Default per-tool-result character cap in serialized history. */
export const TOOL_RESULT_MAX_CHARS = 2000;

/** Default per-argument-value character cap inside serialized tool calls
 *  (write/edit bodies otherwise dump whole files into the archive). */
export const TOOL_ARG_MAX_CHARS = 500;

/** Default character cap across one tool call's full serialized argument list. */
export const TOOL_CALL_MAX_CHARS = 2000;

/** Default fraction of a truncation budget spent on the head; the remainder
 *  keeps the tail, where command errors and test failures usually land. */
export const TRUNCATE_HEAD_RATIO = 0.6;

/** Zero-width ink toggles understood by the native renderer (shift-out/in):
 *  text between them prints in dim gray ink without occupying a cell. */
export const DIM_ON = "\u000e";
export const DIM_OFF = "\u000f";

/** Character budgets applied while serializing discarded history for frame
 *  rendering. Pass `Infinity` to disable an individual cap. */
export interface SerializeOptions {
	/** Per-tool-result cap. Defaults to {@link TOOL_RESULT_MAX_CHARS}. */
	toolResultMaxChars?: number;
	/** Per-argument-value cap. Defaults to {@link TOOL_ARG_MAX_CHARS}. */
	toolArgMaxChars?: number;
	/** Whole-argument-list cap per call. Defaults to {@link TOOL_CALL_MAX_CHARS}. */
	toolCallMaxChars?: number;
	/** Head share of each budget, clamped to [0, 1]. Defaults to {@link TRUNCATE_HEAD_RATIO}. */
	truncateHeadRatio?: number;
	/** Print tool-result text in dim gray ink so archived conversation reads
	 *  louder than archived tool noise. Defaults to `true`. */
	dimToolResults?: boolean;
	/** Serialize assistant reasoning as `¶think:` sections. Defaults to `true`.
	 *  Callers archiving for a reader whose classifier refuses quoted reasoning
	 *  ({@link readerIncludesThinking} `false`) set this `false`:
	 *  the archive frames are replayed as text into every later request, and
	 *  reasoning rendered back to Claude trips its `reasoning_extraction`
	 *  classifier (issue #6093). */
	includeThinking?: boolean;
}

/** Keep the head and tail of `text`, eliding the middle beyond `maxChars`. */
function truncateForSummary(text: string, maxChars: number, headRatio: number): string {
	if (text.length <= maxChars) return text;
	const ratio = Math.min(Math.max(headRatio, 0), 1);
	const headChars = Math.round(maxChars * ratio);
	const tailChars = maxChars - headChars;
	const elided = text.length - maxChars;
	const tail = tailChars > 0 ? text.slice(-tailChars) : "";
	return `${text.slice(0, headChars)} […${elided}ch elided…] ${tail}`;
}

/** One elision marker as emitted by {@link truncateForSummary} (Unicode
 *  ellipses) or as persisted after `normalize()` (ASCII dots). */
const ELIDED_MARKER = String.raw`\[(?:…|\.{3})\d+ch elided(?:…|\.{3})\]`;

/** Unquoted RFC 2045 token used as a media-type parameter name or value.
 *  Quoted-string values (RFC 822) are out of scope. */
const MEDIA_TYPE_TOKEN = String.raw`[\w!#$%&'*+.^|~-]+`;

/** An inline base64 data URL. The payload may be empty or carry one embedded
 *  elision marker so fragments left by pre-guard slices — including a cut
 *  landing exactly on `;base64,` — still match. RFC 2397 allows `*( ";" parameter )`
 *  between type/subtype and the terminal `;base64`; unquoted tokens are matched,
 *  quoted-string values are out of scope. `data:` and `base64` match
 *  case-insensitively (`gi`). Matching starts at `data:`; Markdown wrappers are
 *  recovered by {@link adjacentMarkdownOpenerStart} after each hit. */
const DATA_URL_ATOM = new RegExp(
	String.raw`data:([A-Za-z][\w.+-]*\/[\w.+-]+(?:;${MEDIA_TYPE_TOKEN}=${MEDIA_TYPE_TOKEN})*);base64,` +
		String.raw`([A-Za-z0-9+/=]*(?:\s*${ELIDED_MARKER}\s*[A-Za-z0-9+/=]*)?)` +
		String.raw`(\s*\))?`,
	"gi",
);

const ELIDED_MARKER_RE = new RegExp(String.raw`\s*${ELIDED_MARKER}\s*`);
const MARKDOWN_WHITESPACE_CHAR = /\s/;

/** Canonical base64: 4-char groups with valid terminal padding. */
const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/;

/** A non-canonical payload at least this long is a damaged fragment of a real
 *  data URL (e.g. an archive head cut mid-payload by a structure-blind slice),
 *  not a prose mention like `data:image/png;base64,abc`. */
const DAMAGED_PAYLOAD_MIN_CHARS = 40;

/** Context for {@link elideDataUrls}. `source` text is intact (never sliced),
 *  so a short non-canonical payload is a prose mention and stays untouched.
 *  `archive` text may have been cut by pre-guard structure-blind slices at
 *  any offset — even 0–39 chars past `;base64,` — so every recognized prefix
 *  is suspect and is always elided. */
type DataUrlContext = "source" | "archive";

/** Start of `!?[label](\s*` immediately before `dataIndex`, or `undefined`.
 *  The opener must lie in `[cursor, dataIndex)`. Nested `[` in the label is
 *  kept (the old `[^\]\n]*` class allowed it) by taking the earliest `[` after
 *  a prior `]`, newline, or `cursor`; the scan never walks already-emitted
 *  text, so repeated `](data:...)` stays linear. */
function adjacentMarkdownOpenerStart(text: string, dataIndex: number, cursor: number): number | undefined {
	let i = dataIndex;
	while (i > cursor && MARKDOWN_WHITESPACE_CHAR.test(text.charAt(i - 1))) i--;
	// `](` and any following whitespace must sit in [cursor, dataIndex).
	if (i - 2 < cursor || text.charAt(i - 1) !== "(" || text.charAt(i - 2) !== "]") return undefined;
	let opener = -1;
	for (let j = i - 3; j >= cursor; j--) {
		const c = text.charAt(j);
		if (c === "]" || c === "\n") break;
		if (c === "[") opener = j;
	}
	if (opener < 0) return undefined;
	return opener > cursor && text.charAt(opener - 1) === "!" ? opener - 1 : opener;
}

/** Replace every inline base64 data URL atomically with a deterministic
 *  placeholder. A character cap that slices inside a base64 payload leaves a
 *  recognizable image reference that can never decode; OpenAI-dialect
 *  providers reject such requests as invalid image input, and because the
 *  corrupted text persists in the archive the session re-fails on every later
 *  request. The payload is worthless to a model as text, so the whole atom —
 *  Markdown wrapper included — collapses to its metadata. Payloads already
 *  carrying an elision marker, and non-canonical fragments left by pre-guard
 *  slices, are healed the same way.
 *
 *  The placeholder's `<mime>` is the media type as written: type/subtype plus
 *  any unquoted RFC 2397 `;parameter=value` segments, original case preserved.
 *  Parameters are kept rather than stripped to a bare type/subtype so charset
 *  (and similar) remain visible after elision and the label stays a pure
 *  function of the captured text. */
function elideDataUrls(text: string, context: DataUrlContext = "source"): string {
	if (!/;base64,/i.test(text)) return text;
	DATA_URL_ATOM.lastIndex = 0;
	let match = DATA_URL_ATOM.exec(text);
	if (match === null) return text;
	const out: string[] = [];
	let cursor = 0;
	while (match !== null) {
		const urlStart = match.index;
		const urlEnd = urlStart + match[0].length;
		const mime = match[1] ?? "";
		const payload = match[2] ?? "";
		const closer = match[3];
		const marker = ELIDED_MARKER_RE.exec(payload);
		const isAtom =
			context === "archive" ||
			marker !== null ||
			CANONICAL_BASE64.test(payload) ||
			payload.length >= DAMAGED_PAYLOAD_MIN_CHARS;
		if (!isAtom) {
			// Advance through short prose too, so a later wrapper cannot swallow
			// a data URL already copied out of its Markdown label.
			out.push(text.slice(cursor, urlEnd));
			cursor = urlEnd;
		} else {
			const b64Chars = marker
				? payload.length - marker[0].length + Number(/\d+/.exec(marker[0])?.[0] ?? 0)
				: payload.length;
			const placeholder = `[data URL omitted: ${mime}, ${b64Chars} base64 chars]`;
			const foundOpener = adjacentMarkdownOpenerStart(text, urlStart, cursor);
			const openerStart = foundOpener !== undefined && foundOpener >= cursor ? foundOpener : undefined;
			const emitStart = openerStart ?? urlStart;
			out.push(text.slice(cursor, emitStart));
			// Swallow the Markdown wrapper only when both delimiters matched;
			// otherwise re-emit whichever half was captured untouched. An opener
			// that starts before the already-emitted cursor would overlap a prior
			// replacement, so that URL is treated as bare.
			if (openerStart !== undefined && closer !== undefined) {
				out.push(placeholder);
			} else {
				const opener = openerStart !== undefined ? text.slice(openerStart, urlStart) : "";
				out.push(opener, placeholder, closer ?? "");
			}
			cursor = urlEnd;
		}
		match = DATA_URL_ATOM.exec(text);
	}
	out.push(text.slice(cursor));
	return out.join("");
}

const DIM_MARKERS = /[\u000e\u000f]/g;

/** Plain-text history kept verbatim at each chronological edge, in HQ-frame-
 *  capacity units per edge. One page at the start and one at the end preserves
 *  high-fidelity context around the imaged middle while keeping the total text
 *  budget equal to the prior 2-page tail-only scheme. */
const TEXT_EDGE_PAGES = 1;

/** Normalized archive text → plain text: drop zero-width dim toggles and
 *  print newline glyphs as real newlines. */
function toPlainText(text: string): string {
	return stripDimMarkers(text).replaceAll(NEWLINE_GLYPH, "\n");
}

/** Strip stray ink toggles from raw content so it cannot forge dim spans. */
function stripDimMarkers(text: string): string {
	return text.replace(DIM_MARKERS, "");
}

export function serializeConversation(messages: Message[], options?: SerializeOptions): string {
	const toolResultMaxChars = options?.toolResultMaxChars ?? TOOL_RESULT_MAX_CHARS;
	const toolArgMaxChars = options?.toolArgMaxChars ?? TOOL_ARG_MAX_CHARS;
	const toolCallMaxChars = options?.toolCallMaxChars ?? TOOL_CALL_MAX_CHARS;
	const headRatio = options?.truncateHeadRatio ?? TRUNCATE_HEAD_RATIO;
	const dimToolResults = options?.dimToolResults !== false;
	const includeThinking = options?.includeThinking !== false;
	const parts: string[] = [];
	let lastPrefix: string | null = null;

	const pushPart = (prefix: string, content: string) => {
		const lastIndex = parts.length - 1;
		if (lastIndex >= 0 && lastPrefix === prefix) {
			const sep = parts[lastIndex].endsWith("\n") || content.startsWith("\n") ? "" : "\n";
			parts[lastIndex] += sep + content;
		} else {
			parts.push(prefix + content);
			lastPrefix = prefix;
		}
	};

	// Pair calls and results by position, using IDs only to select among pending
	// calls. Old Ollama turns reused IDs, so a global ID lookup can attach an
	// orphan or a later result to the wrong call. Occurrence indices also keep
	// repeated message objects distinct. Each result is consumed at most once.
	const resultByCall = new Map<number, number>();
	const pairedResults = new Set<number>();
	const uselessCalls = new Set<number>();
	const pendingCalls = new Map<string, number[]>();
	const resultTexts: string[] = [];
	const takePendingCall = (toolCallId: string): number | undefined => {
		const queue = pendingCalls.get(toolCallId);
		const call = queue?.shift();
		if (queue?.length === 0) pendingCalls.delete(toolCallId);
		return call;
	};
	let callIndex = 0;
	for (const msg of messages) {
		if (msg.role === "assistant") {
			// An unanswered call must not steal a result from a later turn reusing
			// its ID. Parallel calls in this turn retain their local FIFO window.
			pendingCalls.clear();
			for (const block of msg.content) {
				if (block.type !== "toolCall") continue;
				const queue = pendingCalls.get(block.id) ?? [];
				queue.push(callIndex++);
				pendingCalls.set(block.id, queue);
			}
			continue;
		}
		if (msg.role !== "toolResult") continue;
		const resultIndex = resultTexts.push(joinTextContent(msg.content, "")) - 1;
		const call = takePendingCall(msg.toolCallId);
		if (msg.useless === true && msg.isError !== true) {
			pairedResults.add(resultIndex);
			if (call !== undefined) uselessCalls.add(call);
			continue;
		}
		if (call === undefined || !resultTexts[resultIndex]) continue;
		resultByCall.set(call, resultIndex);
		pairedResults.add(resultIndex);
	}

	// Wrap a raw tool-result body in an `<out>` block, dimming only the body so
	// the frame coloring keeps scope markers and calls loud.
	const renderResultBlock = (rawText: string): string => {
		const body = truncateForSummary(elideDataUrls(stripDimMarkers(rawText)), toolResultMaxChars, headRatio);
		return `<out>\n${dimToolResults ? `${DIM_ON}${body}${DIM_OFF}` : body}\n</out>`;
	};

	let renderCallIndex = 0;
	let renderResultIndex = 0;
	for (const msg of messages) {
		if (msg.role === "user") {
			const content =
				typeof msg.content === "string"
					? msg.content
					: msg.content
							.filter((content): content is { type: "text"; text: string } => content.type === "text")
							.map(content => content.text)
							.join("");
			if (content) pushPart("¶user:", stripDimMarkers(content));
		} else if (msg.role === "assistant") {
			// Stream blocks in content order: buffer thinking/text, then flush a
			// separate section for each block type right before each tool call.
			let pendingThinking: string[] = [];
			let pendingText: string[] = [];
			const flushAssistant = () => {
				if (pendingThinking.length > 0) {
					pushPart("¶think:", pendingThinking.join("\n"));
				}
				if (pendingText.length > 0) {
					pushPart("¶ai:", pendingText.join("\n"));
				}
				pendingThinking = [];
				pendingText = [];
			};

			for (const block of msg.content) {
				if (block.type === "text") {
					const text = stripDimMarkers(block.text);
					if (text.trim()) pendingText.push(text);
				} else if (block.type === "thinking") {
					if (!includeThinking) continue;
					const thinking = stripDimMarkers(block.thinking);
					if (thinking.trim()) pendingThinking.push(thinking);
				} else if (block.type === "toolCall") {
					const renderedCallIndex = renderCallIndex++;
					if (uselessCalls.has(renderedCallIndex)) continue;
					flushAssistant();
					const args = block.arguments as Record<string, unknown>;
					// Prefer the harness-derived intent, else the raw intent arg; render it as
					// a one-line `//comment` and drop it from the args below.
					const rawIntent =
						typeof block.intent === "string"
							? block.intent
							: typeof args[INTENT_FIELD] === "string"
								? (args[INTENT_FIELD] as string)
								: "";
					const intent = stripDimMarkers(rawIntent).replace(/\s+/g, " ").trim();
					const argsStr = truncateForSummary(
						Object.entries(args)
							.filter(([key]) => key !== INTENT_FIELD)
							.map(
								([key, value]) =>
									`${key}=${truncateForSummary(elideDataUrls(JSON.stringify(value) ?? "undefined"), toolArgMaxChars, headRatio)}`,
							)
							.join(", "),
						toolCallMaxChars,
						headRatio,
					);
					const lines: string[] = [];
					let firstLine = `${block.name}(${argsStr})`;
					if (intent) {
						firstLine += `//${intent}`;
					}
					lines.push(firstLine);
					const resultIndex = resultByCall.get(renderedCallIndex);
					if (resultIndex !== undefined) lines.push(renderResultBlock(resultTexts[resultIndex]!));
					pushPart("¶call:", lines.join("\n"));
				}
			}
			flushAssistant();
		} else if (msg.role === "toolResult") {
			const resultIndex = renderResultIndex++;
			// Paired results already merged into their call above; only non-empty
			// orphans (call archived outside this window) render standalone.
			if (pairedResults.has(resultIndex)) continue;
			const text = resultTexts[resultIndex]!;
			if (text) pushPart("¶call:", `\n${renderResultBlock(text)}`);
		}
	}

	return parts.join("\n\n");
}

// ============================================================================
// Preserve-data helpers
// ============================================================================

/** Provider-native compaction payloads a snapcompact pass supersedes. */
const PROVIDER_COMPACTION_PRESERVE_KEYS = ["openaiRemoteCompaction", "anthropicCompaction"] as const;

function stripProviderCompactionPreserveData(
	preserveData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!preserveData || !PROVIDER_COMPACTION_PRESERVE_KEYS.some(key => key in preserveData)) {
		return preserveData;
	}
	const { openaiRemoteCompaction: _openai, anthropicCompaction: _anthropic, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

// ============================================================================
// Text normalization
// ============================================================================

/** Punctuation and symbol folds applied before the NFKD fallback in
 *  {@link normalize}: quotes, dashes, bullets, arrows, and dot leaders that
 *  have no compatibility decomposition (or one that is itself non-ASCII). */
const CHAR_FOLD: Record<string, string> = {
	// Quotation marks and primes.
	"\u2018": "'",
	"\u2019": "'",
	"\u201a": "'",
	"\u201b": "'",
	"\u201c": '"',
	"\u201d": '"',
	"\u201e": '"',
	"\u2032": "'",
	"\u2033": '"',
	"\u2035": "'",
	"\u2036": '"',
	"\u2039": "<",
	"\u203a": ">",
	// Dashes, hyphens, and the fraction slash NFKD leaves in vulgar fractions.
	"\u2010": "-",
	"\u2011": "-",
	"\u2012": "-",
	"\u2013": "-",
	"\u2014": "-",
	"\u2015": "-",
	"\u2212": "-",
	"\u2044": "/",
	// Dot leaders and ellipses.
	"\u2024": ".",
	"\u2025": "..",
	"\u2026": "...",
	"\u22ef": "...",
	// Bullets.
	"\u2022": "*",
	"\u2023": "*",
	"\u2043": "-",
	"\u2219": "*",
	"\u25cf": "*",
	"\u25a0": "*",
	"\u25aa": "*",
	// Arrows.
	"\u2190": "<-",
	"\u2191": "^",
	"\u2192": "->",
	"\u2193": "v",
	"\u2194": "<->",
	"\u21d0": "<=",
	"\u21d2": "=>",
	"\u21d4": "<=>",
	// Check marks and crosses.
	"\u2713": "v",
	"\u2714": "v",
	"\u2717": "x",
	"\u2718": "x",
};

/** Printed in place of newline runs: the native renderer fills this cell
 *  entirely with pitch-black ink, so line structure survives whitespace
 *  collapsing at a one-cell cost. */
export const NEWLINE_GLYPH = "\u2588";

/** Private-use glyphs (including Nerd Font icons) have no portable meaning. */
const PRIVATE_USE = /\p{Co}+/gu;

/** Collapsed in one pass: whitespace plus zero-width format characters (ZWSP,
 *  BOM, directional marks — JS `\s` already counts BOM as whitespace, so they
 *  must fold here, before the per-character pass). */
const COLLAPSIBLE = /[\s\p{Cf}]+/gu;

/** Runs carrying one of these collapse to {@link NEWLINE_GLYPH}. */
const LINE_BREAK = /[\n\r\u2028\u2029]/;

/** Leading/trailing spaces or newline glyphs add no information to a frame. */
const EDGE_RUNS = /^[ \u2588]+|[ \u2588]+$/g;

/** Control characters that aren't used as layout markers are stripped. */
const CONTROL_CHAR = /\p{Cc}/u;
/** Scalars the fixed-cell renderer cannot represent as standalone glyphs. */
const UNRENDERABLE = /[\p{Cc}\p{Mn}\p{Me}\p{Cs}\p{Noncharacter_Code_Point}]/u;

/** Marks removed when deriving an ASCII compatibility fold. */
const COMBINING_MARKS = /\p{M}+/gu;

/** Status-like pictographs that carry meaning in tool output; all other emoji
 *  pictographs drop instead of burning cells as `?`. */
const EMOJI_FOLD: Record<string, string> = {
	"✅": "[OK]",
	"☑": "[OK]",
	"✔": "[OK]",
	"❌": "[FAIL]",
	"❎": "[FAIL]",
	"✖": "[FAIL]",
	"⚠": "[WARN]",
	"🚨": "[ALERT]",
	ℹ: "[INFO]",
	"🐛": "[BUG]",
	"💥": "[CRASH]",
	"🔥": "[HOT]",
	"🔒": "[LOCK]",
	"🔓": "[UNLOCK]",
	"📁": "[DIR]",
	"📂": "[DIR]",
	"📄": "[FILE]",
	"📝": "[NOTE]",
	"🧪": "[TEST]",
	"⏳": "[WAIT]",
	"⌛": "[WAIT]",
	"🚀": "[RUN]",
};

const EMOJI_PICTOGRAPH = /\p{Extended_Pictographic}/u;

/** The ASCII and Latin-1 range used by compatibility folds. */
function isAsciiOrLatin1(cp: number): boolean {
	return (cp >= 0x20 && cp < 0x7f) || (cp >= 0xa0 && cp <= 0xff);
}

function foldToAscii(ch: string): string | undefined {
	const decomposed = ch.normalize("NFKD").replace(COMBINING_MARKS, "");
	if (decomposed === ch) return undefined;
	let out = "";
	for (const part of decomposed) {
		const cp = part.codePointAt(0);
		if (cp !== undefined && isAsciiOrLatin1(cp)) {
			out += part;
			continue;
		}
		const fold = CHAR_FOLD[part];
		if (fold === undefined) return undefined;
		out += fold;
	}
	return out;
}

function normalizedInputChars(text: string): string[] {
	const stripped = text.includes("\u001b") ? Bun.stripANSI(text) : text;
	const collapsed = stripped
		.replace(PRIVATE_USE, "")
		// A run of pure format chars (BOM is both \s and Cf) vanishes; only a
		// run containing genuine whitespace separates words.
		.replace(COLLAPSIBLE, run => (LINE_BREAK.test(run) ? NEWLINE_GLYPH : /[^\p{Cf}]/u.test(run) ? " " : ""))
		.replace(EDGE_RUNS, "");
	return [...collapsed.normalize("NFC")];
}

/** Prepare text for framing without substituting missing glyphs. */
export function normalize(text: string): string {
	const out: string[] = [];
	for (const ch of normalizedInputChars(text)) {
		const cp = ch.codePointAt(0);
		if (cp === undefined) continue;
		if (isAsciiOrLatin1(cp) || ch === DIM_ON || ch === DIM_OFF || ch === NEWLINE_GLYPH) {
			out.push(ch);
			continue;
		}
		const fold = EMOJI_FOLD[ch] ?? CHAR_FOLD[ch];
		if (fold !== undefined) {
			out.push(fold);
			continue;
		}
		if (cp >= 0x2500 && cp <= 0x257f) {
			out.push(cp === 0x2502 || cp === 0x2503 ? "|" : cp === 0x2500 || cp === 0x2501 ? "-" : "+");
			continue;
		}
		const ascii = foldToAscii(ch);
		if (ascii !== undefined) out.push(ascii);
		else if (!EMOJI_PICTOGRAPH.test(ch) && !CONTROL_CHAR.test(ch)) out.push(ch);
	}
	return out.join("").replace(/ +/g, " ").replace(EDGE_RUNS, "");
}

/** The renderer lays out by code point, so uncomposed marks cannot be drawn on their base glyph. */
async function fontForText(normalized: string): Promise<number | null> {
	const chars = new Set<string>();
	for (const ch of normalized) {
		if (ch === " " || ch === "\n" || ch === DIM_ON || ch === DIM_OFF || ch === NEWLINE_GLYPH) continue;
		if (UNRENDERABLE.test(ch)) return null;
		chars.add(ch);
	}
	return resolveSnapcompactFont([...chars].join(""));
}

/** Glyph printed in place of a character that no single face shares with the rest of the transcript. */
const FALLBACK_GLYPH = "?";

/** Largest share of graphic characters that may degrade to {@link FALLBACK_GLYPH} before the transcript stays text. */
const MAX_FALLBACK_RATIO = 0.05;

/** Layout and ink-toggle characters: they take no glyph from the face. */
const LAYOUT_CHARS: ReadonlySet<string> = new Set([" ", "\n", DIM_ON, DIM_OFF, NEWLINE_GLYPH]);

/** One installed face for a transcript, and the characters it cannot draw. Built by {@link fitToSingleFont}; applied to text by {@link applyFit}. */
interface FontFit {
	fontId: number;
	/** Characters printed as {@link FALLBACK_GLYPH}. */
	dropped: ReadonlySet<string>;
	/** Whether {@link applyFit} changes text: a character falls back, or an undrawable scalar is removed. */
	rewrites: boolean;
	/** Share of graphic characters that fell back to {@link FALLBACK_GLYPH}. */
	fallbackRatio: number;
}

/**
 * Pick one face for normalized text: an installed one, else the bundled fallback. A face that covers every character
 * is used as is. Otherwise ASCII is admitted first, then the other characters most
 * frequent first, each only while some face still covers the admitted set; the rest
 * fall back to `?`, so a handful of stray glyphs must not veto the whole transcript.
 * Noncharacters and other scalars the renderer cannot draw are removed without
 * counting (`normalize` already folds combining marks away). Null when no face
 * covers even plain ASCII. Face lookups run on a native worker: the first one in a
 * process reads every installed font.
 */
async function fitToSingleFont(normalized: string): Promise<FontFit | null> {
	const counts = new Map<string, number>();
	let graphics = 0;
	let undrawable = false;
	for (const ch of normalized) {
		if (LAYOUT_CHARS.has(ch)) continue;
		if (UNRENDERABLE.test(ch)) {
			undrawable = true;
			continue;
		}
		graphics++;
		counts.set(ch, (counts.get(ch) ?? 0) + 1);
	}

	let admitted = FALLBACK_GLYPH;
	const rest: string[] = [];
	for (const ch of counts.keys()) {
		if (ch.codePointAt(0)! < 0x80) admitted += ch;
		else rest.push(ch);
	}
	let fontId = await resolveSnapcompactFont(admitted);
	if (fontId == null) return null;
	rest.sort((a, b) => counts.get(b)! - counts.get(a)!);

	// Coverable sets are closed under subsets, so admitting a whole chunk at once
	// picks exactly what one-by-one admission would; only a chunk that fails is split.
	const dropped = new Set<string>();
	const pending: string[][] = rest.length > 0 ? [rest] : [];
	for (let chunk = pending.pop(); chunk; chunk = pending.pop()) {
		const covering = await resolveSnapcompactFont(admitted + chunk.join(""));
		if (covering != null) {
			admitted += chunk.join("");
			fontId = covering;
		} else if (chunk.length === 1) {
			dropped.add(chunk[0]);
		} else {
			const mid = chunk.length >> 1;
			pending.push(chunk.slice(mid), chunk.slice(0, mid));
		}
	}

	let fallbackCount = 0;
	for (const ch of dropped) fallbackCount += counts.get(ch)!;
	return {
		fontId,
		dropped,
		rewrites: dropped.size > 0 || undrawable,
		fallbackRatio: graphics > 0 ? fallbackCount / graphics : 0,
	};
}

/** {@link fitToSingleFont} that also refuses a transcript too degraded to read. */
async function fitForFrames(normalized: string): Promise<FontFit | null> {
	const fit = await fitToSingleFont(normalized);
	return fit && fit.fallbackRatio <= MAX_FALLBACK_RATIO ? fit : null;
}

/** Text as the fit's face will draw it. Only for text headed into a frame: stored and plain text keeps every character. */
function applyFit(text: string, fit: FontFit): string {
	if (!fit.rewrites) return text;
	const out: string[] = [];
	for (const ch of text) {
		if (LAYOUT_CHARS.has(ch)) out.push(ch);
		else if (UNRENDERABLE.test(ch)) continue;
		else out.push(fit.dropped.has(ch) ? FALLBACK_GLYPH : ch);
	}
	return out.join("");
}

/** Whether the printable text can be drawn with one installed face. */
export interface RenderabilityScan {
	/** At most 5% of graphic characters would hit the `?` fallback. */
	isSafe: boolean;
	/** Share of graphic characters the chosen face cannot draw; 1 when no face covers even ASCII. */
	unrenderableRatio: number;
}

/** Check whether the normalized transcript can become PNGs without losing more than a few glyphs. */
export async function scanRenderability(text: string): Promise<RenderabilityScan> {
	const normalized = normalize(text);
	if (normalized.length === 0) return { isSafe: true, unrenderableRatio: 0 };
	const fit = await fitToSingleFont(normalized);
	if (!fit) return { isSafe: false, unrenderableRatio: 1 };
	return { isSafe: fit.fallbackRatio <= MAX_FALLBACK_RATIO, unrenderableRatio: fit.fallbackRatio };
}

// ============================================================================
// Stopword dimming
// ============================================================================

/** High-frequency function words a reader can reconstruct from context; the
 *  dim shapes render them in light gray so content words carry the contrast
 *  (verbatim from `research/bdf.py` `_STOPWORDS`). */
const STOPWORDS: ReadonlySet<string> = new Set(
	(
		"the a an and or of to in on at as is are was were be been by for with that this it its from had has have not but " +
		"he she his her they their them which also who whom when where while will would could should there then than " +
		"into over under about after before between during each such these those some most more other only same so"
	).split(" "),
);

/** Maximal alphabetic runs (ASCII + Latin-1 letters, the fonts' coverage). */
const ALPHA_RUN = /[a-zA-Z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u00ff]+/g;

/** Splitter that keeps the zero-width ink toggles as their own segments. */
const DIM_MARKER_SPLIT = /([\u000e\u000f])/;

/**
 * Wrap each maximal alphabetic run that is a stopword in {@link DIM_ON} /
 * {@link DIM_OFF} so it prints in dim gray ink. Spans that are already dim
 * (e.g. archived tool output) pass through untouched — wrapping there would
 * terminate the enclosing dim span early. Markers are zero-width, so the
 * visible glyph count is unchanged.
 */
export function dimStopwords(text: string): string {
	const parts = text.split(DIM_MARKER_SPLIT);
	let dim = false;
	let out = "";
	for (const part of parts) {
		if (part === DIM_ON) {
			dim = true;
			out += part;
		} else if (part === DIM_OFF) {
			dim = false;
			out += part;
		} else if (dim) {
			out += part;
		} else {
			out += part.replace(ALPHA_RUN, word => (STOPWORDS.has(word.toLowerCase()) ? DIM_ON + word + DIM_OFF : word));
		}
	}
	return out;
}

// ============================================================================
// Doc layout (two word-wrapped newspaper columns)
// ============================================================================

/** Char cells between the two doc columns (research exp14 `GUTTER`). */
const DOC_GUTTER = 3;

/** East Asian Wide / Fullwidth code points that occupy two grid cells when a
 *  narrow grid draws them with a double advance. Mirrors
 *  `is_wide` in `crates/natives/src/snapcompact.rs`; the two MUST stay in
 *  sync or native layout and this capacity math disagree on cell counts. */
function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0x2eff) ||
		(cp >= 0x2f00 && cp <= 0x2fdf) ||
		(cp >= 0x3000 && cp <= 0x303e) ||
		(cp >= 0x3041 && cp <= 0x33ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xa000 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x20000 && cp <= 0x2fffd) ||
		(cp >= 0x30000 && cp <= 0x3fffd)
	);
}

/** Cells one character occupies: 0 for the zero-width dim toggles, 2 for wide
 *  code points in narrow bitmap shapes, 1 otherwise. Mirrors native
 *  `cell_units`. */
function charCells(ch: string, wideCells: boolean): number {
	if (ch === DIM_ON || ch === DIM_OFF) return 0;
	const cp = ch.codePointAt(0);
	return wideCells && cp !== undefined && isWideCodePoint(cp) ? 2 : 1;
}

/** Wide code points span two cells unless the grid already uses full-width CJK cells. */
function usesWideCells(shape: Pick<Shape, "wideCells">): boolean {
	return shape.wideCells !== false;
}

/** Total grid cells a string occupies (ignoring row wrapping/pads). */
function cellLength(text: string, wideCells: boolean): number {
	let cells = 0;
	for (const ch of text) cells += charCells(ch, wideCells);
	return cells;
}

/** Longest prefix of `text` that fits `width` cells (at least one char). */
function sliceCells(text: string, width: number, wideCells: boolean): string {
	let cells = 0;
	let out = "";
	let placed = false;
	for (const ch of text) {
		const w = charCells(ch, wideCells);
		if (placed && cells + w > width) break;
		out += ch;
		cells += w;
		if (w > 0) placed = true;
	}
	return out;
}

/** Split `text` into pages that each fill at most `capacity` grid cells,
 *  inserting a one-cell pad before a wide glyph that would straddle the right
 *  edge (mirrors native `place_cell`). Pages are contiguous substrings, so each
 *  renders independently starting at cell 0. A single char wider than the whole
 *  budget still rides its page; the native renderer clips it. */
function paginateCells(text: string, capacity: number, cols: number, wideCells: boolean): string[] {
	const chars = [...text];
	const pages: string[] = [];
	let start = 0;
	let cell = 0;
	let hasCell = false;
	for (let i = 0; i < chars.length; i++) {
		const w = charCells(chars[i] ?? "", wideCells);
		if (w === 0) continue;
		let at = cell;
		if (w === 2 && cols >= 2 && at % cols === cols - 1) at += 1;
		if (hasCell && at + w > capacity) {
			pages.push(chars.slice(start, i).join(""));
			start = i;
			at = 0;
		}
		cell = at + w;
		hasCell = true;
	}
	if (hasCell) pages.push(chars.slice(start).join(""));
	return pages;
}

/**
 * Greedy word-wrap, no mid-word breaks (hard split only for width+ words) —
 * ported verbatim from `research/exp14_bestgpt.py` `wrap()`. Zero-width dim
 * markers count toward word length here; serialized history places them at
 * word boundaries, so the drift is at most one cell per affected line.
 */
export function wrap(text: string, width: number, wideCells = false): string[] {
	const lines: string[] = [];
	let cur = "";
	let curCells = 0;
	for (const token of text.split(/\s+/)) {
		if (token.length === 0) continue;
		let word = token;
		let wordCells = cellLength(word, wideCells);
		while (wordCells > width) {
			// Pathological; never hit on prose.
			if (cur) {
				lines.push(cur);
				cur = "";
				curCells = 0;
			}
			const head = sliceCells(word, width, wideCells);
			lines.push(head);
			word = word.slice(head.length);
			wordCells = cellLength(word, wideCells);
		}
		if (!cur) {
			cur = word;
			curCells = wordCells;
		} else if (curCells + 1 + wordCells <= width) {
			cur += ` ${word}`;
			curCells += 1 + wordCells;
		} else {
			lines.push(cur);
			cur = word;
			curCells = wordCells;
		}
	}
	if (cur) lines.push(cur);
	return lines;
}

/**
 * Paginate already-normalized text for a doc shape: wrap once at the column
 * width, then slice into pages of `2 * rows` lines, each page `\n`-joined.
 * Every input character lands on exactly one page (whitespace becomes the
 * wrap points).
 */
function docPages(normalized: string, geo: Geometry, wideCells: boolean): string[] {
	const lines = wrap(normalized, geo.cols, wideCells);
	const perPage = 2 * geo.rows;
	const pages: string[] = [];
	for (let offset = 0; offset < lines.length; offset += perPage) {
		pages.push(lines.slice(offset, offset + perPage).join("\n"));
	}
	return pages;
}

// ============================================================================
// Rendering
// ============================================================================

export function geometry(shape: Shape, size: number = shape.frameSize): Geometry {
	const gridCols = Math.floor(size / shape.cellWidth);
	const rows = Math.floor(size / shape.cellHeight / shape.lineRepeat);
	if (shape.columns === 2) {
		const cols = Math.floor((gridCols - DOC_GUTTER) / 2);
		return { cols, rows, capacity: 2 * cols * rows };
	}
	return { cols: gridCols, rows, capacity: gridCols * rows };
}

const NEWLINES = /\n/g;

function nativeRenderOptions(shape: Shape, size: number, fontId: number) {
	return {
		size,
		fontId,
		cellWidth: shape.cellWidth,
		cellHeight: shape.cellHeight,
		wideCells: shape.wideCells,
		variant: shape.variant,
		lineRepeat: shape.lineRepeat,
		columns: shape.columns,
	};
}

function renderedChars(text: string, shape: Shape, geo: Geometry): number {
	if (shape.columns === 2) {
		let visible = [...text].length - (text.match(DIM_MARKERS)?.length ?? 0);
		visible -= text.match(NEWLINES)?.length ?? 0;
		return Math.min(visible, geo.capacity);
	}
	// Grid: count visible chars that fit within the frame's cell budget, with
	// wide glyphs taking two cells (and a straddle pad) exactly as the renderer.
	const wideCells = usesWideCells(shape);
	let cell = 0;
	let count = 0;
	for (const ch of text) {
		const w = charCells(ch, wideCells);
		if (w === 0) continue;
		let at = cell;
		if (w === 2 && geo.cols >= 2 && at % geo.cols === geo.cols - 1) at += 1;
		if (at + w > geo.capacity) break;
		cell = at + w;
		count++;
	}
	return count;
}

/** Render one snapcompact frame from already-normalized text. Unlike {@link renderMany} and
 *  {@link compact}, nothing falls back to `?` here: the text must be covered by one installed
 *  face as is. Doc shapes (`columns === 2`) expect one page of `\n`-joined pre-wrapped lines. */
export async function render(text: string, shape: Shape, size: number = shape.frameSize): Promise<RenderedFrame> {
	const fontId = await fontForText(text);
	if (fontId == null) throw new Error("No installed font covers the snapcompact text");
	return renderWithFont(text, shape, size, fontId);
}

async function renderWithFont(text: string, shape: Shape, size: number, fontId: number): Promise<RenderedFrame> {
	const geo = geometry(shape, size);
	const { cols, rows } = geo;
	const chars = renderedChars(text, shape, geo);
	const data = await renderSnapcompactPng(text, nativeRenderOptions(shape, size, fontId));
	return { data, cols, rows, chars };
}

/** Stateful per-page text finisher: re-opens a dim span the previous page
 *  boundary cut through, then applies stopword dimming when the shape asks
 *  for it (after pagination, so capacity math never sees the markers). */
function pageFinisher(shape: Shape): (page: string) => string {
	let dimOpen = false;
	return page => {
		const text = dimOpen ? DIM_ON + page : page;
		dimOpen = text.lastIndexOf(DIM_ON) > text.lastIndexOf(DIM_OFF);
		return shape.stopwordDim ? dimStopwords(text) : text;
	};
}

/** Options for {@link renderMany} and {@link frames}. */
export interface RenderManyOptions {
	/** Explicit shape; wins over `model`. */
	shape?: Shape;
	/** Model whose provider API and id select the frame shape. */
	model?: ShapeTarget;
	/** Frame edge in px; defaults to the shape's `frameSize`. */
	frameSize?: number;
	/** Hard cap on frames produced; omit for unbounded (caller decides usage). */
	maxFrames?: number;
}

/**
 * Render arbitrary text into snapcompact PNG frames as LLM image blocks
 * (first page first). Empty input or text no single installed face covers yields no frames.
 */
export async function renderMany(text: string, options?: RenderManyOptions): Promise<ImageContent[]> {
	const shape = options?.shape ?? resolveShapeForText(text, options?.model);
	const frameSize = options?.frameSize ?? shape.frameSize;
	const geo = geometry(shape, frameSize);
	const normalizedText = normalize(text);
	const fit = normalizedText ? await fitForFrames(normalizedText) : null;
	if (!fit) return [];
	const normalized = applyFit(normalizedText, fit);
	if (!normalized) return [];
	const { fontId } = fit;
	const cap = options?.maxFrames;
	// Build the per-frame texts in order first (cheap, synchronous), then fan
	// the native PNG renders out concurrently — render() is async/off-thread,
	// so awaiting each before starting the next leaves throughput on the table.
	const pageTexts: string[] = [];
	const wideCells = usesWideCells(shape);
	if (shape.columns === 2) {
		const finish = pageFinisher(shape);
		for (const page of docPages(normalized, geo, wideCells)) {
			if (cap !== undefined && pageTexts.length >= cap) break;
			pageTexts.push(finish(page));
		}
	} else {
		for (const page of paginateCells(normalized, geo.capacity, geo.cols, wideCells)) {
			if (cap !== undefined && pageTexts.length >= cap) break;
			pageTexts.push(shape.stopwordDim ? dimStopwords(page) : page);
		}
	}
	const rendered = await Promise.all(pageTexts.map(page => renderWithFont(page, shape, frameSize, fontId)));
	return rendered.map(frame => ({
		type: "image",
		data: frame.data,
		mimeType: "image/png",
		...(shape.imageDetail ? { detail: shape.imageDetail } : {}),
	}));
}

/** Frames needed to hold `text` at the given shape/size, without rendering.
 *  For doc shapes this wraps the text once and counts pages of `2 * rows`
 *  lines; for grid shapes it divides by the frame capacity. */
export async function frames(
	text: string,
	options?: Pick<RenderManyOptions, "shape" | "model" | "frameSize">,
): Promise<number> {
	const shape = options?.shape ?? resolveShapeForText(text, options?.model);
	const geo = geometry(shape, options?.frameSize ?? shape.frameSize);
	const normalizedText = normalize(text);
	const fit = normalizedText ? await fitForFrames(normalizedText) : null;
	if (!fit) return 0;
	const normalized = applyFit(normalizedText, fit);
	if (!normalized) return 0;
	const wideCells = usesWideCells(shape);
	if (shape.columns === 2) return Math.ceil(wrap(normalized, geo.cols, wideCells).length / (2 * geo.rows));
	return paginateCells(normalized, geo.capacity, geo.cols, wideCells).length;
}

// ============================================================================
// Archive helpers
// ============================================================================

/** Validate one persisted archive object (frames, counters, text regions). */
function validateArchive(candidate: unknown): Archive | undefined {
	if (!candidate || typeof candidate !== "object") return undefined;
	const archive = candidate as Archive;
	const frames = Array.isArray(archive.frames)
		? archive.frames.filter(
				frame =>
					!!frame &&
					typeof frame.data === "string" &&
					frame.data.length > 0 &&
					typeof frame.mimeType === "string" &&
					typeof frame.cols === "number" &&
					typeof frame.rows === "number" &&
					typeof frame.chars === "number",
			)
		: [];
	const text = typeof archive.text === "string" && archive.text.length > 0 ? archive.text : undefined;
	const textHead = typeof archive.textHead === "string" && archive.textHead.length > 0 ? archive.textHead : undefined;
	const textTail = typeof archive.textTail === "string" && archive.textTail.length > 0 ? archive.textTail : undefined;
	// A text-only archive (everything fit in the plain-text regions) is valid;
	// only an archive carrying neither frames nor text is empty.
	if (frames.length === 0 && text === undefined && textHead === undefined && textTail === undefined) return undefined;
	return {
		frames,
		totalChars: typeof archive.totalChars === "number" ? archive.totalChars : 0,
		truncatedChars: typeof archive.truncatedChars === "number" ? archive.truncatedChars : 0,
		...(typeof archive.runtimeVersion === "string" && archive.runtimeVersion.length > 0
			? { runtimeVersion: archive.runtimeVersion }
			: {}),
		...(text !== undefined ? { text } : {}),
		...(textHead !== undefined ? { textHead } : {}),
		...(textTail !== undefined ? { textTail } : {}),
	};
}

/** Validate and extract a persisted frame archive from `preserveData`, with its
 *  {@link Archive.withoutThinking} variant when that is valid too. */
export function getPreservedArchive(preserveData: Record<string, unknown> | undefined): Archive | undefined {
	const slot = preserveData?.[PRESERVE_KEY];
	const archive = validateArchive(slot);
	if (!archive || !isRecord(slot) || !isRecord(slot.withoutThinking)) return archive;
	const { summary, archive: variant } = slot.withoutThinking;
	if (typeof summary !== "string" || !summary) return archive;
	const variantArchive = validateArchive(variant);
	return variantArchive ? { ...archive, withoutThinking: { summary, archive: variantArchive } } : archive;
}

/** Drop the persisted frame archive ({@link PRESERVE_KEY}) from `preserveData`,
 *  returning the remaining state — or `undefined` when nothing else remains, so
 *  an empty `{}` is never persisted. Callers strip the archive once its frames
 *  have been migrated into a new compaction's text, preventing the stale frames
 *  from leaking back into the rebuilt context. */
export function stripPreservedArchive(
	preserveData: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!preserveData || !(PRESERVE_KEY in preserveData)) return preserveData;
	const { [PRESERVE_KEY]: _removed, ...rest } = preserveData;
	return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Extract persisted archive source text as plain text for LLM summarization. */
export function archiveSourceText(archive: Archive): string | undefined {
	const text =
		archive.text ??
		[archive.textHead, archive.textTail]
			.filter((part): part is string => typeof part === "string" && part.length > 0)
			.join(NEWLINE_GLYPH);
	return text.length > 0 ? elideDataUrls(toPlainText(text), "archive") : undefined;
}

/** Build the same transcript used by compaction before choosing a font. */
export function renderabilityProbeText(
	serialized: string,
	previousPreserveData?: Record<string, unknown>,
	previousSummary?: string,
	includeThinking?: boolean,
): string {
	return archiveSource(
		serialized,
		getPreservedArchive(previousPreserveData),
		previousSummary,
		includeThinking === false,
	).text;
}

function archiveSource(
	serialized: string,
	previousArchive: Archive | undefined,
	previousSummary: string | undefined,
	excludeThinking: boolean,
): { text: string; includedPreviousSummary: boolean } {
	const previousTextRaw =
		excludeThinking && previousArchive
			? sourceForReaderWithoutThinking(previousArchive)
			: (previousArchive?.text ??
				[previousArchive?.textHead, previousArchive?.textTail]
					.filter((part): part is string => typeof part === "string" && part.length > 0)
					.join(NEWLINE_GLYPH));
	// Older archives may retain private-use icons, reasoned sections, or sliced data URLs.
	const healed = elideDataUrls(previousTextRaw.replace(PRIVATE_USE, ""), "archive");
	const previousText = excludeThinking && healed ? textWithoutThinking(healed) : healed;
	const recent = normalize(serialized);
	if (previousText) {
		return {
			text: elideDataUrls(recent ? `${previousText}${NEWLINE_GLYPH}${recent}` : previousText),
			includedPreviousSummary: false,
		};
	}
	if (previousSummary) {
		const lead = excludeThinking ? textWithoutThinking(previousSummary) : previousSummary;
		const head = `${PREVIOUS_SUMMARY_HEAD} ${normalize(lead)}`;
		return {
			text: elideDataUrls(recent ? `${head} [Recent conversation] ${recent}` : head),
			includedPreviousSummary: true,
		};
	}
	return { text: elideDataUrls(recent), includedPreviousSummary: false };
}

/** A frame payload that can be priced before it is materialized. */
export interface LazyFrameData {
	readonly bytes: number;
	read(): string;
}

/** Options for reconstructing a persisted snapcompact archive into prompt blocks. */
export interface HistoryBlockOptions {
	/** Hard cap on image base64 bytes attached to one rebuilt provider request. */
	maxFrameDataBytes?: number;
	/**
	 * Price and resolve a frame payload. Called in newest-first budget order.
	 * Returning `undefined` drops a missing payload.
	 */
	resolveFrameData?: (data: string) => LazyFrameData | undefined;
}

function formatFrameDataBytes(bytes: number): string {
	if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
	if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
	return `${bytes} B`;
}

/**
 * Prefix of an externalized frame payload (see the session blob store).
 *
 * A frame persisted by a recent session holds this reference rather than
 * base64, so a caller that never supplies `resolveFrameData` would otherwise
 * hand the reference string to the provider as image data. Dropping the frame
 * is the safe failure: a missing picture beats a rejected request.
 */
const BLOB_REFERENCE_PREFIX = "blob:sha256:";

function isUnresolvedBlobReference(data: string): boolean {
	return data.startsWith(BLOB_REFERENCE_PREFIX);
}

/** One reconstructed slot: a usable frame, an unavailable gap, or a byte-budget gap. */
type FrameSlot = { frame: Frame } | { unavailable: true } | { omittedBytes: number };

/**
 * Price every frame newest-first and retain only payloads that fit the byte
 * budget. Gap slots preserve the original chronology without materializing
 * rejected payloads.
 */
function imagesWithinBudget(archive: Archive, options: HistoryBlockOptions): FrameSlot[] {
	const { maxFrameDataBytes, resolveFrameData } = options;
	const hasUnresolvedReference = archive.frames.some(frame => isUnresolvedBlobReference(frame.data));
	if (maxFrameDataBytes === undefined && !resolveFrameData && !hasUnresolvedReference) {
		return archive.frames.map(frame => ({ frame }));
	}

	let usedBytes = 0;
	const newestFirst: FrameSlot[] = [];
	for (let index = archive.frames.length - 1; index >= 0; index--) {
		const frame = archive.frames[index];
		if (!frame) continue;
		const lazy = resolveFrameData?.(frame.data);
		if (!lazy && (resolveFrameData || isUnresolvedBlobReference(frame.data))) {
			newestFirst.push({ unavailable: true });
			continue;
		}
		const bytes = lazy ? lazy.bytes : frame.data.length;
		if (maxFrameDataBytes !== undefined && usedBytes + bytes > maxFrameDataBytes) {
			newestFirst.push({ omittedBytes: bytes });
			continue;
		}
		usedBytes += bytes;
		newestFirst.push({ frame: lazy ? { ...frame, data: lazy.read() } : frame });
	}
	newestFirst.reverse();
	return newestFirst;
}

/** Collapse a run of unavailable frames into one in-place gap marker. */
function unavailableFrameNotice(count: number): string {
	return `-------------- ${count.toLocaleString()} archived image frame${count === 1 ? "" : "s"} unavailable here --------------`;
}

/** Blocks for the imaged middle, with both gap causes kept in chronological position. */
function frameBlocks(slots: FrameSlot[]): (TextContent | ImageContent)[] {
	const blocks: (TextContent | ImageContent)[] = [];
	let pendingGap: "unavailable" | "budget" | undefined;
	let pendingFrames = 0;
	let pendingBytes = 0;
	const flushGap = (): void => {
		if (!pendingGap) return;
		blocks.push({
			type: "text",
			text:
				pendingGap === "unavailable"
					? unavailableFrameNotice(pendingFrames)
					: omittedFrameNotice(pendingFrames, pendingBytes),
		});
		pendingGap = undefined;
		pendingFrames = 0;
		pendingBytes = 0;
	};
	for (const slot of slots) {
		if ("frame" in slot) {
			flushGap();
			blocks.push(...images({ frames: [slot.frame] } as Archive));
			continue;
		}
		const gap = "unavailable" in slot ? "unavailable" : "budget";
		if (pendingGap && pendingGap !== gap) flushGap();
		pendingGap = gap;
		pendingFrames++;
		if ("omittedBytes" in slot) pendingBytes += slot.omittedBytes;
	}
	flushGap();
	return blocks;
}

function omittedFrameNotice(omittedFrames: number, omittedBytes: number): string {
	const budgetNote =
		omittedBytes > 0
			? ` ${formatFrameDataBytes(omittedBytes)} of base64 exceeded the per-request snapcompact payload budget.`
			: "";
	return [
		"-------------- snapcompact image middle omitted",
		`${omittedFrames.toLocaleString()} archived image frame${omittedFrames === 1 ? "" : "s"} could not be included.${budgetNote} The compacted summary and visible text edges remain available.`,
		"--------------",
	].join("\n");
}

/** Convert archive frames into LLM image blocks (oldest first). */
export function images(archive: Archive): ImageContent[] {
	return archive.frames.map(frame => ({
		type: "image",
		data: frame.data,
		mimeType: frame.mimeType,
		...(frame.detail ? { detail: frame.detail } : {}),
	}));
}
/** Ordered archive blocks for a compaction summary message, oldest to newest:
 *  the oldest text region, the imaged middle, then the newest text region.
 *  Runtime-only; reconstructed from {@link Archive} on each context rebuild
 *  instead of persisted on the session entry. */
export function historyBlocks(archive: Archive, options: HistoryBlockOptions = {}): (TextContent | ImageContent)[] {
	const blocks: (TextContent | ImageContent)[] = [];
	const middle = frameBlocks(imagesWithinBudget(archive, options));
	const hasImages = middle.some(block => block.type === "image");
	const hasOmittedImages = middle.some(block => block.type === "text");
	if (archive.textHead) {
		const suffix = hasImages ? "\n-------------- imaged middle below\n" : "";
		blocks.push({ type: "text", text: elideDataUrls(toPlainText(archive.textHead), "archive") + suffix });
	}
	blocks.push(...middle);
	if (archive.textTail) {
		const prefix = hasImages
			? "-------------- imaged middle above\n"
			: archive.truncatedChars > 0 || hasOmittedImages
				? "\n-------------- middle history omitted above\n"
				: "";
		const tail = prefix + elideDataUrls(toPlainText(archive.textTail), "archive");
		const lastBlock = blocks[blocks.length - 1];
		if (lastBlock?.type === "text") {
			lastBlock.text += tail;
		} else {
			blocks.push({ type: "text", text: tail });
		}
	}
	const note = archiveFormatStalenessNote(archive);
	if (note && blocks.length) blocks.unshift({ type: "text", text: note });
	return blocks;
}

/**
 * Re-applies a smaller frame byte budget to blocks {@link historyBlocks} already built: keeps the newest frames that
 * fit, priced as {@link historyBlocks} prices them, and replaces each run of dropped frames with one omission notice.
 * Returns `blocks` itself when every frame fits.
 */
export function capFrameDataBytes(blocks: UserContentBlock[], maxFrameDataBytes: number): UserContentBlock[] {
	const kept = new Set<number>();
	let usedBytes = 0;
	let dropped = false;
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (block.type !== "image") continue;
		if (usedBytes + block.data.length > maxFrameDataBytes) {
			dropped = true;
			continue;
		}
		usedBytes += block.data.length;
		kept.add(index);
	}
	if (!dropped) return blocks;

	const capped: UserContentBlock[] = [];
	let omittedFrames = 0;
	let omittedBytes = 0;
	const flushOmitted = (): void => {
		if (omittedFrames === 0) return;
		capped.push({ type: "text", text: omittedFrameNotice(omittedFrames, omittedBytes) });
		omittedFrames = 0;
		omittedBytes = 0;
	};
	for (let index = 0; index < blocks.length; index++) {
		const block = blocks[index];
		if (block.type === "image" && !kept.has(index)) {
			omittedFrames++;
			omittedBytes += block.data.length;
			continue;
		}
		flushOmitted();
		capped.push(block);
	}
	flushOmitted();
	return capped;
}

// ============================================================================
// Compaction entry point
// ============================================================================

/** Denser companion of `high` for the foveated archive middle: same family and
 *  frame size (identical per-frame bill) but a tighter cell. Returns `high`
 *  unchanged for doc layouts, CJK grids, frames larger than the reader's
 *  `snapcompact-dense-max-frame-size`, or when no denser variant exists
 *  (foveation off). */
export function denseCompanion(high: Shape, reader?: ShapeTarget): Shape {
	if (high.columns === 2 || high.wideCells === false) return high;
	const maxEdge = reader ? resolveSnapcompactDenseMaxFrameSize(reader) : undefined;
	if (maxEdge !== undefined && high.frameSize > maxEdge) return high;
	const low: Shape = {
		...SHAPE_VARIANTS[FAMILY_VARIANT_LOW[apiFamily(reader?.api)]],
		frameSize: high.frameSize,
		frameTokenEstimate: high.frameTokenEstimate,
		...(high.imageDetail && { imageDetail: high.imageDetail }),
	};
	return geometry(low).capacity > geometry(high).capacity ? low : high;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Whether every frame of `archive` is laid out as {@link compact} lays one out
 * in `shape` for `reader`: the edge, grid, ink and detail hint of `shape` or of
 * its dense companion for the foveated middle. Frames without shape metadata
 * (older renderers) are the legacy sentence-ink grid. An externalized frame
 * payload is read through `resolveFrameData`, at most once.
 */
export function archiveInShape(
	archive: Archive,
	shape: Shape,
	reader: ShapeTarget | undefined,
	resolveFrameData?: HistoryBlockOptions["resolveFrameData"],
): boolean {
	const tiers = [shape, denseCompanion(shape, reader)].map(tier => ({ tier, ...geometry(tier) }));
	const laidOut = archive.frames.every(frame =>
		tiers.some(
			({ tier, cols, rows }) =>
				frame.cols === cols &&
				frame.rows === rows &&
				(frame.variant ?? "sent") === tier.variant &&
				(frame.lineRepeat ?? 1) === tier.lineRepeat &&
				(frame.columns ?? 1) === (tier.columns ?? 1) &&
				(frame.stopwordDim ?? false) === (tier.stopwordDim ?? false) &&
				frame.detail === tier.imageDetail,
		),
	);
	const first = archive.frames[0];
	if (!laidOut || !first) return laidOut;
	// Grids collide across cells and edges (8x8 cells at 1536 px and 6x6 at 1152 px are both 192x192), and all
	// frames of an archive share one edge: the first frame's PNG header (IHDR width) holds it. A header that does
	// not read as one is not in any shape.
	const data = isUnresolvedBlobReference(first.data) ? resolveFrameData?.(first.data)?.read() : first.data;
	const header = data === undefined ? undefined : Buffer.from(data.slice(0, 32), "base64");
	return (
		header !== undefined &&
		header.length >= 24 &&
		header.subarray(0, 8).equals(PNG_SIGNATURE) &&
		header.toString("latin1", 12, 16) === "IHDR" &&
		header.readUInt32BE(16) === shape.frameSize
	);
}

/** One planned frame: the source slice and the shape (quality tier) to render. */
interface PlanFrame {
	text: string;
	shape: Shape;
}

/** A foveated archive layout: frames oldest→newest for the imaged middle, the
 *  verbatim text kept at both chronological edges, the flat kept source to
 *  persist, and the chars dropped this round to fit the budget. */
interface ArchiveLayout {
	frames: PlanFrame[];
	textHead: string;
	textTail: string;
	keptText: string;
	truncatedChars: number;
}

/** Wrap each page string as a planned frame at one shape (tier). */
function planFrames(pages: readonly string[], shape: Shape): PlanFrame[] {
	return pages.map(text => ({ text, shape }));
}

/** Align UTF-16 budget cuts to a Unicode scalar boundary. */
function scalarBoundary(text: string, offset: number): number {
	const unit = text.charCodeAt(offset);
	return unit >= 0xdc00 && unit <= 0xdfff ? offset - 1 : offset;
}

/**
 * Lay out the accumulated archive `text` (oldest→newest) with text at both
 * chronological edges and images in the middle. One HQ-capacity stays verbatim
 * at the oldest edge, one at the newest edge, and the middle between them is
 * imaged. If the imaged middle itself overflows `maxFrames`, foveate it
 * internally (HQ/LQ/HQ) and drop the oldest slice of its dense center.
 */
function planArchive(text: string, high: Shape, low: Shape, maxFrames: number): ArchiveLayout {
	const capHi = geometry(high).capacity;
	const edgeCap = TEXT_EDGE_PAGES * capHi;
	if (text.length <= 2 * edgeCap) {
		return { frames: [], textHead: text, textTail: "", keptText: text, truncatedChars: 0 };
	}
	if (maxFrames < 1) {
		const textHead = text.slice(0, scalarBoundary(text, edgeCap));
		const textTail = text.slice(scalarBoundary(text, text.length - edgeCap));
		return {
			frames: [],
			textHead,
			textTail,
			keptText: textHead + textTail,
			truncatedChars: text.length - textHead.length - textTail.length,
		};
	}

	const headEnd = scalarBoundary(text, edgeCap);
	const tailStart = scalarBoundary(text, text.length - edgeCap);
	const textHead = text.slice(0, headEnd);
	const textTail = text.slice(tailStart);
	const imageText = text.slice(headEnd, tailStart);
	if (imageText.length === 0) {
		return { frames: [], textHead: text, textTail: "", keptText: text, truncatedChars: 0 };
	}

	// Doc layouts wrap (no char-slicing) and don't foveate: one tier, keep the
	// newest pages with the session head pinned, drop the oldest middle.
	if (high.columns === 2) {
		const pages = docPages(imageText, geometry(high), usesWideCells(high));
		let kept = pages;
		let truncatedChars = 0;
		if (pages.length > maxFrames) {
			const dropped = pages.slice(1, pages.length - (maxFrames - 1));
			truncatedChars = dropped.reduce((sum, page) => sum + page.length, 0);
			kept = [...pages.slice(0, 1), ...pages.slice(pages.length - (maxFrames - 1))];
		}
		const flat = kept.map(page => page.replaceAll("\n", " ")).join(" ");
		return {
			frames: planFrames(kept, high),
			textHead,
			textTail,
			keptText: textHead + flat + textTail,
			truncatedChars,
		};
	}

	// Grid: paginate the imaged region into HQ frames (cell-aware, so wide CJK
	// glyphs spanning two cells never overflow a frame's capacity).
	const hiPages = paginateCells(imageText, capHi, geometry(high).cols, usesWideCells(high));
	if (hiPages.length <= maxFrames) {
		return {
			frames: planFrames(hiPages, high),
			textHead,
			textTail,
			keptText: textHead + imageText + textTail,
			truncatedChars: 0,
		};
	}

	// Foveate the imaged middle: HQ edges, dense center, drop the oldest dense slice.
	const imageEdgeFrames = Math.min(HQ_EDGE_FRAMES, Math.floor((maxFrames - 1) / 2));
	const headPages = hiPages.slice(0, imageEdgeFrames);
	const tailPages = imageEdgeFrames > 0 ? hiPages.slice(hiPages.length - imageEdgeFrames) : [];
	const imageHead = headPages.join("");
	const imageTail = tailPages.join("");
	const middleSource = imageText.slice(imageHead.length, imageText.length - imageTail.length);
	let middlePages =
		low === high
			? hiPages.slice(imageEdgeFrames, hiPages.length - imageEdgeFrames)
			: paginateCells(middleSource, geometry(low).capacity, geometry(low).cols, usesWideCells(low));
	const middleBudget = maxFrames - 2 * imageEdgeFrames;
	let truncatedChars = 0;
	let middleText = middleSource;
	if (middlePages.length > middleBudget) {
		const dropped = middlePages.slice(0, middlePages.length - middleBudget).join("");
		truncatedChars = dropped.length;
		middleText = middleSource.slice(dropped.length);
		middlePages = middlePages.slice(middlePages.length - middleBudget);
	}
	return {
		frames: [...planFrames(headPages, high), ...planFrames(middlePages, low), ...planFrames(tailPages, high)],
		textHead,
		textTail,
		keptText: textHead + imageHead + middleText + imageTail + textTail,
		truncatedChars,
	};
}

const THINK_LABEL = "¶think:";

/** A scope label opening a serialized section, at the start of a line in raw
 *  (`\n`) or normalized ({@link NEWLINE_GLYPH}) archive text. */
const SECTION_START = new RegExp(`(?<=^|[\\n${NEWLINE_GLYPH}])(?=¶(?:user|think|ai|call):)`);

const TRAILING_LINE_BREAKS = new RegExp(`[\\n${NEWLINE_GLYPH}]+$`);

/**
 * Drop every `¶think:` section from archive source text: its label line and
 * every following line up to the next scope label.
 *
 * Archives rendered with {@link SerializeOptions.includeThinking} (or before it
 * existed) bake reasoning into their kept source; replaying it to Claude trips
 * the `reasoning_extraction` classifier (issue #6093). Re-rendering for a reader
 * that excludes thinking scrubs the prior text with this. Paragraph breaks
 * inside a thought are line breaks like any other, so a section ends only at
 * the next label; a label inside a dimmed tool-output body is output text.
 */
function stripThinkingSections(text: string): string {
	const sections: string[] = [];
	let dimOpen = false;
	for (const piece of text.split(SECTION_START)) {
		if (dimOpen) sections[sections.length - 1] += piece;
		else sections.push(piece);
		const on = piece.lastIndexOf(DIM_ON);
		const off = piece.lastIndexOf(DIM_OFF);
		if (on !== off) dimOpen = on > off;
	}
	const kept = sections.filter(section => !section.startsWith(THINK_LABEL));
	if (kept.length === sections.length) return text;
	const stripped = kept.join("");
	// A dropped final section leaves its predecessor's line break dangling.
	return sections.at(-1)?.startsWith(THINK_LABEL) ? stripped.replace(TRAILING_LINE_BREAKS, "") : stripped;
}

/**
 * Whether an archive read by `model` may carry assistant reasoning. The archive
 * replays as text into every later request, and a reader whose classifier
 * refuses reasoning quoted back into its input (the `classifier-cot-extraction`
 * catalog axis, set for Claude: `reasoning_extraction`, issue #6093) gets
 * `¶think:` sections and their legend left out.
 */
export function readerIncludesThinking(model: Model): boolean {
	return resolveCatalogPolicy(model).classifierCotExtraction !== true;
}

/** Whether a snapcompact summary declares `¶think:` reasoning scopes: true for
 *  archives rendered with {@link SerializeOptions.includeThinking}, and for
 *  summaries written before that legend was gated on it. */
export function summaryIncludesThinking(summary: string): boolean {
	return summary.includes(THINK_LABEL);
}

/**
 * Whether a compaction whose summary is `summary` and archive `archive` may
 * replay assistant reasoning: its summary declares `¶think:` scopes, or its
 * kept text carries a `¶think:` section. A summary an extension or custom
 * template wrote need not carry the legend while its archive's source does.
 */
export function archiveIncludesThinking(summary: string, archive: Archive): boolean {
	if (summaryIncludesThinking(summary)) return true;
	return [archive.text ?? archive.textHead, archive.text === undefined ? archive.textTail : undefined].some(
		text => text?.includes(THINK_LABEL) === true && stripThinkingSections(text) !== text,
	);
}

/** The reasoning scope in a scope legend, current and earlier summary wordings
 *  alike, wherever it sits: a summary, or one archived inside another archive. */
const LEGEND_REASONING_SCOPE =
	/`¶user:`, `¶think:`, (`¶ai:`, (?:and )?`¶call:`:? (?:open )?user, )assistant reasoning, /g;

/** `text` (a summary or archive source, raw or normalized) without its
 *  `¶think:` sections, and with the reasoning scope dropped from any legend. */
export function textWithoutThinking(text: string): string {
	return stripThinkingSections(text).replace(LEGEND_REASONING_SCOPE, "`¶user:`, $1");
}

const PREVIOUS_SUMMARY_HEAD = "[Summary of earlier history]";

/**
 * Length of the opening of a text-less archive's tail that a reader excluding
 * reasoning leaves out: an archive persisted without {@link Archive.text} keeps
 * only its edges, and the tail's lines before its first scope label continue a
 * section cut off in the dropped middle, whose scope is unknown.
 */
function unscopedTailLength(archive: Archive): number {
	const tail = archive.textTail ?? "";
	const labelled = tail.search(SECTION_START);
	return labelled < 0 ? tail.length : labelled;
}

/** `archive`'s kept source as a reader that excludes reasoning may unfold it. */
function sourceForReaderWithoutThinking(archive: Archive): string {
	if (archive.text) return archive.text;
	return [archive.textHead, (archive.textTail ?? "").slice(unscopedTailLength(archive))]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join(NEWLINE_GLYPH);
}

/**
 * What a reader that excludes assistant reasoning reads for a compaction
 * whose summary is `summary` and archive `archive`: the archive's
 * {@link Archive.withoutThinking} variant when it carries one, the original
 * when it carries no reasoning ({@link archiveIncludesThinking}), else a
 * fail-closed text-only form.
 * That form keeps no frames (pixels cannot be scrubbed), takes its text edges
 * from the source after every `¶think:` section is removed (so a section
 * crossing an edge cannot leak), counts the dropped middle as truncated, and
 * re-renders the summary without the reasoning legend; `details` restores its
 * file list. A summary the template did not write keeps its own words
 * ({@link viewSummary}).
 */
export function viewWithoutThinking(summary: string, archive: Archive, details?: CompactionDetails): ArchiveView {
	if (archive.withoutThinking) return archive.withoutThinking;
	if (!archiveIncludesThinking(summary, archive)) return { summary, archive };
	const source = sourceForReaderWithoutThinking(archive);
	const text = textWithoutThinking(source);
	const headChars = archive.textHead?.length ?? 0;
	const tailChars = archive.textTail?.length ?? 0;
	const fits = headChars + tailChars >= text.length;
	const textHead = fits ? text : text.slice(0, headChars);
	const textTail = fits || tailChars === 0 ? "" : text.slice(text.length - tailChars);
	const truncatedChars = archive.truncatedChars + (fits ? 0 : text.length - headChars - tailChars);
	const files = details ? formatFileList(details.readFiles, details.modifiedFiles) : "";
	return {
		summary: viewSummary(
			summary,
			textHead.length === 0 && files.length === 0
				? "No prior history."
				: prompt.render(snapcompactSummaryPrompt, {
						frameCount: 0,
						truncatedChars,
						includedPreviousSummary: text.startsWith(PREVIOUS_SUMMARY_HEAD),
						files: files.length > 0 ? files : undefined,
						includeThinking: false,
					}),
			true,
		),
		archive: {
			...(archive.runtimeVersion ? { runtimeVersion: archive.runtimeVersion } : {}),
			frames: [],
			totalChars: textHead.length + textTail.length,
			truncatedChars,
			...(text ? { text } : {}),
			...(textHead ? { textHead } : {}),
			...(textTail ? { textTail } : {}),
		},
	};
}

const FILES_SECTION_HEAD = "FILES\n===================\n";
const HISTORY_SECTION_HEAD = "HISTORY\n===================";

/**
 * The summary a reader reads with an archive view: `rendered`, the template's
 * summary for that view, when `summary` came from the template; otherwise
 * `summary`'s own words (say, an extension's), without reasoning when
 * `dropThinking`, followed by `rendered`, so the facts it alone holds survive
 * the swap and the reader still gets the guide to the view's text.
 */
export function viewSummary(summary: string, rendered: string, dropThinking: boolean): string {
	if (summary.trimEnd().endsWith(HISTORY_SECTION_HEAD)) return rendered;
	const own = (dropThinking ? textWithoutThinking(summary) : summary).trim();
	return own.length > 0 ? `${own}\n\n${rendered}` : rendered;
}

/** The FILES section of a snapcompact summary as it was rendered, or `undefined` when it lists none. */
function summaryFileSection(summary: string): string | undefined {
	const start = summary.indexOf(FILES_SECTION_HEAD);
	const end = summary.lastIndexOf(HISTORY_SECTION_HEAD);
	if (start < 0 || end < start) return undefined;
	const files = summary.slice(start + FILES_SECTION_HEAD.length, end).replace(TRAILING_LINE_BREAKS, "");
	return files.length > 0 ? files : undefined;
}

/**
 * A note for archives written by a different runtime version, returned for the
 * caller to attach as a leading text block beside the runtime-built archive
 * blocks. Render layer only: the stored compaction summary is never modified,
 * so `entry.summary === message.summary` matching in session maintenance keeps
 * working. Archived tool calls are stored verbatim; when a tool default changed
 * between the compacting and the running version (e.g. `edit.mode` hashline →
 * sloppy), replaying them verbatim is rejected until the agent re-issues the
 * call in the current format. Legacy archives predate the version stamp and
 * get no note (#23295).
 */
export function archiveFormatStalenessNote(archive: Archive | undefined): string | undefined {
	if (!archive?.runtimeVersion || archive.runtimeVersion === VERSION) return undefined;
	return prompt
		.render(archiveFormatStalenessTemplate, {
			archiveVersion: archive.runtimeVersion,
			runtimeVersion: VERSION,
		})
		.trimEnd();
}

/** Options for {@link viewWithoutFrames}. */
export interface ViewWithoutFramesOptions {
	/** `false` for a reader that excludes assistant reasoning ({@link readerIncludesThinking}). */
	includeThinking?: boolean;
	/** Most archive characters the reader takes; the middle past it is dropped, both ends kept. */
	maxChars?: number;
}

/** `archive`'s text regions cut to `maxChars`, keeping both ends and counting the cut middle as dropped. */
function keepEnds(archive: Archive, maxChars: number): Archive {
	if (archive.totalChars <= maxChars) return archive;
	let head = archive.textHead ?? "";
	let tail = archive.textTail ?? "";
	if (tail.length === 0) {
		const headChars = Math.ceil(maxChars / 2);
		tail = head.slice(head.length - (maxChars - headChars));
		head = head.slice(0, headChars);
	} else {
		const headChars = Math.min(head.length, Math.max(Math.ceil(maxChars / 2), maxChars - tail.length));
		const tailChars = Math.min(tail.length, maxChars - headChars);
		head = head.slice(0, headChars);
		tail = tail.slice(tail.length - tailChars);
	}
	const { textHead: _head, textTail: _tail, ...rest } = archive;
	return {
		...rest,
		totalChars: head.length + tail.length,
		truncatedChars: archive.truncatedChars + archive.totalChars - head.length - tail.length,
		...(head ? { textHead: head } : {}),
		...(tail ? { textTail: tail } : {}),
	};
}

/**
 * What a reader without image input reads for a compaction whose summary is
 * `summary` and archive `archive`: the archive's kept source
 * ({@link Archive.text}) as plain text in place of its frames, and the summary
 * re-rendered without the frame legend, its file list kept (one the template
 * did not write keeps its own words, {@link viewSummary}). With
 * `includeThinking: false` the text and legend also leave out reasoning, as
 * {@link viewWithoutThinking} does, without rendering frames this reader
 * cannot see; past `maxChars` the middle of the text is dropped. An archive
 * persisted without that source keeps its text edges and counts the imaged
 * middle as dropped; a reader without reasoning also skips the tail's lines
 * before its first scope label, whatever the summary declares. An archive with
 * no frames, no reasoning to drop and no text past `maxChars` is returned as is.
 */
export function viewWithoutFrames(
	summary: string,
	archive: Archive,
	options: ViewWithoutFramesOptions = {},
): ArchiveView {
	const excludeThinking = options.includeThinking === false;
	const dropThinking = excludeThinking && archiveIncludesThinking(summary, archive);
	// Without the whole source the tail may open inside a section cut off in the
	// dropped middle, whose scope is unknown (it may be reasoning even when no
	// edge shows a label); a reader without reasoning skips those lines (see
	// sourceForReaderWithoutThinking).
	const tail = archive.text ? "" : (archive.textTail ?? "");
	const tailStart = excludeThinking && tail ? tail.search(SECTION_START) : 0;
	const fits = options.maxChars === undefined || archive.totalChars <= options.maxChars;
	if (archive.frames.length === 0 && !dropThinking && fits && tailStart === 0) return { summary, archive };
	const scrub = (text: string): string => (dropThinking ? textWithoutThinking(text) : text);
	let textArchive: Archive;
	if (archive.text) {
		const text = scrub(archive.text);
		textArchive = {
			frames: [],
			totalChars: text.length,
			truncatedChars: archive.truncatedChars,
			text,
			textHead: text,
		};
	} else {
		const keptTail = tailStart < 0 ? "" : tail.slice(tailStart);
		const textHead = scrub(archive.textHead ?? "");
		const textTail = scrub(keptTail);
		const framedChars = archive.frames.reduce((sum, frame) => sum + frame.chars, 0);
		textArchive = {
			frames: [],
			totalChars: textHead.length + textTail.length,
			truncatedChars: archive.truncatedChars + framedChars + tail.length - keptTail.length,
			...(textHead ? { textHead } : {}),
			...(textTail ? { textTail } : {}),
		};
	}
	if (options.maxChars !== undefined) textArchive = keepEnds(textArchive, Math.max(0, Math.floor(options.maxChars)));
	const source = textArchive.text ?? textArchive.textHead ?? "";
	if (archive.runtimeVersion) textArchive.runtimeVersion = archive.runtimeVersion;
	return {
		summary: viewSummary(
			summary,
			prompt.render(snapcompactSummaryPrompt, {
				frameCount: 0,
				truncatedChars: textArchive.truncatedChars,
				includedPreviousSummary: source.startsWith(PREVIOUS_SUMMARY_HEAD),
				files: summaryFileSection(summary),
				includeThinking: summaryIncludesThinking(summary) && !dropThinking,
			}),
			dropThinking,
		),
		archive: textArchive,
	};
}

/** Loop phase of the synchronous stages of {@link compact}; each can block the event loop for hundreds of milliseconds on a long history. */
const COMPACT_LOOP_PHASE = "compaction.snapcompact";

/**
 * Run a snapcompact compaction over prepared messages. Fully local: serializes
 * the discarded history, appends it to the accumulated archive source text, and
 * re-renders that source into an ordered history layout: plain text at the
 * oldest edge, imaged middle, then plain text at the newest edge. The imaged
 * middle itself foveates (HQ/LQ/HQ) when it grows large.
 *
 * The full kept source persists on the archive (`text`) so each later compaction
 * unfolds and re-renders it coherently alongside the newly archived history.
 *
 * If the previous compaction was text-based, its summary is printed at the head
 * of the archive as `[Summary of earlier history]` so no continuity is lost.
 *
 * Building the source and planning the layout run as separate
 * `compaction.snapcompact` loop phases with an event-loop turn between them;
 * the font lookup between planning and rendering runs on a native worker.
 */
export async function compact<TMessage = Message>(
	preparation: CompactionPreparation<TMessage>,
	options?: Options<TMessage>,
): Promise<CompactionResult> {
	const { firstKeptEntryId, tokensBefore, previousSummary, previousPreserveData, fileOps } = preparation;
	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no ID - session may need migration");
	}
	const source = withLoopPhase(COMPACT_LOOP_PHASE, () => {
		const messages = preparation.messagesToSummarize.concat(preparation.turnPrefixMessages);
		const llmMessages = (options?.convertToLlm ?? defaultConvertToLlm)(messages);
		const serialized = serializeConversation(llmMessages, options);
		const previousArchive = getPreservedArchive(previousPreserveData);
		const excludeThinking = options?.includeThinking === false;
		const { text: archiveText, includedPreviousSummary } = archiveSource(
			serialized,
			previousArchive,
			previousSummary,
			excludeThinking,
		);
		const baseShape = options?.shape ?? resolveShapeForText(archiveText, options?.model);
		const frameSize = options?.frameSize ?? baseShape.frameSize;
		const high = frameSize === baseShape.frameSize ? baseShape : { ...baseShape, frameSize };
		const low = denseCompanion(high, options?.model);
		// The engine default caps archive growth; a caller-supplied maxFrames only
		// lowers it further (an upper limit), never raising it past the default.
		const maxFrames = Math.max(1, Math.min(options?.maxFrames ?? MAX_FRAMES_DEFAULT, MAX_FRAMES_DEFAULT));

		// An archive persisted without `text` (written before the text-first layout)
		// holds its middle only as frames, which cannot be re-rendered: the new
		// archive drops them, and for a reader without reasoning its tail's unscoped
		// opening too, so count both as dropped history instead of dropping silently.
		const droppedChars =
			(previousArchive?.truncatedChars ?? 0) +
			(previousArchive && previousArchive.text === undefined
				? previousArchive.frames.reduce((sum, frame) => sum + frame.chars, 0) +
					(excludeThinking ? unscopedTailLength(previousArchive) : 0)
				: 0);

		return {
			archiveText,
			high,
			low,
			maxFrames,
			droppedChars,
			includedPreviousSummary,
			previousStamp: previousArchive?.runtimeVersion,
			hasPreviousArchive: previousArchive !== undefined,
		};
	});
	await Bun.sleep(0);

	const { archiveText, high, includedPreviousSummary, previousStamp, hasPreviousArchive } = source;
	const planned = archiveText
		? withLoopPhase(COMPACT_LOOP_PHASE, () => planArchive(archiveText, high, source.low, source.maxFrames))
		: undefined;
	// Only the imaged middle needs a face. The text edges and the stored source keep every
	// character, so a later compaction on a machine with more fonts still sees the original.
	const fit = planned ? await fitForFrames(planned.frames.map(frame => frame.text).join("")) : null;
	const { layout, newFrames, dimOpen } = withLoopPhase(
		COMPACT_LOOP_PHASE,
		(): { layout: ArchiveLayout; newFrames: Promise<Frame>[]; dimOpen: boolean } => {
			const newFrames: Promise<Frame>[] = [];
			if (!planned || !fit) {
				const layout = {
					frames: [],
					textHead: archiveText,
					textTail: "",
					keptText: archiveText,
					truncatedChars: 0,
				};
				return { layout, newFrames, dimOpen: false };
			}
			// Re-render the planned frames, carrying any open dim span across every
			// boundary: textHead → frames → textTail.
			let dimOpen = planned.textHead.lastIndexOf(DIM_ON) > planned.textHead.lastIndexOf(DIM_OFF);
			for (const frame of planned.frames) {
				let pageText: string = dimOpen ? DIM_ON + frame.text : frame.text;
				dimOpen = pageText.lastIndexOf(DIM_ON) > pageText.lastIndexOf(DIM_OFF);
				if (frame.shape.stopwordDim) pageText = dimStopwords(pageText);
				newFrames.push(
					renderWithFont(applyFit(pageText, fit), frame.shape, frame.shape.frameSize, fit.fontId).then(
						rendered => ({
							data: rendered.data,
							mimeType: "image/png",
							cols: rendered.cols,
							rows: rendered.rows,
							chars: rendered.chars,
							variant: frame.shape.variant,
							lineRepeat: frame.shape.lineRepeat,
							...(frame.shape.columns === 2 ? { columns: 2 } : {}),
							...(frame.shape.stopwordDim ? { stopwordDim: true } : {}),
							...(frame.shape.imageDetail ? { detail: frame.shape.imageDetail } : {}),
						}),
					),
				);
			}
			return { layout: planned, newFrames, dimOpen };
		},
	);
	const truncatedChars = source.droppedChars + layout.truncatedChars;

	const textHead = layout.textHead;
	const textTail = layout.textTail.length > 0 ? (dimOpen ? DIM_ON : "") + layout.textTail : "";
	const textChars = textHead.length + textTail.length;

	const frames = await Promise.all(newFrames);
	const totalChars = frames.reduce((sum, frame) => sum + frame.chars, 0) + textChars;
	// Every grid the frames are drawn in, in reading order: when a long
	// archive's middle uses the dense companion, its rows (and, from a Claude
	// shape, columns) differ from the edge frames'.
	const grids: { cols: number; rows: number }[] = [];
	for (const { cols, rows } of frames) {
		if (!grids.some(grid => grid.cols === cols && grid.rows === rows)) grids.push({ cols, rows });
	}

	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	const files = formatFileList(readFiles, modifiedFiles, fileOps.read);

	let summary: string;
	if (frames.length === 0 && textHead.length === 0 && textTail.length === 0 && files.length === 0) {
		summary = "No prior history.";
	} else {
		summary = prompt.render(snapcompactSummaryPrompt, {
			frameCount: frames.length,
			docColumns: high.columns === 2,
			grids,
			sentenceInk: high.variant === "sent",
			stopwordDimmed: high.stopwordDim === true,
			lineRepeated: high.lineRepeat > 1,
			truncatedChars,
			includedPreviousSummary,
			files: files.length > 0 ? files : undefined,
			includeThinking: options?.includeThinking !== false,
		});
	}

	// A snapcompact pass replaces any provider-side compaction payload; strip the
	// OpenAI replacement history and the Anthropic compaction block like the
	// default summarizer path does.
	const basePreserve = stripProviderCompactionPreserveData(previousPreserveData) ?? {};
	const persistedText =
		layout.keptText.length > 0 && layout.textTail.length > 0
			? `${layout.keptText.slice(0, layout.keptText.length - layout.textTail.length)}${textTail}`
			: layout.keptText;
	// Stamp the archive with the version that wrote it — but the archive is
	// cumulative (earlier compactions' text is carried forward), so an existing
	// stamp is kept (oldest wins) and a legacy unstamped archive stays unstamped;
	// only a fresh archive gets the current version (#23295).
	const runtimeVersion = previousStamp ?? (hasPreviousArchive ? undefined : VERSION);
	const archive: Archive = {
		frames,
		totalChars,
		truncatedChars,
		...(persistedText.length > 0 ? { text: persistedText } : {}),
		...(textHead ? { textHead } : {}),
		...(textTail ? { textTail } : {}),
		...(runtimeVersion ? { runtimeVersion } : {}),
	};

	const textNote = textChars > 0 ? ` (+${textChars.toLocaleString()} chars as text)` : "";
	return {
		summary,
		shortSummary: `Archived ${totalChars.toLocaleString()} chars of history onto ${frames.length} snapcompact frame${frames.length === 1 ? "" : "s"}${textNote}`,
		firstKeptEntryId,
		tokensBefore,
		details: { readFiles, modifiedFiles },
		preserveData: { ...basePreserve, [PRESERVE_KEY]: archive },
	};
}
