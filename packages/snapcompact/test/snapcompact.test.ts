import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, Model, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { VERSION } from "@oh-my-pi/pi-utils";
import {
	type Archive,
	type ArchiveView,
	archiveInShape,
	archiveSourceText,
	type CompactionPreparation,
	type CompactionResult,
	compact,
	computeFileLists,
	createFileOps,
	DEFAULT_FRAME_DATA_BYTES_BUDGET,
	DEFAULT_PROVIDER_IMAGE_BUDGET,
	DIM_OFF,
	DIM_ON,
	dimStopwords,
	FRAME_DATA_BYTES_ESTIMATE,
	FRAME_TOKEN_ESTIMATE,
	type Frame,
	frameDataBytesBudget,
	frames,
	geometry,
	getPreservedArchive,
	historyBlocks,
	idealShapeVariant,
	images,
	isShape,
	isShapeVariantName,
	isUrlSchemePath,
	MAX_FRAMES_DEFAULT,
	maxFramesForDataBudget,
	NEWLINE_GLYPH,
	normalize,
	type Options,
	PRESERVE_KEY,
	plannedFrameTokens,
	providerFrameBudget,
	providerImageBudget,
	setFallbackProviderImageBudget,
	render,
	renderMany,
	resolveShape,
	resolveShapeForText,
	SHAPE_VARIANT_NAMES,
	SHAPES,
	type Shape,
	type ShapeTarget,
	type ShapeVariantName,
	scanRenderability,
	serializeConversation,
	stripPreservedArchive,
	textWithoutThinking,
	upsertFileOperations,
	viewWithoutFrames,
	viewWithoutThinking,
	archiveFormatStalenessNote,
	wrap,
} from "../src";

// Small frames keep render time negligible. Legacy 5x8 shape: 320px → 64 cols
// x 40 rows = 2560 chars. Default (anthropic 8x8r-bw): 40 cols x 20 rows = 800.
const SIZE = 320;
const WHITE = 0xffffff;
const HIGHLIGHT = 0xfff7c2;
const FRAME: Frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 64, rows: 40, chars: 10 };
const LEGEND = "- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.";
const LEGEND_NO_THINK = "`¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.";
/** Whether an installed face draws CJK; minimal installations may have none. */
const CJK_RENDERABLE = (await scanRenderability("你")).isSafe;

const user = (content: string): Message => ({ role: "user", content, timestamp: 0 });
const say = (text: string) => ({ type: "text" as const, text });
const think = (thinking: string) => ({ type: "thinking" as const, thinking });
const call = (id: string, name: string, args: Record<string, unknown>) => ({
	type: "toolCall" as const,
	id,
	name,
	arguments: args,
});

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"]): Message {
	return {
		role: "assistant",
		content,
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: ZERO_USAGE,
		stopReason: "stop",
		timestamp: 0,
	};
}

function toolResult(text: string, extra: Partial<ToolResultMessage> = {}): Message {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
		...extra,
	};
}

function makePreparation(overrides: Partial<CompactionPreparation<Message>> = {}): CompactionPreparation<Message> {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			user("Fix the login bug. The token expires too early!"),
			assistant([say("Fixed the TTL comparison in src/login.ts.")]),
		],
		turnPrefixMessages: [],
		tokensBefore: 99000,
		previousSummary: undefined,
		previousPreserveData: undefined,
		fileOps: createFileOps(),
		...overrides,
	};
}

/** Compacts `messages` at the small test frame size unless `options` says otherwise. */
function compactWith(
	messages: Message[],
	options: Options = {},
	overrides: Partial<CompactionPreparation<Message>> = {},
): Promise<CompactionResult> {
	return compact(makePreparation({ messagesToSummarize: messages, ...overrides }), { frameSize: SIZE, ...options });
}

/** Compacts `messages` on top of an earlier compaction's archive and, when given, its summary. */
function compactAfter(
	previous: { summary?: string; preserveData?: CompactionResult["preserveData"] },
	messages: Message[],
	options: Options = {},
): Promise<CompactionResult> {
	return compactWith(messages, options, {
		previousSummary: previous.summary,
		previousPreserveData: previous.preserveData,
	});
}

const NO_THINKING = { includeThinking: false };
const CONTINUE = [user("Continue after switching to Claude.")];

/** The fields of `value` named by `keys`, so `toEqual` treats an expected `undefined` like a missing field. */
function pick<T extends object>(value: T, keys: object): Partial<T> {
	const picked: Partial<T> = {};
	for (const key in keys) picked[key as keyof T] = value[key as keyof T];
	return picked;
}

const archiveOf = (result: CompactionResult) => getPreservedArchive(result.preserveData);
const archiveText = (result: CompactionResult) => archiveOf(result)?.text ?? "";
const legacyTextArchive = (text: string) => ({
	snapcompact: { frames: [], totalChars: text.length, truncatedChars: 0, text },
});
const blocksText = (archive: Archive) =>
	historyBlocks(archive)
		.map(block => (block.type === "text" ? block.text : ""))
		.join("\n");

/** The grids a summary's `Frame:` line states, as `colsxrows` ("29 or 40 characters wide" names two widths of one height). */
function statedGrids(summary: string): string[] {
	const line = summary.split("\n").find(text => text.includes("Frame:")) ?? "";
	return [...line.matchAll(/((?:\d+ or )*\d+) characters wide, up to (\d+) rows tall/g)].flatMap(([, widths, rows]) =>
		widths.split(" or ").map(cols => `${cols}x${rows}`),
	);
}

/** The distinct nominal grids of the frames, as `colsxrows`, in reading order. */
const frameGrids = (frames: readonly Frame[] = []) => [...new Set(frames.map(frame => `${frame.cols}x${frame.rows}`))];

/** Runs `fn` with `overrides` applied to `Bun.env` (`undefined` deletes), then restores the previous values. */
function withEnv(overrides: Readonly<Record<string, string | undefined>>, fn: () => void): void {
	const previous = Object.keys(overrides).map(key => [key, Bun.env[key]] as const);
	const apply = (entries: Iterable<readonly [string, string | undefined]>) => {
		for (const [key, value] of entries) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	};
	try {
		apply(Object.entries(overrides));
		fn();
	} finally {
		apply(previous);
	}
}

/** Decode the renderer's packed palette indices to RGB for visual assertions. */
function decodePng({ data }: { data: string }) {
	const png = Buffer.from(data, "base64");
	expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
	const width = png.readUInt32BE(16);
	const height = png.readUInt32BE(20);
	const depth = png[24];
	expect(png[25]).toBe(3);
	const parts: Uint8Array[] = [];
	const palette: number[] = [];
	for (let offset = 8; offset < png.length;) {
		const length = png.readUInt32BE(offset);
		const type = png.toString("ascii", offset + 4, offset + 8);
		const start = offset + 8;
		if (type === "IDAT") parts.push(png.subarray(start, start + length));
		if (type === "PLTE") {
			for (let i = start; i < start + length; i += 3) palette.push(png.readUIntBE(i, 3));
		}
		offset += 12 + length;
	}
	const raw = Bun.inflateSync(Buffer.concat(parts).subarray(2, -4));
	const perByte = 8 / depth;
	const stride = Math.ceil(width / perByte) + 1;
	const mask = (1 << depth) - 1;
	expect(raw.length).toBe(height * stride);
	const pixels = new Uint32Array(width * height);
	for (let y = 0; y < height; y++) {
		const row = y * stride;
		expect(raw[row]).toBe(0);
		for (let x = 0; x < width; x++) {
			const byte = raw[row + 1 + Math.floor(x / perByte)];
			const shift = 8 - ((x % perByte) + 1) * depth;
			pixels[y * width + x] = palette[(byte >> shift) & mask];
		}
	}
	return { width, height, depth, pixels };
}

describe("scanRenderability", () => {
	it.each([
		["function hello() { return 'world'; }", true],
		["café résumé naïve", true],
		// Whitespace, ANSI, and zero-width dim markers do not count.
		["\u001b[31mhello \u000e \u000f \n\t   world\u001b[0m", true],
		// Noncharacters are dropped, not counted.
		[`${"a".repeat(200)}\u{10ffff}`, true],
	])("scans %j", async (text, isSafe) => {
		expect(await scanRenderability(text)).toMatchObject({ isSafe, unrenderableRatio: isSafe ? 0 : 1 });
	});

	// U+0378 is unassigned: no face has a glyph for it, so it prints as ? up to 5% of the transcript.
	it.each([
		[`${"a".repeat(200)}\u{378}`, true, 1 / 201],
		[`${"a".repeat(10)}${"\u{378}".repeat(5)}`, false, 5 / 15],
	])("counts the glyphs %j prints as ?", async (text, isSafe, ratio) => {
		const res = await scanRenderability(text);
		expect(res.isSafe).toBe(isSafe);
		expect(res.unrenderableRatio).toBeCloseTo(ratio, 5);
	});
});

describe("file lists", () => {
	it("drops scheme:// URLs from legacy fileOps before rendering <files>", () => {
		const fileOps = createFileOps();
		fileOps.read.add("src/read-only.ts");
		fileOps.edited.add("src/edited.ts");
		fileOps.edited.add("conflict://1");
		fileOps.written.add("local://ctx.md");
		expect(computeFileLists(fileOps)).toEqual({ readFiles: ["src/read-only.ts"], modifiedFiles: ["src/edited.ts"] });
	});

	it("renders one grouped <files> tree with Read/Write/RW markers", () => {
		const read = new Set(["src/a.ts", "src/b.ts", "src/c.ts"]);
		expect(upsertFileOperations("", ["src/a.ts", "src/b.ts"], ["src/c.ts", "src/d.ts"], read)).toBe(
			"<files>\n# src/\na.ts (Read)\nb.ts (Read)\nc.ts (RW)\nd.ts (Write)\n</files>",
		);
		// Without a read set, modified files are Write.
		expect(upsertFileOperations("", [], ["c.ts"])).toBe("<files>\nc.ts (Write)\n</files>");
	});

	it.each([
		["conflict://1", true],
		["conflict://*", true],
		["local://ctx.md", true],
		["history://AuthLoader", true],
		["https://example.com/page", true],
		// Prefixed conflict typo form: scheme after a colon, not at start.
		["src/login.ts:conflict://3", true],
		["src/foo.ts", false],
		["C:/Users/me/file.ts", false],
		["db.sqlite:users", false],
		["archive.zip:dir/file.ts", false],
		["docs/compaction.md:100-170:raw", false],
	])("isUrlSchemePath(%j) is %p", (path, expected) => {
		expect(isUrlSchemePath(path)).toBe(expected);
	});
});

describe("normalize", () => {
	it.each([
		// Horizontal whitespace collapses; non-Latin-1 folds to ASCII.
		["a \t b   c", "a b c"],
		["x → y ✓ “quoted” — em…", `x -> y v "quoted" - em...`],
		["café größe", "café größe"],
		["box │─┌ emoji 🎞", "box |-+ emoji"],
		// Newline runs fold to one full-block glyph, trimmed at the edges.
		["a\n\n\tb   c\r\nd", `a${NEWLINE_GLYPH}b c${NEWLINE_GLYPH}d`],
		["\n\nbody\n", "body"],
		["  \n\t  ", ""],
		// Unrenderable characters vanish instead of printing `?`: whole ANSI sequences, controls, zero-width
		// format chars; accents compose; dim toggles survive.
		["\u001b[31mred\u001b[0m plain", "red plain"],
		["a\u0000b\u0007c\u200bd\ufeffe\u0301f", "abcdéf"],
		[`x ${DIM_ON}y${DIM_OFF} z`, `x ${DIM_ON}y${DIM_OFF} z`],
		// Kana and Hangul are kept independently of the installed fonts.
		["こんにちは カタカナ 안녕하세요", "こんにちは カタカナ 안녕하세요"],
		// Semantic emoji fold; decorative emoji drop.
		["✅ pass ⚠️ warn ❌ fail 😄", "[OK] pass [WARN] warn [FAIL] fail"],
		["✗ ✘", "x x"],
		// NFKD compatibility folding.
		["x⁵ ＨＥＬＬＯ ﬁle", "x5 HELLO file"],
		["step ① then ② section Ⅻ ⅓ cup", "step 1 then 2 section XII 1/3 cup"],
		["𝐇𝐞𝐥𝐥𝐨", "Hello"],
		["™ ‹q› ′ ″ ⇐ ↑", `TM <q> ' " <= ^`],
		// Decoration drops, but a noncharacter still triggers the text fallback.
		["emoji 🎞 \u{e000}\u{100000}\u{10ffff}", "emoji \u{10ffff}"],
	])("normalize(%j)", (input, expected) => {
		expect(normalize(input)).toBe(expected);
	});
});

describe("shape resolution", () => {
	const anthropic = (id: string) => ({ api: "anthropic-messages", id });
	const compat = (id: string) => ({ api: "openai-completions", id });
	const cursor = (id: string) => ({ provider: "cursor", api: "cursor-agent", id });
	const codex = { api: "openai-codex-responses", id: "gpt-6-astra" };
	const gpt2576 = Math.ceil(81 * 81 * 1.2);
	const gemini = { api: "google-generative-ai", id: "gemini-3.5-flash" };
	const highRes = { cellWidth: 11, frameSize: 1932 };
	const bedrockHaiku = {
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		id: "us.anthropic.claude-haiku-4-5-v1:0",
	};
	const opus46 = { class: "anthropic", family: "opus", revision: "4.6.0" } as const;
	// Pricing follows the provider's family shape, including its (absent) detail hint.
	const billed = (shape: Shape) => ({ frameTokenEstimate: shape.frameTokenEstimate, imageDetail: shape.imageDetail });

	it.each<[ShapeTarget, Partial<Shape>]>([
		// Unknown and absent APIs fall back to the unknown family default (8on22-bw, billed at the ceiling).
		[{ api: "some-future-api" }, { cellHeight: 22, variant: "bw" }],
		// The measured 8×16 grid applies only to Opus 5.5 and GPT-6.1 Terra.
		[compat("anthropic/claude-opus-5.5"), { cellWidth: 8, cellHeight: 16, frameSize: 1932 }],
		[compat("claude-opus-5-5"), { cellWidth: 8, cellHeight: 16, frameSize: 1932 }],
		[compat("claude-opus-4-8"), { cellWidth: 11, cellHeight: 16, frameSize: 1932 }],
		[compat("openai/gpt-6.1-terra"), { cellWidth: 8, cellHeight: 16, frameSize: 1568 }],
		[compat("gpt-6.1-sol"), { cellWidth: 8, cellHeight: 22, frameSize: 1568 }],
		// High-res Claude through an OpenAI gateway or on Vertex keeps its own tracked geometry, 1932px frame and
		// Anthropic billing (69² patches), never Gemini's; the gateway only adds its detail hint.
		[compat("anthropic/claude-fable-5"), { ...highRes, frameTokenEstimate: 4761, imageDetail: "original" }],
		[
			{ api: "google-vertex", id: "claude-fable-5@20250929" },
			{ ...highRes, frameTokenEstimate: 4761 },
		],
		[anthropic("claude-opus-4-8"), { frameSize: 1932 }],
		[anthropic("anthropic--claude-4.8-opus"), { frameSize: 1932 }],
		[anthropic("claude-opus-4-10"), { frameSize: 1932 }],
		// Versionless Fable aliases never parse a version but read the high-res tier by name (#8257).
		[compat("anthropic/claude-fable-latest"), { frameSize: 1932 }],
		[compat("~anthropic/claude-fable-latest"), { frameSize: 1932 }],
		// Opus 5+ shares the Anthropic visual-token cap (#8256), also mixed-case and past the old 9.10 bound.
		[anthropic("claude-opus-5"), { frameSize: 1932 }],
		[anthropic("CLAUDE-OPUS-5"), { frameSize: 1932 }],
		[anthropic("claude-opus-5-11"), { frameSize: 1932 }],
		[anthropic("claude-opus-5-5"), { frameTokenEstimate: 4761 }],
		// Gemini reads 2048px single-column frames with extra leading at a fixed bill, also behind a gateway.
		[gemini, { frameSize: 2048, cellHeight: 22, frameTokenEstimate: 1120, columns: undefined }],
		[compat("google/gemini-3.5-flash"), { frameTokenEstimate: 1120 }],
		// Cursor fits Claude and GPT images into 1024×1024 before the model reads them, also when the target
		// names only the host; readers whose host passes images through keep their own frame size.
		[cursor("claude-opus-5-high"), { cellWidth: 11, frameSize: 1024, frameTokenEstimate: 37 * 37 }],
		[cursor("gpt-5.4-nano"), { cellHeight: 22, frameSize: 1024, frameTokenEstimate: Math.ceil(32 * 32 * 1.2) }],
		[{ provider: "cursor", id: "claude-opus-5-high" }, { frameSize: 1024 }],
		[cursor("gemini-3.7-flash"), { frameSize: 2048 }],
		[
			{ provider: "anthropic", ...anthropic("claude-opus-5") },
			{ frameSize: 1932, frameTokenEstimate: 69 * 69 },
		],
		// Frames are priced by the reading model's lineage, not the wire API.
		[codex, { frameSize: 1568, frameTokenEstimate: 2882, imageDetail: "original" }],
		// The standard tier bills under its 1,568-token cap on every host, even for a forced 2576px variant.
		[compat("anthropic/claude-sonnet-4.6"), { frameTokenEstimate: 1521 }],
		[bedrockHaiku, { frameTokenEstimate: 1521 }],
		// A built model's identity wins over re-parsing its id, for its shape as for its price.
		[{ ...compat("house-vision-model"), identity: opus46 }, { frameTokenEstimate: 1521 }],
		[
			{ ...compat("house-vision-model"), identity: { class: "gemini", revision: "3.5.0" } },
			{ cellHeight: 22, frameSize: 2048, frameTokenEstimate: 1120 },
		],
		// Unversioned Claude aliases price at the high-res tier: 56² for a 1568px frame.
		[
			{ api: "openrouter", provider: "openrouter", id: "~anthropic/claude-opus-latest" },
			{ frameTokenEstimate: 56 * 56 },
		],
		// An unclassified model bills at its wire API's rule; with no rule at all it costs the ceiling.
		[compat("qwen/qwen3-vl"), { frameTokenEstimate: 2882 }],
		[{ api: "some-future-api", id: "qwen/qwen3-vl" }, { frameTokenEstimate: FRAME_TOKEN_ESTIMATE }],
	])("resolves %j to %j", (target, expected) => {
		expect(pick(resolveShape(target), expected)).toEqual(expected);
	});

	it.each<[ShapeVariantName, ShapeTarget, Partial<Shape>]>([
		// An explicit variant wins over identity detection, at the variant's own research frame size.
		["8x8r-bw", anthropic("claude-fable-5"), { lineRepeat: 2, frameSize: 1568 }],
		// Forced geometry survives; billing follows the provider, not the variant.
		["6x6u-sent", { api: "anthropic-messages" }, { cellWidth: 6, variant: "sent", ...billed(SHAPES.anthropic) }],
		["8x8r-bw", { api: "openai-responses" }, { lineRepeat: 2, ...billed(SHAPES.openai) }],
		// Billing at the variant's own frame size: the legacy 2576px frame caps Anthropic's visual-token budget,
		// stays at Gemini's fixed price, and costs 81² patches × 1.2 on GPT.
		[
			"5x8-bw",
			{ api: "google-generative-ai" },
			{ frameSize: 2576, frameTokenEstimate: SHAPES.google.frameTokenEstimate },
		],
		["5x8-bw", { api: "anthropic-messages" }, { frameTokenEstimate: 69 * 69 }],
		["5x8-bw", codex, { frameTokenEstimate: gpt2576 }],
		["5x8-bw", cursor("claude-opus-5-high"), { frameSize: 1024 }],
		["5x8-bw", anthropic("claude-opus-4-6"), { frameTokenEstimate: 1521 }],
	])("forces %s on %j to %j", (variant, target, expected) => {
		expect(pick(resolveShape(target, variant), expected)).toEqual(expected);
	});

	it("resolves whole family shapes for APIs, standard-tier Claude, and measured model lines", () => {
		expect(resolveShape({ api: "anthropic-messages" })).toEqual(SHAPES.anthropic);
		expect(resolveShape({ api: "anthropic-messages" }, "auto")).toEqual(SHAPES.anthropic);
		expect(resolveShape({ api: "openai-responses" })).toEqual(SHAPES.openai);
		expect(resolveShape({ api: "azure-openai-responses" })).toEqual(SHAPES.openai);
		expect(resolveShape({ api: "google-generative-ai" })).toEqual(SHAPES.google);
		expect(resolveShape(undefined)).toEqual(resolveShape({ api: "some-future-api" }));
		// Opus below 4.7 and older Sonnet downscale: 1568px family geometry under the standard 1,568-token cap
		// (39²); only Sonnet 4.6 was billing-verified.
		const standard = { ...SHAPES.anthropic, frameTokenEstimate: 1521 };
		expect(resolveShape(anthropic("claude-opus-4-6"))).toEqual(standard);
		expect(resolveShape(anthropic("claude-3-5-sonnet"))).toEqual(standard);
		expect(resolveShape(anthropic("claude-sonnet-4-6"))).toEqual({ ...standard, frameTokensVerified: true });
		// Kimi models resolve to 8on22-bw; GLM keeps 8on16-bw; unmeasured ids keep the API family default.
		expect(resolveShape(compat("moonshotai/kimi-k2.6"))).toEqual(resolveShape(compat("x"), "8on22-bw"));
		expect(resolveShape(compat("z-ai/glm-4.6v"))).toEqual(resolveShape(compat("x"), "8on16-bw"));
		// A GLM row the taxonomy leaves unclassified, on Bedrock's Anthropic-family wire: the residue
		// rule keeps GLM's grid instead of the wire's `11on16-bw`.
		const bedrockGlm = getBundledModel("amazon-bedrock", "global.zai.glm-5.3");
		expect(bedrockGlm.identity?.class).toBe("unknown");
		expect(resolveShape(bedrockGlm)).toEqual(resolveShape(bedrockGlm, "8on16-bw"));
		expect(resolveShape(compat("qwen/qwen3-vl"))).toEqual(SHAPES.openai);
		expect(idealShapeVariant("qwen/qwen3-vl")).toBeUndefined();
	});

	it("lets a model's configured shape replace its model-line default, below an explicit setting", () => {
		const gemini = { api: "google-generative-ai", id: "gemini-3.5-flash" } as const;
		const configured = (frameSize?: number) =>
			resolveShape({ ...gemini, snapcompactShape: { variant: "11on16-bw", frameSize } });
		expect(configured(1932)).toMatchObject({ cellWidth: 11, cellHeight: 16, frameSize: 1932 });
		// The variant's own frame size applies when none is configured or the configured one is out of range.
		for (const frameSize of [undefined, 4, 63, 2577, 100_000]) expect(configured(frameSize).frameSize).toBe(1568);
		expect(configured(64).frameSize).toBe(64);
		// Billing still follows the reader, not the borrowed shape.
		expect(configured(1932).frameTokenEstimate).toBe(resolveShape(gemini).frameTokenEstimate);
		// An unknown variant leaves the model-line default; an explicit setting wins over the model.
		expect(resolveShape({ ...gemini, snapcompactShape: { variant: "nope" } })).toEqual(resolveShape(gemini));
		expect(resolveShape({ ...gemini, snapcompactShape: { variant: "11on16-bw" } }, "8on22-bw").cellWidth).toBe(8);
	});

	it("draws Gemini 4 Neon/Carbon at 2048px and Gemini 4 Hydrogen at 1568px across providers", () => {
		const gemini4 = { cellWidth: 8, cellHeight: 22, frameSize: 2048 };
		const hydrogen = { cellWidth: 8, cellHeight: 22, frameSize: 1568 };
		expect(resolveShape(getBundledModel("openrouter", "google/gemini-4-neon"))).toMatchObject(gemini4);
		// Devin lists effort uids as standalone rows; Neon/Carbon stay at 2048px while Hydrogen uses 1568px.
		for (const id of ["gemini-4-carbon", "gemini-4-neon"]) {
			expect(resolveShape({ api: "devin-agent", provider: "devin", id })).toMatchObject(gemini4);
		}
		for (const target of [
			getBundledModel("google-ai-ultra", "gemini-4-hydrogen"),
			{ api: "devin-agent", provider: "devin", id: "gemini-4-hydrogen-xhigh" },
			{ api: "openai-completions", provider: "openrouter", id: "google/gemini-4-hydrogen" },
			getBundledModel("openrouter", "~google/gemini-hydrogen-latest"),
		] as const) {
			expect(resolveShape(target)).toMatchObject(hydrogen);
		}
	});

	it("renders frames no wider than the host's image edge", async () => {
		const shape = resolveShape(cursor("claude-opus-5-high"));
		const [frame] = await renderMany("cursor ".repeat(2000), { shape, maxFrames: 1 });
		expect(decodePng(frame).width).toBe(1024);
		// Targets naming only Cursor's wire reach the same backend.
		const model = { api: "cursor-agent", id: "claude-opus-5-high" };
		const [apiOnly] = await renderMany("cursor ".repeat(2000), { model, maxFrames: 1 });
		expect(decodePng(apiOnly).width).toBe(1024);
	});

	it.each<[ShapeTarget, ShapeVariantName | undefined, number]>([
		[{ api: "openai-codex-responses", id: "gpt-6.1-sol" }, undefined, 2882],
		[anthropic("claude-opus-5-5"), undefined, 4761],
		// Grok 4.5 matches Sol's price only through the unverified OpenAI-wire fallback; Grok 4.7's own rule is verified.
		[{ api: "openai-responses", provider: "xai", id: "grok-4.5" }, undefined, FRAME_TOKEN_ESTIMATE],
		[{ api: "openai-responses", provider: "xai", id: "grok-4.7" }, undefined, 2442],
		// DeepSeek V4.1 Flash via OpenRouter: its own verified rule, not the Anthropic-wire fallback's 3,136.
		[getBundledModel("openrouter", "deepseek/deepseek-v4.1-flash-1017"), undefined, 994],
		[anthropic("claude-opus-4-6"), undefined, FRAME_TOKEN_ESTIMATE],
		// A forced 2576px shape bills above the ceiling, verified or not.
		[{ api: "openai-codex-responses", id: "gpt-6.1-sol" }, "5x8-bw", gpt2576],
		[{ api: "openai-responses", provider: "xai", id: "grok-4.5" }, "5x8-bw", gpt2576],
	])("plans %j (variant %s) at its verified frame price, else at least the ceiling", (target, variant, tokens) => {
		expect(plannedFrameTokens(resolveShape(target, variant))).toBe(tokens);
	});

	it("plans unverified prices at the ceiling", () => {
		const sol = resolveShape({ api: "openai-codex-responses", id: "gpt-6.1-sol" });
		expect(sol.frameTokensVerified).toBe(true);
		expect(plannedFrameTokens({ ...sol, frameTokensVerified: false })).toBe(FRAME_TOKEN_ESTIMATE);
		const grok = resolveShape({ api: "openai-responses", provider: "xai", id: "grok-4.5" });
		expect(grok).toMatchObject({ frameTokenEstimate: 2882 });
		expect(grok.frameTokensVerified).toBeUndefined();
	});

	it("every catalog variant resolves to a complete, renderable shape", () => {
		for (const name of SHAPE_VARIANT_NAMES) {
			expect(isShapeVariantName(name)).toBe(true);
			expect(isShape(resolveShape({ api: "openai-responses" }, name))).toBe(true);
			expect(isShape(resolveShape(undefined, name))).toBe(true);
		}
		expect(isShapeVariantName("auto")).toBe(false);
		expect(isShapeVariantName("6x10-sent")).toBe(false);
		// The research winners are registered at their 1568px research frame size.
		const winners = [
			"6x12-dim",
			"8x13-bw",
			"8on16-bw",
			"doc-8on16-bw",
			"doc-8on16-sent",
			"doc-8on16-sent-dim",
		] as const;
		for (const name of winners) {
			expect(SHAPE_VARIANT_NAMES).toContain(name);
			expect(resolveShape(undefined, name).frameSize).toBe(1568);
		}
	});

	it("recognizes complete shape overrides and rejects malformed ones", () => {
		expect(isShape(SHAPES.openai)).toBe(true);
		expect(isShape({ ...SHAPES.openai, imageDetail: "original" })).toBe(true);
		expect(isShape({ ...SHAPES.openai, cellWidth: 0 })).toBe(false);
		expect(isShape({ ...SHAPES.openai, variant: "color" })).toBe(false);
		const doc = resolveShape(undefined, "doc-8on16-sent-dim");
		expect(isShape({ ...doc, columns: 1 })).toBe(true);
		expect(isShape({ ...doc, columns: 3 })).toBe(false);
		expect(isShape({ ...doc, wideCells: "no" })).toBe(false);
		expect(isShape({ ...doc, stopwordDim: 1 })).toBe(false);
	});

	it("gives CJK-heavy text more room between rows only in auto mode", () => {
		const cjk = "こんにちは 你好 안녕 世界 한국어";
		const model = { api: "anthropic-messages" } as const;
		expect(geometry(resolveShapeForText(cjk, model), 1568)).toEqual({ cols: 98, rows: 71, capacity: 6958 });
		const configured = { ...model, snapcompactShape: { variant: "8on22-bw", frameSize: 1024 } };
		expect(resolveShapeForText(cjk, configured)).toMatchObject({ cellWidth: 8, frameSize: 1024 });
		// Explicit variants win even for CJK; ASCII auto archives keep the provider/model shape.
		expect(resolveShapeForText(cjk, model, "8on16-bw")).toEqual(resolveShape(model, "8on16-bw"));
		const gpt = { api: "openai-responses", id: "gpt-5.5" } as const;
		const ascii = "function render(value: string) { return value.trim().toLowerCase(); }";
		expect(resolveShapeForText(ascii, gpt, "auto")).toEqual(resolveShape(gpt, "auto"));
	});

	it("images forwards the per-frame detail hint", () => {
		const archive = { frames: [{ ...FRAME, detail: "original" as const }, FRAME], totalChars: 20, truncatedChars: 0 };
		const [withDetail, without] = images(archive);
		expect(withDetail.detail).toBe("original");
		expect("detail" in without).toBe(false);
	});
});

describe("render", () => {
	it("produces an indexed PNG of the declared geometry with sentence-cycled ink (legacy 5x8)", async () => {
		expect(geometry(SHAPES.legacy, SIZE)).toEqual({ cols: 64, rows: 40, capacity: 2560 });
		const frame = await render("First sentence here. Second one differs.", SHAPES.legacy, SIZE);
		expect(frame).toMatchObject({ cols: 64, rows: 40, chars: 40 });
		const decoded = decodePng(frame);
		// A short page stays compact without creating a subminimum image.
		expect(decoded).toMatchObject({ width: SIZE, height: 64 });
		expect(decoded.pixels.some(rgb => rgb >> 16 > (rgb & 255))).toBe(true);
		expect(decoded.pixels.some(rgb => ((rgb >> 8) & 255) > (rgb & 255))).toBe(true);
	});

	it("pads a short final page without altering the printed rows", async () => {
		const shape = resolveShape(undefined, "8on22-bw");
		const [last] = await renderMany("x".repeat(83), { shape });
		const short = decodePng(last);
		const longer = decodePng(await render("x".repeat(83) + " ".repeat(113) + "y".repeat(400), shape));
		expect(short).toMatchObject({ width: 1568, height: 64 });
		expect(longer.height).toBe(88);
		expect(short.pixels.subarray(0, 22 * short.width)).toEqual(longer.pixels.subarray(0, 22 * short.width));
		expect(short.pixels.subarray(22 * short.width).every(pixel => pixel === WHITE)).toBe(true);
	});

	it("packs antialiased black ink at two bits even when scanlines need padding", async () => {
		const png = decodePng(await render("█Hello! █Again.", resolveShape(undefined, "8on16-bw"), 65));
		expect(png.depth).toBe(2);
		expect(png.pixels[15 * 65 + 7]).toBe(0);
		expect(png.pixels[31 * 65 + 7]).toBe(0);
		expect(png.pixels[15 * 65 + 64]).toBe(WHITE);
		expect(png.pixels.some(rgb => rgb !== 0 && rgb !== WHITE)).toBe(true);
	});

	it("renders the repeated grid with highlight bands, leaving them out of padding", async () => {
		const repeated = resolveShape({ api: "anthropic-messages" }, "8x8r-bw");
		expect(geometry(repeated, SIZE)).toEqual({ cols: 40, rows: 20, capacity: 800 });
		const full = decodePng(await render("Hello world. Again.", repeated, SIZE));
		expect(full.pixels.includes(HIGHLIGHT)).toBe(true);
		expect(full.pixels.subarray(0, 8 * full.width).some(rgb => rgb !== WHITE)).toBe(true);
		const padded = decodePng(await render("x", repeated));
		expect(padded.height).toBe(64);
		expect(padded.pixels.subarray(8 * padded.width, 16 * padded.width).includes(HIGHLIGHT)).toBe(true);
		expect(padded.pixels.subarray(16 * padded.width).every(pixel => pixel === WHITE)).toBe(true);
	});

	it("lightens stopwords without lightening content words", async () => {
		const shape = resolveShape(undefined, "6x12-dim");
		const [dim] = await renderMany("the archive", { shape, frameSize: 64 });
		const [plain] = await renderMany("the archive", { shape: { ...shape, stopwordDim: false }, frameSize: 64 });
		const normal = decodePng(plain).pixels;
		let changed = false;
		for (const [i, rgb] of decodePng(dim).pixels.entries()) {
			if (rgb === normal[i]) continue;
			changed = true;
			expect(i % 64).toBeLessThan(3 * shape.cellWidth);
			expect(rgb).toBeGreaterThan(normal[i]);
		}
		expect(changed).toBe(true);
	});

	it("rejects unsupported text instead of returning a PNG with missing glyphs", async () => {
		const shape = resolveShape(undefined, "cjk16-bw");
		await expect(render("font\u{10ffff}", shape, 64)).rejects.toThrow("No installed font covers");
	});

	it("caps printed characters at frame capacity", async () => {
		const { capacity } = geometry(SHAPES.legacy, SIZE);
		expect((await render("x".repeat(capacity + 500), SHAPES.legacy, SIZE)).chars).toBe(capacity);
	});

	it("fills a full pitch-black cell for the newline glyph", async () => {
		// Legacy 5x8 cells: the glyph at row 0, col 1 spans x 5..10, y 0..8.
		const frame = await render(`a${NEWLINE_GLYPH}b`, SHAPES.legacy, SIZE);
		expect(frame.chars).toBe(3); // the block occupies exactly one cell
		const { pixels, width } = decodePng(frame);
		// Pitch-black ink, even in the sentence-hue variant.
		for (let y = 0; y < 8; y++) for (let x = 5; x < 10; x++) expect(pixels[y * width + x]).toBe(0);
	});
});

describe("renderMany", () => {
	const options = { shape: SHAPES.anthropic, frameSize: SIZE };

	it("pages text into image blocks matching the predicted frame count", async () => {
		expect(await renderMany("", options)).toEqual([]);
		expect(await renderMany("  \n\t  ", options)).toEqual([]);
		expect(await frames("", options)).toBe(0);
		const [short] = await renderMany("hello world", options);
		expect(short).toMatchObject({ type: "image", mimeType: "image/png" });
		// The anthropic shape carries no detail hint.
		expect(short.detail).toBeUndefined();
		const text = "x".repeat(geometry(SHAPES.anthropic, SIZE).capacity * 2 + 10);
		expect(await renderMany(text, options)).toHaveLength(3);
		expect(await frames(text, options)).toBe(3);
	});

	it.skipIf(!CJK_RENDERABLE)(
		"counts wide CJK as two cells on a narrow grid and one on a full-width grid",
		async () => {
			const bitmap = resolveShape(undefined, "8on16-bw"); // cols 8 (even) at 64px
			const cap = geometry(bitmap, 64).capacity;
			// Wide glyphs take two cells, so half a frame's worth of cells fits as chars.
			expect(await frames("你".repeat(cap / 2), { shape: bitmap, frameSize: 64 })).toBe(1);
			expect(await frames("你".repeat(cap / 2 + 1), { shape: bitmap, frameSize: 64 })).toBe(2);
			// ASCII stays one cell per char on the same shape.
			expect(await frames("a".repeat(cap), { shape: bitmap, frameSize: 64 })).toBe(1);
			const spaced = resolveShape(undefined, "cjk16-bw");
			const spacedCap = geometry(spaced, 64).capacity;
			expect(await frames("你".repeat(spacedCap), { shape: spaced, frameSize: 64 })).toBe(1);
			expect(await frames("你".repeat(spacedCap + 1), { shape: spaced, frameSize: 64 })).toBe(2);
		},
	);

	it("honors maxFrames and propagates the shape's detail hint", async () => {
		const shape = SHAPES.openai;
		const text = "x".repeat(geometry(shape, SIZE).capacity * 3);
		const rendered = await renderMany(text, { shape, frameSize: SIZE, maxFrames: 2 });
		expect(rendered).toHaveLength(2);
		expect(rendered[0].detail).toBe("original");
	});
});

describe("serializeConversation", () => {
	const raw = { dimToolResults: false };
	const readA = call("c1", "read", { path: "a.ts" });

	it("renders compact role headings, merging consecutive same-role blocks and tool calls", () => {
		expect(serializeConversation([user("do the thing"), assistant([say("done")])])).toBe(
			"¶user:do the thing\n\n¶ai:done",
		);
		const sameRole = [user("hello"), user("world"), assistant([say("hi")]), assistant([say("there")])];
		expect(serializeConversation(sameRole)).toBe("¶user:hello\nworld\n\n¶ai:hi\nthere");
		const calls = [assistant([readA, call("c2", "read", { path: "b.ts" })])];
		expect(serializeConversation(calls)).toBe('¶call:read(path="a.ts")\nread(path="b.ts")');
		// An orphan tool result (call outside the window) renders standalone.
		expect(serializeConversation([toolResult("ok")], raw)).toBe("¶call:\n<out>\nok\n</out>");
		// Tool-result bodies are dimmed by default; stray toggles in content cannot forge a dim span.
		expect(serializeConversation([user(`hello ${DIM_ON}world`), toolResult("ok")])).toBe(
			`¶user:hello world\n\n¶call:\n<out>\n${DIM_ON}ok${DIM_OFF}\n</out>`,
		);
	});

	it("merges a tool call with its paired result, intent as a // comment", () => {
		const paired = [
			assistant([call("c1", "bash", { [INTENT_FIELD]: "Running tests", command: "bun test" })]),
			toolResult("3 pass", { toolCallId: "c1" }),
		];
		expect(serializeConversation(paired, raw)).toBe(
			'¶call:bash(command="bun test")//Running tests\n<out>\n3 pass\n</out>',
		);
		// The harness-derived intent wins over the raw intent arg, with newlines squashed.
		const derived = {
			...call("c1", "bash", { [INTENT_FIELD]: "raw arg", command: "ls" }),
			intent: "Derived\nintent  line",
		};
		expect(serializeConversation([assistant([derived])])).toBe('¶call:bash(command="ls")//Derived intent line');
		// Text before and after a call stays split around it; blank text/thinking blocks emit no heading.
		const ordered = [assistant([say("before"), readA, say("after")]), toolResult("file body", { toolCallId: "c1" })];
		expect(serializeConversation(ordered, raw)).toBe(
			'¶ai:before\n\n¶call:read(path="a.ts")\n<out>\nfile body\n</out>\n\n¶ai:after',
		);
		const blank = [assistant([think("   "), say(""), readA]), toolResult("body", { toolCallId: "c1" })];
		expect(serializeConversation(blank, raw)).toBe('¶call:read(path="a.ts")\n<out>\nbody\n</out>');
	});

	it("pairs duplicate historical IDs with the next result after each call", () => {
		const first = call("ollama:0:read", "read", { path: "AGENTS.md" });
		const second = call("ollama:0:read", "read", { path: "services.ts" });
		const history = [
			assistant([first]),
			toolResult("AGENTS file", { toolCallId: first.id, toolName: first.name }),
			assistant([second]),
			toolResult("services file", { toolCallId: second.id, toolName: second.name }),
		];
		expect(serializeConversation(history, raw)).toBe(
			'¶call:read(path="AGENTS.md")\n<out>\nAGENTS file\n</out>\n' +
				'read(path="services.ts")\n<out>\nservices file\n</out>',
		);
	});

	it("pairs repeated assistant message objects by call occurrence", () => {
		const turn = assistant([call("ollama:0:read", "read", { path: "a.ts" })]);
		const history = [
			turn,
			toolResult("first result", { toolCallId: "ollama:0:read", toolName: "read" }),
			turn,
			toolResult("second result", { toolCallId: "ollama:0:read", toolName: "read" }),
		];
		expect(serializeConversation(history, raw)).toBe(
			'¶call:read(path="a.ts")\n<out>\nfirst result\n</out>\n' + 'read(path="a.ts")\n<out>\nsecond result\n</out>',
		);
	});

	it("does not attach an earlier orphan to a later call with the same ID", () => {
		const later = call("ollama:0:read", "read", { path: "current.ts" });
		const history = [
			toolResult("old orphan", { toolCallId: later.id, toolName: later.name }),
			assistant([later]),
			toolResult("current result", { toolCallId: later.id, toolName: later.name }),
		];
		expect(serializeConversation(history, raw)).toBe(
			'¶call:\n<out>\nold orphan\n</out>\nread(path="current.ts")\n<out>\ncurrent result\n</out>',
		);
	});

	it("does not let an unanswered call consume a later same-ID result", () => {
		const history = [
			assistant([call("shared", "read", { path: "unanswered.ts" })]),
			assistant([call("shared", "read", { path: "answered.ts" })]),
			toolResult("answered result", { toolCallId: "shared", toolName: "read" }),
		];
		expect(serializeConversation(history, raw)).toBe(
			'¶call:read(path="unanswered.ts")\nread(path="answered.ts")\n<out>\nanswered result\n</out>',
		);
	});

	it("folds thinking into its own sections, dropped when includeThinking is false", () => {
		const turn = [assistant([think("weigh options"), say("the answer")])];
		expect(serializeConversation(turn)).toBe("¶think:weigh options\n\n¶ai:the answer");
		expect(serializeConversation(turn, { includeThinking: false })).toBe("¶ai:the answer");
		const thinkingOnly = [assistant([think("plan first"), readA])];
		expect(serializeConversation(thinkingOnly)).toBe('¶think:plan first\n\n¶call:read(path="a.ts")');
	});

	it("skips tool call/result pairs flagged useless without splitting the prose around them", () => {
		const drop = call("c-drop", "search", { pattern: "zzz_nothing" });
		const useless = toolResult("No matches found", { toolCallId: "c-drop", useless: true });
		expect(serializeConversation([assistant([say("before"), drop, say("after")]), useless])).toBe(
			"¶ai:before\nafter",
		);
		const mixed = [
			assistant([call("c-keep", "search", { pattern: "alpha" }), drop]),
			toolResult("alpha match found", { toolCallId: "c-keep" }),
			useless,
		];
		expect(serializeConversation(mixed, raw)).toBe('¶call:search(pattern="alpha")\n<out>\nalpha match found\n</out>');
		expect(serializeConversation([toolResult("no matches", { toolCallId: "c-orphan", useless: true })], raw)).toBe(
			"",
		);
		const emptyPair = [
			assistant([call("c-empty", "read", { path: "empty.ts" })]),
			toolResult("", { toolCallId: "c-empty" }),
		];
		expect(serializeConversation(emptyPair, raw)).toBe('¶call:read(path="empty.ts")');
	});

	it("truncates oversized tool results keeping head and tail at configured budgets", () => {
		// Default cap 2000 at 0.6 head ratio: 1200 head + 800 tail survive.
		const out = serializeConversation([toolResult(`HEAD-${"x".repeat(5000)}-TAIL`)]);
		expect(out).toStartWith(`¶call:\n<out>\n${DIM_ON}HEAD-`);
		expect(out).toContain("[…3010ch elided…]");
		expect(out).toEndWith(`-TAIL${DIM_OFF}\n</out>`);
		const text = "a".repeat(100);
		const tight = serializeConversation([toolResult(text)], { toolResultMaxChars: 10, truncateHeadRatio: 0.5 });
		expect(tight).toContain("[…90ch elided…]");
		// Infinity disables the cap.
		const off = serializeConversation([toolResult(text)], { toolResultMaxChars: Number.POSITIVE_INFINITY });
		expect(off).toContain(text);
	});

	it("caps oversized tool-call argument values and the whole argument list per call", () => {
		// JSON-encoded content is 3002 chars; per-value cap 500 elides 2502.
		const write = serializeConversation([
			assistant([call("c1", "write", { path: "a.ts", content: "y".repeat(3000) })]),
		]);
		expect(write).toContain('write(path="a.ts", content=');
		expect(write).toContain("[…2502ch elided…]");
		// 10 values x ~400 chars collapse to the 2000-char call budget plus markers.
		const args = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`arg${i}`, "z".repeat(400)]));
		const many = serializeConversation([assistant([call("c1", "tool", args)])]);
		expect(many).toContain("arg0=");
		expect(many).toContain("ch elided");
		expect(many.length).toBeLessThan(2200);
	});
});

describe("compact", () => {
	it("stores small archives as plain text with a legend and file list", async () => {
		const fileOps = createFileOps();
		fileOps.read.add("src/auth.ts");
		fileOps.edited.add("src/login.ts");
		const prep = makePreparation({ fileOps });
		const result = await compact(prep, { frameSize: SIZE });
		for (const legend of ["HISTORY", "`¶user:`", "`¶call:`", "`¶call:name(args)//intent`", "`¶think:`"]) {
			expect(result.summary).toContain(legend);
		}
		expect(result.summary).toContain("FILES\n===================\n# src/\nauth.ts (Read)\nlogin.ts (Write)");
		const archive = archiveOf(result)!;
		expect(archive).toMatchObject({ frames: [], truncatedChars: 0 });
		expect(archive.textTail).toBeUndefined();
		expect(historyBlocks(archive).map(block => block.type)).toEqual(["text"]);
		// The ¶think: legend goes when thinking is excluded.
		const withoutThinking = await compact(prep, { frameSize: SIZE, includeThinking: false });
		expect(withoutThinking.summary).toContain("`¶call:`");
		expect(withoutThinking.summary).not.toContain("`¶think:`");
	});

	it("carries dim tool-output spans from text into the first image frame", async () => {
		const messages = [user("Run the suite."), toolResult("FAIL ".repeat(330))];
		const [dim, plain] = await Promise.all([
			compactWith(messages, { maxFrames: 2 }),
			compactWith(messages, { maxFrames: 2, dimToolResults: false }),
		]);
		const pixels = (result: CompactionResult) => decodePng(archiveOf(result)!.frames[0]).pixels;
		const bright = pixels(plain);
		expect(pixels(dim).some((rgb, i) => rgb > bright[i] && rgb !== WHITE)).toBe(true);
	});

	it("keeps plain text at both edges and images in the middle", async () => {
		const longText = `HEAD sentinel AA. ${"Important fact number one. ".repeat(400)}TAIL sentinel QQZZ.`;
		const archive = archiveOf(await compactWith([user(longText)], { maxFrames: 5 }))!;
		expect(archive.frames).toHaveLength(5);
		expect(archive.textHead).toContain("HEAD sentinel AA");
		expect(archive.textTail).toContain("TAIL sentinel QQZZ");
		const blocks = historyBlocks(archive);
		expect(blocks.map(block => block.type)).toEqual(["text", ...Array(5).fill("image"), "text"]);
		expect(blocks[0]).toMatchObject({ text: expect.stringContaining("imaged middle below") });
		expect(blocks.at(-1)).toMatchObject({ text: expect.stringContaining("imaged middle above") });
	});

	it("uses three HQ image frames on each edge when the budget allows", async () => {
		const hugeText = `HEAD sentinel. ${"Important fact number one. ".repeat(1000)}TAIL sentinel.`;
		const result = await compactWith([user(hugeText)], { model: { api: "anthropic-messages" }, maxFrames: 7 });
		const archive = archiveOf(result)!;
		const hi = geometry(SHAPES.anthropic, SIZE).cols;
		const cols = archive.frames.map(frame => frame.cols);
		expect(cols).toHaveLength(7);
		expect([...cols.slice(0, 3), ...cols.slice(-3)]).toEqual(Array(6).fill(hi));
		expect(cols[3]).toBeGreaterThan(hi);
		expect(statedGrids(result.summary)).toEqual(frameGrids(archive.frames));
	});

	it("states both grids of an overflowing 8on22/8on16 archive", async () => {
		// 8on22-bw edges with an 8on16-bw middle: same width, more rows.
		const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i} ${"x".repeat(i % 40)} id ${i * 7}`);
		const model = { api: "openai-responses", id: "gpt-5.5" };
		const result = await compactWith([user(lines.join("\n"))], { model, maxFrames: 10, frameSize: undefined });
		const archive = archiveOf(result)!;
		expect(archive.truncatedChars).toBeGreaterThan(0);
		expect(frameGrids(archive.frames)).toEqual(["196x71", "196x98"]);
		expect(statedGrids(result.summary)).toEqual(["196x71", "196x98"]);
	});

	it("keeps overflowing 2048px Gemini archives in 8on22-bw while preserving 1568px foveation", async () => {
		const messages = [
			user(Array.from({ length: 40_000 }, (_, i) => `line ${i} ${"x".repeat(i % 40)} id ${i * 7}`).join("\n")),
		];
		const model = { api: "google-interactions", provider: "google-ai-ultra", id: "gemini-4-neon" } as const;
		const compact10 = (target: ShapeTarget) =>
			compactWith(messages, { model: target, maxFrames: 10, frameSize: undefined });
		const result = await compact10(model);
		const archive = archiveOf(result)!;
		expect(archive.truncatedChars).toBeGreaterThan(0);
		expect(frameGrids(archive.frames)).toEqual(["256x93"]);
		expect(statedGrids(result.summary)).toEqual(["256x93"]);
		expect(archiveInShape(archive, resolveShape(model), model)).toBe(true);
		// Below 1568px, dense middle foveation stays active.
		const small = await compact10({ ...model, snapcompactShape: { variant: "8on22-bw", frameSize: 1568 } });
		expect(frameGrids(archiveOf(small)!.frames)).toEqual(["196x71", "196x98"]);
		// Non-Google wires (Devin, OpenRouter) follow the same rule and reject legacy 256x128 middle frames.
		const devinCarbon = { api: "devin-agent", provider: "devin", id: "gemini-4-carbon" } as const;
		const openrouterNeon = { api: "openai-completions", provider: "openrouter", id: "google/gemini-4-neon" } as const;
		const openrouterArchive = archiveOf(await compact10(openrouterNeon))!;
		expect(frameGrids(openrouterArchive.frames)).toEqual(["256x93"]);
		const legacy = (base: Archive): Archive => ({
			...base,
			frames: base.frames.map((f, i) => (i === 3 ? { ...f, rows: 128 } : f)),
		});
		expect(archiveInShape(legacy(archive), resolveShape(model), model)).toBe(false);
		expect(archiveInShape(archive, resolveShape(devinCarbon), devinCarbon)).toBe(true);
		expect(archiveInShape(legacy(archive), resolveShape(devinCarbon), devinCarbon)).toBe(false);
		expect(archiveInShape(legacy(openrouterArchive), resolveShape(openrouterNeon), openrouterNeon)).toBe(false);
	});

	it("states the dense grid alone when an archive's only frame is its dense middle", async () => {
		const model = { api: "openai-responses", id: "gpt-5.5" };
		const result = await compactWith([user("dense middle line. ".repeat(400))], {
			model,
			frameSize: 64,
			maxFrames: 1,
		});
		const { cols, rows } = geometry(resolveShape(undefined, "8on16-bw"), 64);
		expect(frameGrids(archiveOf(result)?.frames)).toEqual([`${cols}x${rows}`]);
		expect(statedGrids(result.summary)).toEqual([`${cols}x${rows}`]);
	});

	it("keeps the entire transcript as text when too many characters cannot be covered", async () => {
		const text = `${"readable history ".repeat(100)}${"\u{378}".repeat(200)}`;
		const options = { shape: SHAPES.openai, frameSize: 64, maxFrames: 1 };
		expect(await frames(text, options)).toBe(0);
		expect(await renderMany(text, options)).toEqual([]);
		const archive = archiveOf(await compactWith([user(text)], options))!;
		expect(archive).toMatchObject({ frames: [], truncatedChars: 0 });
		expect(archive.textHead).toContain(text);
	});

	it("renders frames when current and archived terminal output contain Nerd Font icons", async () => {
		const text = `\u{F0349} Session title ${"earlier output ".repeat(40)}`;
		const messages = [toolResult(`${"recent output ".repeat(40)}\n\u{F0AA5} Model\n\u{F12B7} Working...`)];
		const options = { shape: SHAPES.openai, frameSize: 128, maxFrames: 3 };
		const archive = archiveOf(await compactAfter({ preserveData: legacyTextArchive(text) }, messages, options))!;
		expect(archive.frames[0]?.mimeType).toBe("image/png");
		expect(archive.textHead?.trimStart()).toStartWith("Session title");
		expect(archive.textTail).toContain(`Model${NEWLINE_GLYPH}Working...`);
		expect(archive.text).not.toMatch(/\p{Co}/u);
	});
	it("frames a history whose few uncoverable characters print as ? without rewriting its text", async () => {
		const archive = archiveOf(await compactWith([user(`${"readable history ".repeat(200)}\u{378} tail`)]))!;
		expect(archive.frames.length).toBeGreaterThan(0);
		// The stored source and the plain-text edge keep the character; only frame pixels fall back.
		expect(archive.text).toContain("\u{378} tail");
		expect(archive.textTail).toContain("\u{378} tail");
	});

	it("re-renders later compactions from the kept source text, keeping the original head", async () => {
		const first = await compactWith([user(`ORIGINAL BEGINNING SENTINEL. ${"A long first turn. ".repeat(600)}`)], {
			maxFrames: 5,
		});
		const archive = archiveOf(await compactAfter(first, [user("A short follow-up turn.")], { maxFrames: 5 }))!;
		expect(archive.frames).toHaveLength(5);
		expect(archive.text).toContain("ORIGINAL BEGINNING SENTINEL.");
		expect(archive.text).toContain("A short follow-up turn.");
		expect(archive.textHead).toContain("ORIGINAL BEGINNING SENTINEL.");
		expect(archive.textTail ?? archive.textHead).toContain("A short follow-up turn.");
	});

	it("re-compacting with a smaller maxFrames than the previous archive shrinks the frame count", async () => {
		const text = `HEAD SENTINEL. ${"Important fact number one. ".repeat(1000)}TAIL SENTINEL.`;
		const first = await compactWith([user(text)], { maxFrames: 7 });
		expect(archiveOf(first)?.frames).toHaveLength(7);
		// No new messages: rebuild the SAME archive at a reduced budget, the dead-end rescue path for a trailing
		// over-threshold archive.
		const shrunk = archiveOf(await compactAfter(first, [], { maxFrames: 3 }))!;
		expect(shrunk.frames.length).toBeGreaterThan(0);
		expect(shrunk.frames.length).toBeLessThanOrEqual(3);
		expect(shrunk.textHead ?? shrunk.text).toContain("HEAD SENTINEL.");
	});

	it("keeps continuity for legacy frame-only archives by falling back to the prior summary, counting the frames as dropped", async () => {
		const legacyFrame = { data: btoa("legacy-frame"), mimeType: "image/png", cols: 1, rows: 1, chars: 12 };
		const result = await compactAfter(
			{
				summary: "Legacy beginning summary: user approved PLAN.md and started auth work.",
				preserveData: { snapcompact: { frames: [legacyFrame], totalChars: 12, truncatedChars: 0 } },
			},
			[user("New work after a legacy archive.")],
			{ maxFrames: 5 },
		);
		expect(archiveText(result)).toContain("Legacy beginning summary");
		expect(result.summary).toContain("condensed digest of still-older context");
		// The frames hold history no re-render can recover: counted as dropped, which the summary reports.
		expect(archiveOf(result)?.truncatedChars).toBe(12);
	});

	it("strips the OpenAI remote payload and preserves unrelated preserveData", async () => {
		const first = await compact(makePreparation(), { frameSize: SIZE });
		const remote = { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] }, appKey: "kept" };
		const preserveData = { ...first.preserveData, ...remote };
		const second = await compactAfter({ summary: first.summary, preserveData }, [user("A new turn happened.")]);
		expect(second.summary).not.toContain("[Summary of earlier history]");
		expect(second.preserveData?.openaiRemoteCompaction).toBeUndefined();
		expect(second.preserveData?.appKey).toBe("kept");
	});

	it("scrubs every paragraph of prior ¶think: sections only when thinking is excluded", async () => {
		const first = await compactWith([
			user("Investigate the flaky auth test."),
			assistant([
				think("First reasoning paragraph.\n\nSecond reasoning paragraph.\nThird reasoning line."),
				say("The token clock is skewed."),
			]),
		]);
		const prior = { preserveData: first.preserveData };
		expect(archiveText(await compactAfter(prior, CONTINUE))).toContain("¶think:");
		const scrubbed = archiveText(await compactAfter(prior, CONTINUE, NO_THINKING));
		expect(scrubbed).not.toContain("¶think:");
		expect(scrubbed).not.toContain("reasoning");
		expect(scrubbed).toContain("Investigate the flaky auth test.");
		expect(scrubbed).toContain("The token clock is skewed.");
	});

	it("scrubs multi-paragraph ¶think: sections from legacy archive text with real newlines", async () => {
		const text =
			"¶user: Investigate the flaky auth test.\n¶think: First reasoning paragraph.\n\nSecond reasoning paragraph.\n¶ai: The token clock is skewed.";
		const second = await compactAfter({ preserveData: legacyTextArchive(text) }, CONTINUE, NO_THINKING);
		expect(archiveText(second)).not.toContain("reasoning");
		expect(archiveText(second)).toContain("Investigate the flaky auth test.");
		expect(archiveText(second)).toContain("The token clock is skewed.");
	});

	it("keeps a ¶think: line printed inside archived tool output", async () => {
		const first = await compactWith([
			assistant([call("call-1", "bash", { command: "cat dump.txt" })]),
			toolResult("dump start\n¶think: dumped line\ndump end"),
			assistant([say("Read the dump.")]),
		]);
		const second = await compactAfter({ preserveData: first.preserveData }, CONTINUE, NO_THINKING);
		expect(archiveText(second)).toContain("¶think: dumped line");
		expect(archiveText(second)).toContain("dump end");
		expect(archiveText(second)).toContain("Read the dump.");
	});
});

describe("frame data budget", () => {
	const budget = DEFAULT_FRAME_DATA_BYTES_BUDGET;
	const highResFrames = Math.floor(budget / FRAME_DATA_BYTES_ESTIMATE);
	const opus = getBundledModel("anthropic", "claude-opus-5-5");
	const sol = getBundledModel("openai-codex", "gpt-6.1-sol");

	it("gives the default 1568px shapes more of the same byte budget", () => {
		const codex = { api: "openai-codex-responses", id: "gpt-6-astra" } as const;
		const framesFor = (target: ShapeTarget, variant?: ShapeVariantName) =>
			maxFramesForDataBudget(resolveShape(target, variant), budget);
		expect(framesFor({ api: "anthropic-messages", id: "claude-opus-4-8" })).toBe(highResFrames);
		expect(framesFor(codex)).toBe(26);
		expect(framesFor({ api: "anthropic-messages", id: "claude-sonnet-4-5" })).toBe(26);
		// Frames larger than 1932px, and inkier 1568px variants, keep the 1932px charge.
		expect(framesFor({ api: "google-generative-ai", id: "gemini-3.5-flash" })).toBe(highResFrames);
		for (const variant of ["8x13-bw", "6x12-dim", "doc-8on16-sent-dim", "8on16-bw", "cjk16-bw"] as const) {
			expect(framesFor(codex, variant)).toBe(highResFrames);
		}
	});

	it("gives frames half the deployment's inline-image budget, and the default elsewhere", () => {
		const throughProxy = (model: Model) => buildModel({ ...toModelSpec(model), baseUrl: "https://proxy.example/v1" });
		expect(frameDataBytesBudget(opus)).toBe(60_000_000);
		expect(frameDataBytesBudget(sol)).toBe(12_000_000);
		// A rerouted baseUrl has its own body limit; so does a host without a budget rule.
		expect(frameDataBytesBudget(throughProxy(opus))).toBe(budget);
		expect(frameDataBytesBudget(throughProxy(sol))).toBe(budget);
		expect(frameDataBytesBudget(getBundledModel("openrouter", "anthropic/claude-opus-5.5"))).toBe(budget);
		expect(frameDataBytesBudget(undefined)).toBe(budget);
		// Opus's 1932px frames: 17 under the default, 352 under Anthropic's share.
		expect(maxFramesForDataBudget(resolveShape(opus), budget)).toBe(17);
		expect(maxFramesForDataBudget(resolveShape(opus), frameDataBytesBudget(opus))).toBe(352);
	});

	it.each([
		["ANTHROPIC_BASE_URL", { ANTHROPIC_BASE_URL: "https://anthropic-proxy.example/v1" }],
		["FOUNDRY_BASE_URL", { CLAUDE_CODE_USE_FOUNDRY: "1", FOUNDRY_BASE_URL: "https://foundry-proxy.example" }],
	] as const)("a %s reroute gives official Anthropic models the proxy's 3 MB budget and 90 images", (_, reroute) => {
		const official = {
			ANTHROPIC_BASE_URL: undefined,
			CLAUDE_CODE_USE_FOUNDRY: undefined,
			FOUNDRY_BASE_URL: undefined,
		};
		withEnv(official, () => {
			expect(frameDataBytesBudget(opus)).toBe(60_000_000);
			expect(providerImageBudget(opus)).toBe(600);
		});
		withEnv({ ...official, ...reroute }, () => {
			expect(frameDataBytesBudget(opus)).toBe(budget);
			expect(providerImageBudget(opus)).toBe(90);
			// Anthropic's env reroute leaves the Codex backend official.
			expect(frameDataBytesBudget(sol)).toBe(12_000_000);
			expect(providerImageBudget(sol)).toBe(2000);
		});
	});

	it("caps images at the deployment's budget and unknown hosts at the safe floor", () => {
		const ramp = buildModel({ ...toModelSpec(opus), provider: "ramp" });
		expect(providerImageBudget(ramp)).toBe(DEFAULT_PROVIDER_IMAGE_BUDGET);
		expect(providerImageBudget(undefined)).toBe(DEFAULT_PROVIDER_IMAGE_BUDGET);
		// The archive gets half the image budget, so live images have the other half.
		expect(providerFrameBudget(ramp)).toBe(Math.floor(DEFAULT_PROVIDER_IMAGE_BUDGET / 2));
		// The frame cap never exceeds the default frame count, even under a 600-image budget.
		expect(providerFrameBudget(opus)).toBe(MAX_FRAMES_DEFAULT);
		const haiku = getBundledModel("anthropic", "claude-haiku-4-5");
		expect(providerFrameBudget(haiku)).toBe(Math.floor(providerImageBudget(haiku) / 2));
		// A one-image budget still carries one frame.
		try {
			setFallbackProviderImageBudget(1);
			expect(providerFrameBudget(ramp)).toBe(1);
		} finally {
			setFallbackProviderImageBudget(undefined);
		}
	});

	it("raises Claude's image count only on the hosts that take it", () => {
		const claude = (provider: string, baseUrl: string) =>
			providerImageBudget(buildModel({ ...toModelSpec(opus), provider, baseUrl }));
		expect(claude("nanogpt", "https://nano-gpt.com/api/v1")).toBe(90);
		expect(claude("nanogpt", "https://api.nano-gpt.com/v1")).toBe(DEFAULT_PROVIDER_IMAGE_BUDGET);
		expect(claude("snowflake", "https://account.snowflakecomputing.com/api/v2/cortex/v1")).toBe(20);
		expect(claude("ramp", "https://gateway.example.com")).toBe(DEFAULT_PROVIDER_IMAGE_BUDGET);
	});

	it("applies the configured fallback only to hosts no rule budgets", () => {
		const ramp = buildModel({ ...toModelSpec(opus), provider: "ramp" });
		try {
			setFallbackProviderImageBudget(50);
			expect(providerImageBudget(ramp)).toBe(50);
			expect(providerImageBudget(opus)).not.toBe(50);
			setFallbackProviderImageBudget("off");
			expect(providerImageBudget(ramp)).toBe(Number.POSITIVE_INFINITY);
			expect(providerFrameBudget(ramp)).toBe(MAX_FRAMES_DEFAULT);
		} finally {
			setFallbackProviderImageBudget(undefined);
		}
		expect(providerImageBudget(ramp)).toBe(DEFAULT_PROVIDER_IMAGE_BUDGET);
	});
});

describe("archive helpers", () => {
	const base = { frames: [FRAME], totalChars: 10, truncatedChars: 0 };
	const preserved = (archive: unknown) => getPreservedArchive({ [PRESERVE_KEY]: archive });
	// Legacy archive without whole source: the tail may open inside a thought whose label sat in the imaged middle.
	const legacy = {
		frames: [FRAME],
		totalChars: 100,
		truncatedChars: 0,
		textHead: "¶user: ask\n¶ai: answer one",
		textTail: "secret continuation\n¶ai: answer two",
	};

	it("getPreservedArchive validates payloads and their no-reasoning variant", () => {
		expect(getPreservedArchive(undefined)).toBeUndefined();
		expect(preserved("nope")).toBeUndefined();
		expect(preserved({ frames: [] })).toBeUndefined();
		expect(preserved(base)).toEqual(base);
		const variant: ArchiveView = { summary: "plain legend", archive: { ...base, text: "¶ai: hi" } };
		expect(preserved({ ...base, withoutThinking: variant })).toEqual({ ...base, withoutThinking: variant });
		for (const malformed of [
			{ summary: "", archive: variant.archive },
			{ summary: "s", archive: { frames: [] } },
		]) {
			expect(preserved({ ...base, withoutThinking: malformed })).toEqual(base);
		}
	});

	describe("viewWithoutThinking", () => {
		// Ends like a template-rendered summary, which a view renders again (`viewSummary`).
		const THINKING_SUMMARY = `Archived transcript scopes:\n${LEGEND}\nHISTORY\n===================`;

		it("reads the stored variant, or the original when its summary declares no reasoning", () => {
			const variant: ArchiveView = { summary: "plain", archive: base };
			expect(viewWithoutThinking(THINKING_SUMMARY, { ...base, withoutThinking: variant })).toBe(variant);
			expect(viewWithoutThinking("no scopes", base)).toEqual({ summary: "no scopes", archive: base });
		});

		it("fails closed to text edges without frames, reasoning or its legend", () => {
			// The head edge ends inside a reasoning section: stripping the whole source before cutting the edges
			// keeps its continuation out too.
			const text =
				"¶user: ask\n¶think: secret one\n\nsecret two\n¶ai: answer one\nfiller middle line\n¶ai: answer two";
			const textHead = text.slice(0, text.indexOf("secret two") + 6);
			const textTail = "¶ai: answer two";
			const view = viewWithoutThinking(
				THINKING_SUMMARY,
				{ frames: [FRAME], totalChars: 100, truncatedChars: 5, text, textHead, textTail },
				{ readFiles: ["src/a.ts"], modifiedFiles: [] },
			);
			expect(view.archive.frames).toEqual([]);
			const sent = `${view.summary}\n${blocksText(view.archive)}`;
			for (const leak of ["¶think:", "secret", "assistant reasoning"]) expect(sent).not.toContain(leak);
			expect(sent).toContain(LEGEND_NO_THINK);
			expect(sent).toContain("a.ts (Read)");
			expect(view.archive.textHead).toStartWith("¶user: ask\n¶ai: answer one");
			expect(view.archive.textTail).toBe(textTail);
			const stripped = "¶user: ask\n¶ai: answer one\nfiller middle line\n¶ai: answer two";
			expect(view.archive.truncatedChars).toBe(5 + stripped.length - textHead.length - textTail.length);
		});

		it("leaves out a tail's opening lines when the archive kept no whole source to scope them", async () => {
			// Both the fail-closed view and a re-render skip it.
			const sent = blocksText(viewWithoutThinking(THINKING_SUMMARY, legacy).archive);
			expect(sent).not.toContain("secret");
			expect(sent).toContain("answer two");
			const rendered = await compactAfter({ preserveData: { [PRESERVE_KEY]: legacy } }, CONTINUE, NO_THINKING);
			expect(archiveText(rendered)).not.toContain("secret");
			expect(archiveText(rendered)).toContain("answer two");
			// The frame and the left-out tail opening both count as dropped.
			expect(archiveOf(rendered)?.truncatedChars).toBe(FRAME.chars + "secret continuation\n".length);
		});

		it("fails closed when the summary declares no reasoning scope but the archive's text keeps a thought", () => {
			const text = "¶user: ask\n¶think: secret\n¶ai: answer";
			const archive = { frames: [FRAME], totalChars: text.length, truncatedChars: 0, text, textHead: text };
			const view = viewWithoutThinking("Summarized by an extension.", archive);
			expect(view.archive.frames).toEqual([]);
			const sent = `${view.summary}\n${archiveSourceText(view.archive)}`;
			expect(sent).not.toContain("secret");
			expect(sent).toContain("answer");
			// The extension's own words lead, followed by the template's guide to the view's text.
			expect(view.summary).toStartWith("Summarized by an extension.\n\n");
			expect(view.summary.trimEnd()).toEndWith("HISTORY\n===================");
			// Those words lose any reasoning they quote.
			const quoting = viewWithoutThinking("Extension notes.\n¶think: secret plan\n¶ai: done", archive);
			expect(quoting.summary).toStartWith("Extension notes.\n¶ai: done\n\n");
			expect(quoting.summary).not.toContain("secret plan");
		});
	});

	describe("viewWithoutFrames", () => {
		const EXTENSION = "Summarized by an extension.";
		function sentText(view: ArchiveView): string {
			expect(historyBlocks(view.archive).every(block => block.type === "text")).toBe(true);
			return `${view.summary}\n${blocksText(view.archive)}`;
		}

		async function framedArchive(): Promise<[CompactionResult, Archive]> {
			const fileOps = createFileOps();
			fileOps.read.add("src/read-only.ts");
			fileOps.read.add("src/both.ts");
			fileOps.edited.add("src/both.ts");
			fileOps.edited.add("src/edited.ts");
			const messages = [
				user(`HEAD sentinel. ${"Important fact number one. ".repeat(60)}`),
				assistant([think("PRIVATE plan."), say(`MIDDLE sentinel. ${"Important fact number two. ".repeat(60)}`)]),
				user(`${"Important fact number three. ".repeat(60)}TAIL sentinel.`),
			];
			const result = await compactWith(
				messages,
				{ model: { api: "anthropic-messages" }, maxFrames: 5 },
				{ fileOps },
			);
			const archive = archiveOf(result)!;
			expect(archive.frames.length).toBeGreaterThan(0);
			expect(archive.textHead).not.toContain("MIDDLE sentinel");
			expect(archive.textTail).not.toContain("MIDDLE sentinel");
			return [result, archive];
		}

		it("reads the archive's whole kept source as text in place of its frames, with its file list", async () => {
			const [result, archive] = await framedArchive();
			const view = viewWithoutFrames(result.summary, archive);
			expect(view.archive.frames).toEqual([]);
			expect(view.archive.text).toBe(archive.text);
			const sent = sentText(view);
			for (const sentinel of ["HEAD sentinel", "MIDDLE sentinel", "TAIL sentinel", "PRIVATE plan"]) {
				expect(sent).toContain(sentinel);
			}
			expect(result.summary).toContain("images, not text");
			expect(sent).not.toContain("images, not text");
			// This reader may read reasoning, so the legend keeps it.
			expect(sent).toContain("`¶think:`");
			for (const file of ["read-only.ts (Read)", "both.ts (RW)", "edited.ts (Write)"]) {
				expect(result.summary).toContain(file);
				expect(sent).toContain(file);
			}
		});

		it("keeps both ends of the text past maxChars and counts the cut middle as dropped", async () => {
			const [result, archive] = await framedArchive();
			const view = viewWithoutFrames(result.summary, archive, { maxChars: 400 });
			expect(view.archive.frames).toEqual([]);
			expect(view.archive.textHead).toHaveLength(200);
			expect(view.archive.textTail).toHaveLength(200);
			expect(view.archive.totalChars).toBe(400);
			expect(view.archive.truncatedChars).toBe(archive.truncatedChars + archive.text!.length - 400);
			const sent = sentText(view);
			expect(sent).toContain("HEAD sentinel");
			expect(sent).toContain("TAIL sentinel");
			expect(sent).not.toContain("MIDDLE sentinel");
			expect(sent).toContain("middle history omitted above");
			expect(sent).toContain(`About ${view.archive.truncatedChars} characters of older middle history dropped`);
		});

		it("drops reasoning for a reader without it when the summary declares no reasoning scope", async () => {
			const [, archive] = await framedArchive();
			expect(archive.text).toContain("PRIVATE plan");
			const view = viewWithoutFrames(EXTENSION, archive, { includeThinking: false });
			const sent = sentText(view);
			expect(sent).not.toContain("PRIVATE plan");
			expect(sent).not.toContain("¶think:");
			expect(sent).toContain("MIDDLE sentinel");
			expect(view.summary).toStartWith(`${EXTENSION}\n\n`);
			const frameless = { frames: [], totalChars: archive.text!.length, truncatedChars: 0, textHead: archive.text! };
			const framelessSent = sentText(viewWithoutFrames(EXTENSION, frameless, { includeThinking: false }));
			expect(framelessSent).not.toContain("PRIVATE plan");
			expect(framelessSent).toContain("TAIL sentinel");
		});

		it("skips a legacy archive's unscoped tail lines for a reader without reasoning whatever its summary declares", () => {
			const sent = sentText(viewWithoutFrames(EXTENSION, legacy, { includeThinking: false }));
			expect(sent).not.toContain("secret");
			expect(sent).toContain("answer two");
			// A reader that may read reasoning keeps the whole tail.
			expect(sentText(viewWithoutFrames(EXTENSION, legacy))).toContain("secret");
		});
	});

	it("textWithoutThinking drops reasoning sections and the reasoning scope from either legend wording", () => {
		const summary = [
			LEGEND,
			"- `¶user:`, `¶think:`, `¶ai:`, and `¶call:` open user, assistant reasoning, assistant reply, and tool-call scopes.",
			"¶user: hi\n¶think: hidden\n¶ai: shown",
		].join("\n");
		expect(textWithoutThinking(summary)).toBe(
			[
				`- ${LEGEND_NO_THINK}`,
				"- `¶user:`, `¶ai:`, and `¶call:` open user, assistant reply, and tool-call scopes.",
				"¶user: hi\n¶ai: shown",
			].join("\n"),
		);
	});

	it("re-renders an archive without the reasoning legend of a summary archived inside it", async () => {
		// A compaction summary later archived as conversation keeps its legend mid-line in the normalized source,
		// where no section boundary marks it.
		const text = `¶user: 41822 Resume prior conversation.${NEWLINE_GLYPH}${LEGEND}${NEWLINE_GLYPH}¶ai: done`;
		const rendered = await compactAfter({ preserveData: legacyTextArchive(text) }, CONTINUE, NO_THINKING);
		expect(archiveText(rendered)).not.toContain("¶think:");
		expect(archiveText(rendered)).not.toContain("assistant reasoning");
		expect(archiveText(rendered)).toContain(LEGEND_NO_THINK);
	});

	it("stripPreservedArchive drops the frame archive and collapses to undefined when empty", () => {
		const empty = { frames: [], totalChars: 0, truncatedChars: 0 };
		expect(stripPreservedArchive(undefined)).toBeUndefined();
		expect(stripPreservedArchive({ other: "keep-me" })).toEqual({ other: "keep-me" });
		expect(stripPreservedArchive({ other: "keep-me", [PRESERVE_KEY]: empty })).toEqual({ other: "keep-me" });
		// Never persist `{}`.
		expect(stripPreservedArchive({ [PRESERVE_KEY]: empty })).toBeUndefined();
	});

	it("historyBlocks orders text head, imaged middle, then text tail", () => {
		const blocks = historyBlocks({
			frames: [{ ...FRAME, data: btoa("middle") }],
			totalChars: 40,
			truncatedChars: 0,
			text: "head text middle tail text",
			textHead: "head text",
			textTail: "tail text",
		});
		expect(blocks.map(block => block.type)).toEqual(["text", "image", "text"]);
		expect(blocks[0]).toMatchObject({ text: expect.stringContaining("head text") });
		expect(blocks[1]).toMatchObject({ data: btoa("middle") });
		expect(blocks[2]).toMatchObject({ text: expect.stringContaining("tail text") });
	});
});

describe("text layout", () => {
	it("dimStopwords wraps maximal stopword runs in zero-width toggles, never changing visible glyphs", () => {
		expect(dimStopwords("the cat sat on a mat")).toBe(
			`${DIM_ON}the${DIM_OFF} cat sat ${DIM_ON}on${DIM_OFF} ${DIM_ON}a${DIM_OFF} mat`,
		);
		// Case-insensitive; punctuation bounds the run; embedded stopwords stay untouched.
		expect(dimStopwords("The end. theory")).toBe(`${DIM_ON}The${DIM_OFF} end. theory`);
		// Already-dim spans pass through, including an unterminated one (page straddle).
		expect(dimStopwords(`alpha ${DIM_ON}the tool output${DIM_OFF} and omega`)).toBe(
			`alpha ${DIM_ON}the tool output${DIM_OFF} ${DIM_ON}and${DIM_OFF} omega`,
		);
		expect(dimStopwords(`${DIM_ON}so it goes`)).toBe(`${DIM_ON}so it goes`);
	});

	it.each([
		["aa bb cc dd", 5, ["aa bb", "cc dd"]],
		["one two three", 8, ["one two", "three"]],
		["abcd", 4, ["abcd"]],
		["", 10, []],
		// Only words wider than the line hard-split; the current line flushes first.
		["abcdefghij", 4, ["abcd", "efgh", "ij"]],
		["xx abcdefghij yy", 4, ["xx", "abcd", "efgh", "ij", "yy"]],
	])("wrap(%j, %d) greedily packs words", (text, width, expected) => {
		expect(wrap(text, width)).toEqual(expected);
	});

	it("lays out doc shapes in two columns with a 3-cell gutter, counting pages of wrapped lines", async () => {
		const docShape = resolveShape(undefined, "doc-8on16-bw");
		// 1568px: 196 grid cells → (196-3)/2 = 96 per column; 1568/16 = 98 rows.
		expect(geometry(docShape)).toEqual({ cols: 96, rows: 98, capacity: 2 * 96 * 98 });
		// 160px: 8-char columns x 10 rows → 20 lines per page; "ab ab ab" fills a line.
		expect(geometry(docShape, 160)).toEqual({ cols: 8, rows: 10, capacity: 160 });
		const words = (n: number) => Array(n).fill("ab").join(" ");
		expect(await frames(words(60), { shape: docShape, frameSize: 160 })).toBe(1);
		expect(await frames(words(61), { shape: docShape, frameSize: 160 })).toBe(2);
		expect(await frames("", { shape: docShape, frameSize: 160 })).toBe(0);
	});
});

describe("data URL elision", () => {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><desc>${"A".repeat(6000)}</desc></svg>`;
	const b64 = Buffer.from(svg, "utf8").toString("base64");
	const dataUrl = `data:image/svg+xml;base64,${b64}`;
	const omitted = (mime: string, chars: number) => `[data URL omitted: ${mime}, ${chars} base64 chars]`;
	const placeholder = omitted("image/svg+xml", b64.length);
	const textArchive = (textHead: string, extra: Partial<Archive> = {}): Archive => ({
		frames: [],
		totalChars: textHead.length,
		truncatedChars: 0,
		textHead,
		...extra,
	});
	const poisonedBlocksText = (textHead: string) =>
		blocksText(textArchive(textHead, { truncatedChars: 5, textTail: "tail" }));
	const gif = "R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
	// No base64 run long enough to read as an image payload may survive.
	const leakedPayload = /;base64,[A-Za-z0-9+/=]{40}/;
	const markerInPayload = /;base64,[A-Za-z0-9+/=]*\s*\[(?:…|\.{3})\d+ch elided/;
	const recognizableDataUrl = /data:[A-Za-z][\w.+-]*\/[\w.+-]+(?:;[\w!#$%&'*+.^|~-]+=[\w!#$%&'*+.^|~-]+)*;base64,/i;
	const archived = (archive?: Archive) =>
		`${archive?.text ?? ""}\n${archive?.textHead ?? ""}\n${archive?.textTail ?? ""}`;

	it.each([
		["Markdown image", `Reader output:\n\n![inline SVG](${dataUrl})\ntrailing text`, [placeholder, "trailing text"]],
		["bare data URL", `see ${dataUrl} end`, [placeholder]],
		["1x1 GIF", `const BLANK = "data:image/gif;base64,${gif}";`, [omitted("image/gif", gif.length)]],
		[
			"charset",
			`see data:image/svg+xml;charset=utf-8;base64,${b64} end`,
			[omitted("image/svg+xml;charset=utf-8", b64.length)],
		],
		["uppercase", `see DATA:IMAGE/PNG;BASE64,${b64} end`, [omitted("IMAGE/PNG", b64.length)]],
	])("replaces %s in archived tool results with a placeholder", (_, text, expected) => {
		const out = serializeConversation([toolResult(text)]);
		for (const part of expected) expect(out).toContain(part);
		expect(out).not.toMatch(leakedPayload);
		expect(out).not.toMatch(recognizableDataUrl);
	});

	it("leaves prose mentions like data:image/png;base64,abc alone", () => {
		const prose = "e.g. 'data:image/png;base64,abc' is the expected shape";
		const out = serializeConversation([toolResult(prose)]);
		expect(out).toContain(prose);
		expect(out).not.toContain("data URL omitted");
	});

	it("prevents character-cap head/tail cuts from leaving a recognizable data URL in archived tool results", () => {
		// Sweep the atom across the 1,200-char head and 800-char tail boundaries: 0 start, 600 inside head,
		// 1150/1199 straddle the head cut, 4000 discarded middle, 6500 straddle tail, 7400 tail.
		for (const pad of [0, 600, 1150, 1199, 4000, 6500, 7400]) {
			const text = `${"p".repeat(pad)} ![img](${dataUrl}) ${"s".repeat(7600 - pad)}`;
			const out = normalize(serializeConversation([toolResult(text)]));
			expect(out).not.toMatch(leakedPayload);
			expect(out).not.toMatch(markerInPayload);
		}
	});

	it("prevents archived tool-call arguments from reaching providers as sliced undecodable data URLs", () => {
		const out = serializeConversation([
			assistant([call("c1", "write", { path: "a.html", content: `<img src="${dataUrl}">` })]),
		]);
		expect(out).not.toMatch(leakedPayload);
		expect(out).toContain("data URL omitted: image/svg+xml");
	});

	it("prevents user-message data URLs from surviving as sliced undecodable image refs in the compacted archive", async () => {
		const text = `${"context ".repeat(400)}![img](${dataUrl})${" more".repeat(400)}`;
		const all = archived(archiveOf(await compactWith([user(text)], { maxFrames: 3 })));
		expect(all).not.toMatch(leakedPayload);
		expect(all).not.toMatch(markerInPayload);
	});

	it("prevents re-compaction of a pre-guard archive from replaying undecodable data-URL fragments", async () => {
		const textHead =
			`earlier work ![a](${dataUrl}) then ` +
			`data:image/png;base64,${"QUFB".repeat(50)} [...900ch elided...] ${"QUFB".repeat(10)} and ` +
			`data:image/webp;base64, [...123ch elided...] QUFB plus a bare cut data:image/jpeg;base64,`;
		const preserveData = { snapcompact: textArchive(textHead, { textTail: "recent tail" }) };
		const result = await compactAfter({ preserveData }, [user("Next turn after legacy archive.")], { maxFrames: 3 });
		const all = archived(archiveOf(result));
		expect(all).not.toMatch(/data:[A-Za-z][\w.+-]*\/[\w.+-]+;base64,/);
		expect(all).not.toMatch(markerInPayload);
		expect(all).toContain("data URL omitted: image/svg+xml");
		expect(all).toContain("data URL omitted: image/webp");
	});

	it.each([
		// Empty payload after `;base64,` (regex `*` zero-width match).
		["history ![x](data:image/svg+xml;base64,", "image/svg+xml"],
		// One char: strict archive path below the source floor.
		["history ![x](data:image/svg+xml;base64,Q", "image/svg+xml"],
		// 39 chars: just below the 40-char floor.
		[`history ![x](data:image/svg+xml;base64,${"QUFB".repeat(9)}QUL`, "image/svg+xml"],
		// Parameterized archive fragment (RFC 2397).
		["data:image/svg+xml;charset=utf-8;base64,Q", "image/svg+xml;charset=utf-8"],
	])("prevents historyBlocks from replaying the poisoned archive prefix %j", (textHead, mime) => {
		const text = poisonedBlocksText(textHead);
		expect(text).not.toMatch(recognizableDataUrl);
		expect(text).toContain(`data URL omitted: ${mime}`);
	});

	it("prevents a pre-guard elision marker after `;base64,` from replaying through historyBlocks or migration text", () => {
		// The pre-guard slice landed right on `;base64,`.
		const text = poisonedBlocksText("data:image/webp;base64, [...900ch elided...] QUFB rest");
		expect(text).not.toMatch(recognizableDataUrl);
		expect(text).toContain("data URL omitted: image/webp");
		expect(text).toContain(" rest");
		expect(text).not.toContain(";base64,");
		expect(text).not.toContain("ch elided");
		const migrated = archiveSourceText(textArchive("data:image/png;base64,QUFB [...900ch elided...] QUFB"));
		expect(migrated).toContain(omitted("image/png", 908));
		expect(migrated).not.toMatch(recognizableDataUrl);
	});

	it("prevents unmatched Markdown brackets from stalling tool-result compaction", () => {
		// Unmatched `[` plus `;base64,` used to stall the data-URL matcher before the 2,000-character cap applied.
		const out = serializeConversation([toolResult(`${"[".repeat(80_000)};base64,`)]);
		const marker = "[…78008ch elided…]";
		expect(out).toContain(`${DIM_ON}${"[".repeat(1200)} ${marker} ${"[".repeat(792)};base64,${DIM_OFF}`);
	}, 2_000);
});

describe("archiveFormatStalenessNote", () => {
	const archive: Archive = { frames: [], totalChars: 0, truncatedChars: 0 };

	it("returns no note for archives without a version stamp", () => {
		expect(archiveFormatStalenessNote(archive)).toBeUndefined();
		expect(archiveFormatStalenessNote(undefined)).toBeUndefined();
	});

	it("returns no note when the writing version matches the runtime", () => {
		expect(archiveFormatStalenessNote({ ...archive, runtimeVersion: VERSION })).toBeUndefined();
	});

	it("names both versions for a foreign version stamp", () => {
		const note = archiveFormatStalenessNote({ ...archive, runtimeVersion: "0.0.0-ancient" });
		expect(note).toContain("0.0.0-ancient");
		expect(note).toContain(VERSION);
		expect(note).toContain("re-issue it in the current format");
	});
});

it("keeps the format note when a text reader replaces the archive blocks", () => {
	const original = {
		frames: [FRAME],
		text: "prior call",
		totalChars: 10,
		truncatedChars: 0,
		runtimeVersion: "999.0.0",
	};
	const view = viewWithoutFrames("summary", original);
	const blocks = historyBlocks(view.archive);
	expect(blocks).toEqual([
		{ type: "text", text: archiveFormatStalenessNote(original) },
		{ type: "text", text: "prior call" },
	]);
	expect(archiveFormatStalenessNote(original)).not.toContain("that older version");
});
