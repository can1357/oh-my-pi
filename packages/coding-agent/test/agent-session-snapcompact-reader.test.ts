// A snapcompact archive rendered under GPT keeps its `¶think:` reasoning, which Claude refuses to replay
// (`reasoning_extraction`): a switch, resume, or side request bringing Claude to it must send its no-reasoning view.
// A model without image input must get the archive's kept text in place of frames, as must one whose catalog rule says
// it reads that text better (DeepSeek V4.1 Flash), and a model that reads another frame shape best the archive
// re-rendered in its own. The original stays intact.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type AssistantMessage, createAssistantMessageEventStream, type Message, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isColdStowed, readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { seededRandom } from "@oh-my-pi/pi-utils/seeded-random";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { rejectionOf } from "./helpers/rejection";
import * as harness from "./helpers/t-agent-session-7";
import { toolSession } from "./helpers/ucodingagen7";

const REASONING = "PRIVATE-REASONING";
const NO_REASONING = ["¶think:", REASONING];
const PLAIN_LEGEND = "`¶user:`, `¶ai:`, `¶call:`: user, assistant reply, tool call.";
const FRAME_LEGEND = "Some middle sections: images, not text.";
const OMITTED = "middle history omitted above";
// An extension may write its own summary over an archive, without the `¶think:` legend, while the archive's kept
// source still carries GPT's reasoning. The fact only that summary holds must survive the swap.
const EXTENSION_FACT = "deployment is paused";
const EXTENSION_SUMMARY = `Earlier work, summarized by an extension: ${EXTENSION_FACT}.`;
const gpt = getBundledModel("openai", "gpt-5.4")!;
const claude = getBundledModel("anthropic", "claude-opus-5-5")!;
const deepseek = getBundledModel("fireworks", "deepseek-v4-flash")!; // No image input.
// Takes image input, but reads an archive's text better than its frames (catalog `snapcompact-text-archive`).
const deepseekFlash = getBundledModel("opencode-go", "deepseek-v4.1-flash")!;
const gemini = getBundledModel("google", "gemini-3.5-flash")!;
const textOnlyClaude: Model = { ...claude, input: ["text"] };
const textOnlyFlash: Model = { ...deepseekFlash, input: ["text"] };
const IMAGE = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
} as const;

interface Reader extends Pick<harness.TestSession, "session" | "mock" | "sessionManager"> {
	original: snapcompact.CompactionResult;
	archive: snapcompact.Archive;
}

/** `frames`: `variant` = every frame of the stored no-reasoning variant (or these payloads); `original` = the newest. */
interface Expected {
	contains?: string[];
	absent?: string[];
	frames: "variant" | "original" | "none" | string[];
}

const VARIANT: Expected = { contains: ["HISTORY", PLAIN_LEGEND], absent: NO_REASONING, frames: "variant" };
const EXTENSION_VARIANT: Expected = { contains: [EXTENSION_FACT], absent: NO_REASONING, frames: "variant" };
const TEXT_ONLY_EXTENSION: Expected = { ...EXTENSION_VARIANT, frames: "none" };
// DeepSeek may read reasoning: the archive keeps it.
const TEXT_WITH_REASONING: Expected = { contains: ["HISTORY", REASONING], absent: [FRAME_LEGEND], frames: "none" };

function gptReply(content: AssistantMessage["content"]): AssistantMessage {
	return { ...createAssistantMessage(""), api: gpt.api, provider: gpt.provider, model: gpt.id, content };
}

/** Every text block and image payload the request's user turns carry. */
function requestContent(messages: readonly Message[] = []): { text: string; images: string[] } {
	const blocks = messages.flatMap(message =>
		message.role === "user" && typeof message.content !== "string" ? message.content : [],
	);
	return {
		text: blocks.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n"),
		images: blocks.flatMap(block => (block.type === "image" ? [block.data] : [])),
	};
}

function expectText(text: string, contains: string[], absent: string[] = []): void {
	for (const part of contains) expect(text).toContain(part);
	for (const part of absent) expect(text).not.toContain(part);
}

async function sideRequestText(session: AgentSession, model?: Model): Promise<string> {
	return requestContent(await session.convertMessagesToLlm(session.messages, undefined, model)).text;
}

function storedArchive(sessionManager: SessionManager) {
	const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
	if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
	return { summary: entry.summary, archive: snapcompact.getPreservedArchive(entry.preserveData)! };
}

/** A reply marker the archive keeps only on its frames, not in its plain text edges. */
function imagedReply({ text, textHead, textTail }: snapcompact.Archive): string {
	const marker = Array.from({ length: 40 }, (_, i) => `reply ${i}:`).find(
		marker => !textHead?.includes(marker) && !textTail?.includes(marker) && text?.includes(marker),
	);
	if (!marker) throw new Error("Expected a reply kept only on frames");
	return marker;
}

function expectOriginalIntact({ sessionManager, original }: Reader): void {
	const { summary, archive } = storedArchive(sessionManager);
	const expected = snapcompact.getPreservedArchive(original.preserveData)!;
	expect(summary).toBe(original.summary);
	const shape = ({ frames, ...rest }: snapcompact.Archive) => ({ ...rest, frames: frames.length, withoutThinking: 0 });
	expect(shape(archive)).toEqual(shape(expected));
	archive.frames.forEach((frame, index) => {
		if (!frame.data.startsWith("blob:sha256:")) expect(frame.data).toBe(expected.frames[index]!.data);
	});
}

/** Prompts `reader` (after switching to `model`), checks the request and that the stored original is untouched. */
async function turn(reader: Reader, model: Model | undefined, expected: Expected) {
	if (model) await reader.session.setModel(model);
	await reader.session.prompt("Continue.");
	const { text, images } = requestContent(reader.mock.calls.at(-1)?.context.messages);
	expectText(text, expected.contains ?? [], expected.absent);
	expectOriginalIntact(reader);
	expect(images.length > 0).toBe(expected.frames !== "none");
	if (expected.frames === "original") {
		expect(images).toEqual(reader.archive.frames.slice(-images.length).map(frame => frame.data));
	} else if (expected.frames !== "none") {
		const variant = storedArchive(reader.sessionManager).archive.withoutThinking!;
		expect(variant.summary).not.toContain("¶think:");
		expect(snapcompact.archiveSourceText(variant.archive)).not.toContain(REASONING);
		const variantFrames = variant.archive.frames.map(frame => frame.data);
		expect(images).toEqual(expected.frames === "variant" ? variantFrames : expected.frames);
	}
	return { text, images };
}

function startSession(
	sessionManager: SessionManager,
	model: Model,
	settings?: Record<string, unknown>,
): harness.TestSession {
	const registry = harness.createTestRegistry();
	for (const provider of ["openai", "fireworks", "opencode-go", "google", "google-custom"])
		registry.authStorage.keys.setRuntime(provider, "test-key");
	const mock = { handler: { content: ["ok"] } };
	return harness.createTestSession({ model, sessionManager, registry, mock, settings, agent: { convertToLlm } });
}

/** Seeds an archive rendered under `archiveModel` into `sessionManager` (`summary` replaces its summary, as an
 *  extension may); `filler` pads every turn. */
async function seedArchive(
	sessionManager: SessionManager,
	summary?: string,
	archiveModel: Model = gpt,
	filler = "the quick brown fox jumps over the lazy dog. ".repeat(20),
) {
	const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const messagesToSummarize = Array.from({ length: 40 }, (_, i): Message[] => [
		{ role: "user", content: `turn ${i}: ${filler}`, timestamp: Date.now() },
		gptReply([
			{ type: "thinking", thinking: `${REASONING} ${i}: ${filler}\n\n${REASONING} ${i} continued: ${filler}` },
			{ type: "text", text: `reply ${i}: ${filler}` },
		]),
	]).flat();
	const fileOps = snapcompact.createFileOps();
	const rendered = await snapcompact.compact(
		{ firstKeptEntryId: keptId, messagesToSummarize, turnPrefixMessages: [], tokensBefore: 100_000, fileOps },
		{ model: archiveModel },
	);
	const archive = snapcompact.getPreservedArchive(rendered.preserveData)!;
	expect(archive.frames.length).toBeGreaterThan(0);
	expect(rendered.summary).toContain("¶think:");
	const original = { ...rendered, summary: summary ?? rendered.summary };
	sessionManager.appendCompaction(original.summary, original.shortSummary, keptId, original.tokensBefore, {
		details: original.details,
		preserveData: original.preserveData,
		method: "snapcompact",
	});
	sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
	return { original, archive };
}

/** Seeds an archive rendered under `archiveModel` and starts `model` on it. */
async function setup(
	model: Model,
	summary?: string,
	sessionManager = SessionManager.inMemory(),
	archiveModel: Model = gpt,
): Promise<Reader> {
	const seeded = await seedArchive(sessionManager, summary, archiveModel);
	return { ...startSession(sessionManager, model), ...seeded };
}

describe("snapcompact archive read by another model", () => {
	const originalAgentDir = getAgentDir();
	beforeEach(() => setAgentDir(harness.harnessDir().join("agent")));
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.disposeTestSessions();
		setAgentDir(originalAgentDir);
	});

	/** An archive covering a `read` and a `grep` call, and the tools of the session that owns it. */
	async function archivedCalls(settings?: Record<string, unknown>) {
		const manager = SessionManager.inMemory();
		manager.appendMessage(
			gptReply([
				{ type: "toolCall", name: "read", id: "old", arguments: { path: "./lost.txt:40-80" } },
				{ type: "toolCall", name: "grep", id: "list", arguments: { path: "one.txt;two.txt", pattern: "run" } },
			]),
		);
		await seedArchive(manager);
		const active = new Set(["grep", "read"]);
		const tools = toolSession(harness.harnessDir().path(), {
			sessionManager: manager,
			getSessionId: () => manager.getSessionId(),
			isToolActive: name => active.has(name),
		});
		const { session, mock } = harness.createTestSession({
			model: gpt,
			sessionManager: manager,
			config: { evalToolSession: tools },
			mock: { handler: { content: ["ok"] } },
			settings,
			agent: { convertToLlm },
		});
		return { manager, active, tools, session, mock };
	}
	const url = "history://current/archive";

	it("sends only the rebuilt context and the prompt after SnapCompact by default", async () => {
		const { manager, session, mock } = await archivedCalls();
		const rebuilt = convertToLlm(manager.buildSessionContext().messages);
		await session.prompt("Recover the command.");
		const sent = mock.calls.at(-1)!.context.messages;
		expect(JSON.stringify(sent.slice(0, -1))).toBe(JSON.stringify(rebuilt));
		expect(sent.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "Recover the command." }] });
	});

	it("reminds the model of the archive once with compaction.snapcompactReminder on, while both tools are active", async () => {
		const { manager, active, session, mock } = await archivedCalls({ "compaction.snapcompactReminder": true });
		active.delete("grep");
		await session.prompt("What ran?");
		expect(JSON.stringify(mock.calls.at(-1)!.context.messages)).not.toContain(url);
		active.add("grep");
		await session.prompt("Recover the command.");
		expect(JSON.stringify(mock.calls.at(-1)!.context.messages.at(-2))).toContain(url);
		await session.prompt("Continue.");
		expect(mock.calls.at(-1)!.context.messages.filter(m => JSON.stringify(m).includes(url))).toHaveLength(1);
		expect(JSON.stringify(manager.getBranch())).not.toContain(url);
	});

	it("points a missing path at the archive when an archived call used it, while both tools are active", async () => {
		const { active, tools } = await archivedCalls();
		const read = new ReadTool(tools);
		const grep = new GrepTool(tools);
		active.delete("grep");
		expect(String(await rejectionOf(read.execute("missing", { path: "lost.txt" })))).not.toContain(url);
		active.add("grep");
		expect(String(await rejectionOf(read.execute("again", { path: "lost.txt" })))).toContain(url);
		const miss = grep.execute("missing", { path: "two.txt", pattern: "run" });
		expect(String(await rejectionOf(miss))).toContain(url);
		expect(String(await rejectionOf(read.execute("typo", { path: "lost.tx" })))).not.toContain(url);
		const unrelated = grep.execute("unrelated", { path: "lost.tx;other.txt", pattern: "run" });
		expect(String(await rejectionOf(unrelated))).not.toContain(url);
	});

	it.each([
		["Claude the no-reasoning variant", undefined, claude, VARIANT],
		["a model without image input the archive's text", undefined, deepseek, TEXT_WITH_REASONING],
		["Claude no reasoning under an extension's summary", EXTENSION_SUMMARY, claude, EXTENSION_VARIANT],
		["a text-only Claude the same, as text", EXTENSION_SUMMARY, textOnlyClaude, TEXT_ONLY_EXTENSION],
	] as const)("sends %s after a switch, then GPT the original", async (_, summary, model, expected) => {
		const reader = await setup(gpt, summary);
		const marker = imagedReply(reader.archive);
		// A text-only reader gets the frames' text in their place.
		const contains = [...(expected.contains ?? []), ...(expected.frames === "none" ? [marker] : [])];
		await turn(reader, model, { ...expected, contains });
		// An extension's summary carries neither the `¶think:` legend nor the frame legend.
		const original = summary ? [REASONING] : [...NO_REASONING, FRAME_LEGEND];
		await turn(reader, gpt, { contains: original, absent: [marker], frames: "original" });
	});

	it("sends a no-reasoning variant within each Claude reader's own payload budget, past the default", async () => {
		const budget = snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET;
		const proxied: Model = { ...claude, baseUrl: "https://claude-proxy.example/v1" };
		expect(snapcompact.frameDataBytesBudget(claude)).toBeGreaterThan(budget);
		expect(snapcompact.frameDataBytesBudget(proxied)).toBe(budget);
		// Incompressible filler: each frame's PNG approaches its raw size, so the variant outgrows 3 MB of base64.
		const random = seededRandom(1);
		const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789     ";
		const filler = Array.from({ length: 5_000 }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
		const sessionManager = SessionManager.inMemory();
		const seeded = await seedArchive(sessionManager, undefined, gpt, filler);
		const reader = { ...startSession(sessionManager, gpt), ...seeded };
		const bytes = (images: string[]) => images.reduce((sum, data) => sum + data.length, 0);

		// A proxy keeps the default budget: its copy of the variant drops the oldest frames past it.
		await reader.session.setModel(proxied);
		await reader.session.prompt("Continue.");
		const viaProxy = requestContent(reader.mock.calls.at(-1)?.context.messages).images;
		const variantFrames = storedArchive(sessionManager).archive.withoutThinking!.archive.frames;
		expect(viaProxy.length).toBeGreaterThan(0);
		expect(viaProxy.length).toBeLessThan(variantFrames.length);
		expect(bytes(viaProxy)).toBeLessThanOrEqual(budget);

		// The official endpoint, reading the same stored variant next, gets every frame.
		const { images } = await turn(reader, claude, VARIANT);
		expect(bytes(images)).toBeGreaterThan(budget);
	});

	it("sends the no-reasoning variant on resume under Claude, persisted beside the original", async () => {
		const sessionDir = harness.harnessDir().join("sessions");
		const reader = await setup(claude, undefined, SessionManager.create(harness.harnessDir().path(), sessionDir));
		const { images } = await turn(reader, undefined, VARIANT);

		// Both archives' frames persist as blob references, and a resume reads the stored variant without re-rendering.
		await reader.sessionManager.flush();
		const sessionFile = reader.sessionManager.getSessionFile()!;
		const lines = (await Bun.file(sessionFile).text()).split("\n").filter(Boolean);
		const compaction = lines.find(line => line.includes('"type":"compaction"'))!;
		const slot = JSON.parse(compaction).preserveData[snapcompact.PRESERVE_KEY];
		const refs: string[] = [...slot.frames, ...slot.withoutThinking.archive.frames].map(frame => frame.data);
		expect(refs.length).toBeGreaterThan(slot.frames.length);
		expect(refs.every(data => data.startsWith("blob:sha256:"))).toBe(true);

		const resumed = await SessionManager.open(sessionFile, sessionDir, undefined, { suppressBreadcrumb: true });
		const render = vi.spyOn(snapcompact, "compact");
		await turn({ ...reader, ...startSession(resumed, claude) }, undefined, { ...VARIANT, frames: images });
		expect(render).not.toHaveBeenCalled();
	});

	it.each([
		["an archive", undefined, PLAIN_LEGEND],
		["an archive whose summary declares none", EXTENSION_SUMMARY, EXTENSION_FACT],
	])("gives Claude side requests the no-reasoning view of %s, deciding it once", async (_, summary, kept) => {
		const reader = await setup(gpt, summary);
		const { session } = reader;
		const messages = session.messages;
		const archiveScans = vi.spyOn(snapcompact, "archiveIncludesThinking");

		expectText(await sideRequestText(session, claude), [kept], NO_REASONING);

		// A copy: the caller's array and the live context keep the original.
		expect(session.messages).toBe(messages);
		expect(await sideRequestText(session)).toContain(REASONING);
		expectOriginalIntact(reader);
		// Later side requests read the same view without scanning the archive's text again.
		const firstScans = archiveScans.mock.calls.length;
		for (let call = 0; call < 3; call++) expect(await sideRequestText(session, claude)).not.toContain(REASONING);
		expect(archiveScans).toHaveBeenCalledTimes(firstScans);
	});

	it("looks up a summary no archive backs once per branch, not once per side request", async () => {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
		sessionManager.appendCompaction(EXTENSION_SUMMARY, "Earlier work.", keptId, 100);
		const { session } = startSession(sessionManager, gpt);
		const branchLookups = vi.spyOn(sessionManager.getBranchView(), "findLast");
		for (let call = 0; call < 3; call++) expect(await sideRequestText(session, claude)).toContain(EXTENSION_FACT);
		expect(branchLookups).toHaveBeenCalledTimes(1);
	});

	it("sends text without reasoning and no frames when the variant cannot be rendered", async () => {
		const reader = await setup(gpt);
		vi.spyOn(snapcompact, "compact").mockRejectedValue(new Error("renderer unavailable"));

		const { text } = await turn(reader, claude, { ...VARIANT, frames: "none" });
		expect(text).toContain("reply 39");
		expect(storedArchive(reader.sessionManager).archive.withoutThinking).toBeUndefined();
	});

	it("checks only messages appended since the previous model call of a tool loop", async () => {
		const reader = await setup(claude);
		const summaryChecks = vi.spyOn(snapcompact, "summaryIncludesThinking");
		const checksAtCall: number[] = [];
		for (let call = 0; call < 4; call++) {
			reader.mock.push(() => {
				checksAtCall.push(summaryChecks.mock.calls.length);
				const toolCall = { type: "toolCall" as const, name: "missing_tool", arguments: {} };
				return { content: call < 3 ? [toolCall] : ["done"] };
			});
		}

		await turn(reader, undefined, VARIANT);

		expect(checksAtCall).toHaveLength(4);
		// The swap replaces the message list once, which the next call checks in full; then only appended turns are.
		expect(checksAtCall[3]).toBe(checksAtCall[2]);
	});

	it.each([
		["a model that reads another frame shape best", gpt, gemini],
		// Equal 192x192 grids at another edge, read after a cached scan by the same model id configured differently.
		[
			"the same model configured to read another frame shape",
			{ ...gpt, snapcompactShape: { variant: "6x6u-bw", frameSize: 1152 } },
			{ ...gpt, snapcompactShape: { variant: "8x8u-bw", frameSize: 1536 } },
		],
	] as const)(
		"re-renders the archive for %s, and sends the original frames after a switch back",
		async (_, archiveModel, model) => {
			const reader = await setup(archiveModel, undefined, undefined, archiveModel);
			const edge = snapcompact.resolveShape(model).frameSize;
			expect(edge).not.toBe(snapcompact.resolveShape(archiveModel).frameSize);
			// PNG IHDR width: the frame edge (a frame's height stops at its last grid row).
			const expectEdge = (images: string[]) => {
				expect(images.length).toBeGreaterThan(0);
				expect(images.map(data => Buffer.from(data, "base64").readUInt32BE(16))).toEqual(images.map(() => edge));
			};
			// The compacting model's own scan of the live context is cached first.
			await turn(reader, undefined, { contains: [REASONING], frames: "original" });

			// The switch itself swaps the re-rendered frames into the live context, before any call.
			await reader.session.setModel(model);
			expectEdge(requestContent(convertToLlm(reader.session.agent.state.messages)).images);
			await reader.session.prompt("Continue.");
			const { text, images } = requestContent(reader.mock.calls.at(-1)?.context.messages);
			expectText(text, ["¶think:", REASONING]);
			expectEdge(images);
			expectOriginalIntact(reader);

			await turn(reader, archiveModel, { contains: [REASONING], frames: "original" });
		},
	);

	/** A session on a 2048px `8on22-bw` reader with no dense cutoff, its overflowing archive read once (128-row middle). */
	async function warmDenseMiddle() {
		const sessionManager = SessionManager.inMemory();
		const keptId = sessionManager.appendMessage({ role: "user", content: "Kept.", timestamp: Date.now() });
		const text = Array.from({ length: 8_000 }, (_, i) => `line ${i} ${"x".repeat(i % 40)} id ${i * 7}`).join("\n");
		const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
		const archive = { frames: [frame], text, textHead: "", textTail: "", totalChars: text.length, truncatedChars: 0 };
		sessionManager.appendCompaction("Archived.", undefined, keptId, 40_000, {
			method: "snapcompact",
			preserveData: { snapcompact: archive },
		});
		sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept." }]));
		const { identity: _id, ...base } = getBundledModel("google", "gemini-3.5-flash")!;
		const gemma = buildModel({
			...base,
			provider: "google-custom",
			id: "gemma-3-27b-it",
			snapcompactShape: { variant: "8on22-bw", frameSize: 2048 },
		});
		const { session, mock } = startSession(sessionManager, gemma, {
			"compaction.enabled": false,
			"contextPromotion.enabled": false,
		});
		const statedRows = async (prompt: string) => {
			await session.prompt(prompt);
			return requestContent(mock.calls.at(-1)?.context.messages).text.match(/up to \d+ rows tall/g);
		};
		// The unbudgeted host's 5-image budget leaves the archive 2 frames: the dense middle carries the overflow.
		expect(await statedRows("Warm.")).toContain("up to 128 rows tall");
		return { session, statedRows, base };
	}

	it("does not serve a cached dense-middle render to a reader whose dense shape forbids it", async () => {
		const { session, statedRows, base } = await warmDenseMiddle();
		await session.setModel(buildModel({ ...base, provider: "google-custom", id: "gemini-4-neon" }));
		expect(await statedRows("Read.")).toEqual(["up to 93 rows tall"]);
	});

	it("re-renders for a dense cutoff its provider registers later, even when the rule changes mid-render", async () => {
		const { statedRows } = await warmDenseMiddle();
		const cutoff = { "snapcompact-dense-max-frame-size": 1568 };
		setRuntimeProviderRule("google-custom", cutoff);
		try {
			const render = snapcompact.compact;
			vi.spyOn(snapcompact, "compact").mockImplementationOnce((...args) => {
				setRuntimeProviderRule("google-custom", undefined);
				return render(...args);
			});
			await statedRows("Rule dropped mid-render.");
			setRuntimeProviderRule("google-custom", cutoff);
			expect(await statedRows("After cutoff.")).toEqual(["up to 93 rows tall"]);
		} finally {
			setRuntimeProviderRule("google-custom", undefined);
		}
	});

	it("keeps reasoning from an alias that newly points at Claude after a side request warmed it under GPT", async () => {
		const reader = await setup(gpt);
		const alias: Model = {
			...getBundledModel("openrouter", "anthropic/claude-opus-4.6")!,
			id: "alias",
			snapcompactShape: { variant: "8on22-bw", frameSize: 1024 },
		};

		expect(await sideRequestText(reader.session, { ...alias, requestModelId: "openai/gpt-5.4" })).toContain(
			REASONING,
		);
		const forClaude = await sideRequestText(reader.session, {
			...alias,
			requestModelId: "anthropic/claude-opus-4.6",
		});
		expectText(forClaude, [], NO_REASONING);
	});

	it.each([
		["no installed font covers it", (capacity: number) => "abcd0123\u0378".repeat(4 * capacity)],
		[
			"its frames would hold the glyphs no font covers",
			(capacity: number) =>
				`${"abcd0123".repeat((35 * capacity) / 8)}${"\u0378".repeat(capacity / 2)}${"abcd0123".repeat(capacity / 8)}`,
		],
	])(
		"sends a model that reads another frame shape the archive as text within its window share when %s",
		async (_, source) => {
			const reader = await setup(gpt);
			// Two frames of this shape fit the archive share (0.6 of the compaction threshold, less the text edges) of
			// either window, so both readers share one render, and the smaller reads after the larger warmed it.
			const reader43k: Model = {
				...gemini,
				snapcompactShape: { variant: "8on22-bw", frameSize: 1024 },
				contextWindow: 43_000,
			};
			// The source as kept where an installed font covered it, so the frames were drawn there.
			const text = source(snapcompact.geometry(snapcompact.resolveShape(reader43k)).capacity);
			const entry = reader.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
			if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
			(entry.preserveData![snapcompact.PRESERVE_KEY] as snapcompact.Archive).text = text;
			const read = async (model: Model) =>
				requestContent(await reader.session.convertMessagesToLlm(reader.session.messages, undefined, model));

			const warmed = await read({ ...reader43k, contextWindow: 50_000 });
			const { text: sent, images } = await read(reader43k);
			expect([...warmed.images, ...images]).toEqual([]);
			expect(sent).toContain(OMITTED);
			expect(sent.length).toBeLessThan(warmed.text.length);
			expect(reader.session.agent.tokenizer.countTokens(sent)).toBeLessThan(43_000 * 0.6);
			expect(storedArchive(reader.sessionManager).archive.text).toBe(text);
		},
	);

	it("keeps both ends of an archive's text that would crowd a small window, and all of it in a large one", async () => {
		const reader = await setup({ ...deepseek, contextWindow: 20_000 });

		const { text } = await turn(reader, undefined, { contains: ["turn 0:", "reply 39:", OMITTED], frames: "none" });
		// The archive takes at most its share of the window (0.6 of the compaction threshold).
		expect(reader.session.agent.tokenizer.countTokens(text)).toBeLessThan(20_000 * 0.6);
		expect(text.length).toBeLessThan(reader.archive.text!.length);

		await turn(reader, deepseek, { contains: [imagedReply(reader.archive)], absent: [OMITTED], frames: "none" });
	});

	it.each([
		// Already in the shape DeepSeek would read: text still wins over keeping the frames.
		["GPT", gpt, true],
		// Drawn at Claude's 1932px, not the shape DeepSeek would read: text still wins over a re-render.
		["Claude Opus 5.5", claude, false],
	] as const)(
		"sends DeepSeek V4.1 Flash the archive's text in place of its frames after %s, and the user's image as an image",
		async (_, archiveModel, sameShape) => {
			const edge = snapcompact.resolveShape(deepseekFlash).frameSize;
			expect(snapcompact.resolveShape(archiveModel).frameSize === edge).toBe(sameShape);
			const reader = await setup(archiveModel, undefined, undefined, archiveModel);

			await reader.session.setModel(deepseekFlash);
			await reader.session.prompt("What is in this image?", { images: [IMAGE] });
			const sent = reader.mock.calls.at(-1)?.context.messages ?? [];
			const { text, images } = requestContent(sent);
			// The image the user attached, in the user's own turn; no archive frames beside it.
			expect(images).toHaveLength(1);
			expect(requestContent(sent.slice(-1)).images).toEqual(images);
			expectText(text, [...TEXT_WITH_REASONING.contains!, imagedReply(reader.archive)], TEXT_WITH_REASONING.absent);
			expectOriginalIntact(reader);
		},
	);

	// Written before `Archive.text` (or by an extension): its middle exists only as frames, or not at all.
	const framesOnly = (archive: snapcompact.Archive) => delete archive.text;
	const edgesOnly = (archive: snapcompact.Archive) => {
		delete archive.text;
		archive.frames = [];
		archive.textHead = "edge line of archived history\n".repeat(4_000);
	};
	const smallFlash: Model = { ...deepseekFlash, contextWindow: 20_000 };
	it.each([
		["its frames to the image profile, then text to the text-only one", framesOnly, [deepseekFlash, textOnlyFlash]],
		["text to the text-only profile, then its frames to the image one", framesOnly, [textOnlyFlash, deepseekFlash]],
		["text within a small window's share when it has no frames either", edgesOnly, [smallFlash]],
	] as const)("sends DeepSeek V4.1 Flash an archive with no kept source text: %s", async (_, legacy, models) => {
		const sessionManager = SessionManager.inMemory();
		const { archive } = await seedArchive(sessionManager);
		const entry = sessionManager.getBranch().findLast(entry => entry.type === "compaction");
		const stored = entry?.type === "compaction" ? entry.preserveData?.[snapcompact.PRESERVE_KEY] : undefined;
		if (!stored) throw new Error("Expected a stored snapcompact archive");
		legacy(stored as snapcompact.Archive);
		const { session, mock } = startSession(sessionManager, models[0]);

		for (const model of models) {
			await session.setModel(model);
			await session.prompt("Continue.");
			const { text, images } = requestContent(mock.calls.at(-1)?.context.messages);
			if (model.input.includes("image") && legacy === framesOnly) {
				expect(images).toEqual(archive.frames.map(frame => frame.data));
				expect(text).toContain(FRAME_LEGEND);
			} else {
				expect(images).toEqual([]);
				expect(text).not.toContain(FRAME_LEGEND);
				// The archive takes at most its share of the window (0.6 of the compaction threshold).
				expect(session.agent.tokenizer.countTokens(text)).toBeLessThan((model.contextWindow ?? 0) * 0.6);
			}
		}
	});

	it.each([
		// The second fallback is judged once the first is active, though it never replied.
		["tries text-only fallbacks that fit its text", "mostly archive frames", 70_000, ["glm-5", "glm-5.1"]],
		[
			"skips text-only fallbacks that its text does not make fit",
			"mostly other history",
			110_000,
			["glm-5.3-flash", "glm-5.3-flash"],
		],
	] as const)("%s, after a reply billed for %s", async (_, _billedFor, input, retriedOn) => {
		const glmFlash = getBundledModel("fireworks", "glm-5.3-flash");
		const sessionManager = SessionManager.inMemory();
		const filler = "the quick brown fox jumps over the lazy dog. ".repeat(50);
		const { archive } = await seedArchive(sessionManager, undefined, glmFlash, filler);
		const billed = gptReply([{ type: "text", text: "Read the frames." }]);
		sessionManager.appendMessage({
			...billed,
			provider: glmFlash.provider,
			model: glmFlash.id,
			usage: { ...billed.usage, input, totalTokens: input },
			contextSnapshot: { promptTokens: input, nonMessageTokens: 0, archiveFrames: archive.frames.length },
		});
		const { session, mock } = startSession(sessionManager, glmFlash, {
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"compaction.reserveTokens": 140_000, // Leaves ~63K of the fallbacks' 203K windows.
			"retry.fallbackChains": { "fireworks/glm-5.3-flash": ["fireworks/glm-5", "fireworks/glm-5.1"] },
		});
		const failed: (string | undefined)[] = [];
		const overloaded = () => {
			failed.push(session.model?.id);
			return { throw: "overloaded_error: provider returned error 503" };
		};
		mock.push(overloaded);
		mock.push(overloaded);

		await session.prompt("Continue.");
		await session.waitForIdle();
		expect([...failed, session.model?.id]).toEqual(["glm-5.3-flash", ...retriedOn]);
	});

	it.each([
		["tries a text-only fallback", 200_000, "glm-5"],
		["skips a text-only fallback", 280_000, "z-ai/glm-5.3-flash"],
	] as const)(
		"%s after a %i-token request that image limits left with some of the archive's frames",
		async (_, input, retriedOn) => {
			const glmFlash = getBundledModel("openrouter", "z-ai/glm-5.3-flash"); // Takes 90 images.
			await using kit = new LeanSessionKit("pi-snapcompact-sent-frames-", { keys: ["openrouter", "fireworks"] });
			const sessionManager = SessionManager.inMemory(kit.dir.path());
			await seedArchive(
				sessionManager,
				undefined,
				glmFlash,
				"the quick brown fox jumps over the lazy dog. ".repeat(300),
			);
			const requested: string[] = [];
			vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockReturnValue(model => {
				requested.push(model.id);
				const { api, provider, id } = model;
				const reply = { ...createAssistantMessage("ok"), api, provider, model: id };
				const stream = createAssistantMessageEventStream();
				if (requested.length === 1) {
					const usage = { ...reply.usage, input, totalTokens: input };
					stream.push({ type: "done", reason: "stop", message: { ...reply, usage } });
				} else {
					const error = {
						...reply,
						content: [],
						stopReason: "error" as const,
						errorMessage: "overloaded_error: 503",
					};
					stream.push({ type: "error", reason: "error", error });
				}
				return stream;
			});
			const session = await kit.start({
				sessionManager,
				model: glmFlash,
				settings: Settings.isolated({
					"compaction.enabled": false,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 1,
					"retry.fallbackChains": { "openrouter/z-ai/glm-5.3-flash": ["fireworks/glm-5"] },
				}),
			});

			// These push the oldest images, archive frames, out of the request; the session keeps them all.
			const images = Array.from({ length: 20 }, (_, seed) => ({
				...IMAGE,
				data: Buffer.from(encodeRawPng(new Uint8Array(3).fill(seed), 1, 1, 3, 0)).toString("base64"),
			}));
			await session.prompt("Compare these.", { images });
			await session.prompt("Continue.");
			await session.waitForIdle();
			expect(requested).toEqual([glmFlash.id, glmFlash.id, retriedOn]);
		},
	);

	it("judges DeepSeek V4.1 Flash's first pass after a resume against the archive text it reads", async () => {
		const sessionManager = SessionManager.inMemory();
		await seedArchive(sessionManager);
		sessionManager.appendMessage({ role: "user", content: "A newer task. ".repeat(100), timestamp: Date.now() });
		sessionManager.appendMessage(gptReply([{ type: "text", text: "New task done." }]));
		sessionManager.appendMessage({ role: "user", content: "Current turn.", timestamp: Date.now() });
		// No model call yet, so the live summary still carries GPT's frames.
		const { session } = startSession(sessionManager, deepseekFlash, {
			"compaction.keepRecentTokens": 1,
			"compaction.thresholdTokens": 60_000,
		});

		await session.compact(undefined, { mode: "snapcompact" });
		expect(sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(2);
	});

	it.each([
		// One frame in front of ~33,000 tokens of kept source: the text DeepSeek reads costs more than the frame.
		{ side: "compacts first once", frameCount: 1, lines: 6_000, atRequest: { attempts: 1, compactions: 2 } },
		// Four frames in front of ~1,100 tokens: the text costs less than the frames.
		{ side: "does not compact first until", frameCount: 4, lines: 200, atRequest: { attempts: 0, compactions: 1 } },
	])(
		"$side the archive text DeepSeek V4.1 Flash reads after a resume crosses the trigger",
		async ({ frameCount, lines, atRequest }) => {
			const sessionManager = SessionManager.inMemory();
			const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
			const text = "archived history line\n".repeat(lines);
			const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 4, rows: 2, chars: 8 };
			sessionManager.appendCompaction("Archived onto frames.", undefined, keptId, 40_000, {
				method: "snapcompact",
				preserveData: {
					snapcompact: {
						frames: Array.from({ length: frameCount }, () => frame),
						text,
						textHead: text.slice(0, 100),
						textTail: text.slice(-100),
						totalChars: 200 + 8 * frameCount,
						truncatedChars: 0,
					},
				},
			});
			sessionManager.appendMessage(gptReply([{ type: "text", text: "Kept reply." }]));
			const { session, agent, mock } = startSession(sessionManager, deepseekFlash, {
				"compaction.enabled": true,
				"compaction.thresholdTokens": 40_000,
				"compaction.methodOrder": ["snapcompact"],
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"contextPromotion.enabled": false,
			});
			// No model call yet, so the live summary still carries the frames.
			const framed = agent.tokenizer.countMessages(session.messages);
			const read = agent.tokenizer.countMessages(
				await session.convertMessagesToLlm(session.messages, undefined, deepseekFlash),
			);
			// A prompt that crosses the trigger counted one way and not the other.
			expect(Math.abs(read - framed)).toBeGreaterThan(4_000);
			expect(read > framed).toBe(atRequest.attempts === 1);
			const sentence = "the quick brown fox jumps over the lazy dog. ";
			const promptTokens = 40_000 - Math.round((framed + read) / 2);
			const prompt = sentence.repeat(Math.ceil(promptTokens / agent.tokenizer.countTokens(sentence)));
			let attempts = 0;
			session.subscribe(event => {
				if (event.type === "auto_compaction_start") attempts++;
			});
			let seen: { attempts: number; compactions: number } | undefined;
			mock.push(() => {
				seen = {
					attempts,
					compactions: sessionManager.getBranch().filter(entry => entry.type === "compaction").length,
				};
				return { content: ["ok"] };
			});

			await session.prompt(prompt);
			expect(seen).toEqual(atRequest);
		},
	);

	it("keeps a superseded fallback compaction preserveData stowed while rendering its archive for another model", async () => {
		using dir = TempDir.createSync("omp-snapcompact-cold-");
		const sessionManager = SessionManager.create(dir.path(), dir.path());
		harness.onDispose(() => sessionManager.close());
		const seeded = await seedArchive(sessionManager);
		const keptReply = sessionManager.getEntries().at(-1);
		if (!keptReply) throw new Error("expected seeded reply");
		sessionManager.appendCompaction("remote summary", undefined, keptReply.id, 200_000, {
			preserveData: {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [{ type: "compaction", encrypted_content: "enc-payload" }],
					compactionItem: { type: "compaction", encrypted_content: "enc-payload" },
				},
			},
		});
		const first = sessionManager.getEntries().find(entry => entry.type === "compaction");
		if (first?.type !== "compaction") throw new Error("expected seeded compaction");
		expect(isColdStowed(first, "preserveData")).toBe(true);
		const { session } = startSession(sessionManager, gpt);

		const deepseekContext = sessionManager.buildSessionContext({ model: deepseek });
		await session.convertMessagesToLlm(deepseekContext.messages, undefined, deepseek);
		expect(isColdStowed(first, "preserveData")).toBe(true);

		const claudeContext = sessionManager.buildSessionContext({ model: claude });
		await session.convertMessagesToLlm(claudeContext.messages, undefined, claude);
		expect(isColdStowed(first, "preserveData")).toBe(true);
		const preserved = readColdTransiently(() => snapcompact.getPreservedArchive(first.preserveData));
		expect(preserved?.frames).toHaveLength(seeded.archive.frames.length);
		expect(preserved?.text).toBe(seeded.archive.text);
		expect(isColdStowed(first, "preserveData")).toBe(true);
	});
});
