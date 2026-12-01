// A snapcompact archive rendered under GPT keeps its `¶think:` reasoning, which Claude refuses to replay
// (`reasoning_extraction`): a switch, resume, or side request bringing Claude to it must send its no-reasoning view.
// A model without image input must get the archive's kept text in place of frames, and a model that reads another
// frame shape best the archive re-rendered in its own. The original stays intact.
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import * as harness from "./helpers/t-agent-session-7";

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
const gemini = getBundledModel("google", "gemini-3.5-flash")!;
const textOnlyClaude: Model = { ...claude, input: ["text"] };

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
		images: blocks.flatMap(block => (block.type === "text" ? [] : [block.data])),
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

function startSession(sessionManager: SessionManager, model: Model): harness.TestSession {
	const registry = harness.createTestRegistry();
	for (const provider of ["openai", "fireworks", "google"]) registry.authStorage.keys.setRuntime(provider, "test-key");
	const mock = { handler: { content: ["ok"] } };
	return harness.createTestSession({ model, sessionManager, registry, mock, agent: { convertToLlm } });
}

/** Seeds an archive rendered under `archiveModel` (`summary` replaces its summary, as an extension may) and starts
 *  `model` on it. */
async function setup(
	model: Model,
	summary?: string,
	sessionManager = SessionManager.inMemory(),
	archiveModel = gpt,
): Promise<Reader> {
	const keptId = sessionManager.appendMessage({ role: "user", content: "Kept turn.", timestamp: Date.now() });
	const filler = "the quick brown fox jumps over the lazy dog. ".repeat(20);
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
	return { ...startSession(sessionManager, model), original, archive };
}

describe("snapcompact archive read by another model", () => {
	const originalAgentDir = getAgentDir();
	beforeEach(() => setAgentDir(harness.harnessDir().join("agent")));
	afterEach(async () => {
		vi.restoreAllMocks();
		await harness.disposeTestSessions();
		setAgentDir(originalAgentDir);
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
});
