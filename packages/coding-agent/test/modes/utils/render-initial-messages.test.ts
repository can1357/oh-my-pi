/**
 * Contract: renderInitialMessages renders the collapsed live DISPLAY TRANSCRIPT
 * (`session.buildTranscriptSessionContext({ collapseCompactedHistory: true })`),
 * never the LLM context, and a cold-launch render commits with a
 * scrollback-clearing repaint (`clearTerminalHistory`).
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { legacyTextToRichText } from "@oh-my-pi/pi-coding-agent/atoms/legacy";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionActions, ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionUiController } from "@oh-my-pi/pi-coding-agent/modes/controllers/extension-ui-controller";
import {
	cfgDisplayCollapseCompacted,
	cfgDisplayCompactionHistoryLimit,
	type ToolActivityMode,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	type SessionContext,
	type StrippedToolCallsMarker,
	type TranscriptSessionContextOptions,
} from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionProviderBoundary } from "@oh-my-pi/pi-coding-agent/session/session-provider-boundary";
import {
	LIVE_DELEGATION_MESSAGE_TYPE,
	LIVE_TRANSCRIPT_ENTRY_TYPE,
	normalizeCustomMessagePayload,
} from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "../../helpers/agent-session-9";
import { contextDisplay, createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { writeJsonl } from "../../helpers/session-dirs-3";
import { useModeHarness } from "../../helpers/tcodingagen19";
import { transcriptText } from "../../helpers/transcript-text";

const restoreTheme = currentTheme();

beforeEach(async () => {
	// renderInitialMessages reads the global Settings (display.collapseCompacted).
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
	vi.restoreAllMocks();
	setCurrentTheme(restoreTheme);
});

const pngImage: ImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
/** The test terminal has no image protocol: a shown image paints its fallback label. */
const IMAGE_LABEL = "[Image: ";

function assistant(content: AssistantMessage["content"], overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet",
		usage: ZERO_USAGE,
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 1,
		...overrides,
	};
}

const toolCall = (id: string, name: string, args: Record<string, unknown>) =>
	assistant([{ type: "toolCall", id, name, arguments: args }]);

function toolResult(
	toolCallId: string,
	toolName: string,
	content: string | Array<{ type: "text"; text: string } | ImageContent>,
	extra: Record<string, unknown> = {},
): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		isError: false,
		timestamp: 2,
		...extra,
	} as AgentMessage;
}

const users = (prefix: string, length: number): Message[] =>
	Array.from({ length }, (_, index) => ({ role: "user", content: `${prefix}${index}`, timestamp: index }));

function transcriptWith(messages: AgentMessage[] = []): SessionContext {
	return { messages, thinkingLevel: "off", serviceTier: undefined, models: {}, injectedTtsrRules: [], mode: "none" };
}

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

interface RenderOptions {
	showImages?: boolean;
	toolActivity?: ToolActivityMode;
	sessionManager?: SessionManager;
}

/** A context over `transcript` whose replay methods run through one real {@link UiHelpers}. */
function makeRenderCtx(
	transcript: SessionContext | ((options?: TranscriptSessionContextOptions) => SessionContext),
	{ showImages = true, toolActivity = "detailed", sessionManager }: RenderOptions = {},
) {
	const transcriptSpy = vi.fn(typeof transcript === "function" ? transcript : () => transcript);
	const ctx = createInteractiveModeContext({
		sessionManager,
		settings: Settings.isolated({ "terminal.showImages": showImages, "composer.recallClearedDrafts": false }),
		session: {
			buildTranscriptSessionContext: transcriptSpy,
			getQueuedMessages: () => ({ steering: [], followUp: [], liveSteered: 0 }),
		},
	});
	contextDisplay(ctx).toolActivity.set(toolActivity);
	const helpers = new UiHelpers(ctx);
	Object.assign(ctx, {
		addMessageToChat: helpers.addMessageToChat.bind(helpers),
		renderSessionContext: helpers.renderSessionContext.bind(helpers),
		renderSessionContextIncrementally: helpers.renderSessionContextIncrementally.bind(helpers),
		renderInitialMessages: helpers.renderInitialMessages.bind(helpers),
		updatePendingMessagesDisplay: helpers.updatePendingMessagesDisplay.bind(helpers),
	});
	const commitSpy = spyOn(ctx.shell.transcript, "commit") as unknown as Mock<
		(options?: { preserve?: boolean; history?: boolean }) => void
	>;
	return {
		ctx,
		helpers,
		transcriptSpy,
		commitSpy,
		/** `history` flag of every transcript commit. */
		commits: () => commitSpy.mock.calls.map(([options]) => options?.history),
		showTools: () => contextDisplay(ctx).toolActivity.set("detailed"),
		text: () => renderTranscript(ctx).join("\n"),
	};
}

/** Renders `messages` through renderInitialMessages and returns the harness. */
async function rendered(messages: AgentMessage[], options?: RenderOptions) {
	const harness = makeRenderCtx(transcriptWith(messages), options);
	await harness.helpers.renderInitialMessages();
	return harness;
}

describe("UiHelpers.renderInitialMessages", () => {
	it.each(["focused", "guest"])("omits the unavailable /tree action from a %s history notice", async kind => {
		const journal = SessionManager.inMemory();
		const old = journal.appendMessage({ role: "user", content: "hidden question", timestamp: 1 });
		journal.appendCompaction("boundary", undefined, old, 500);
		journal.appendMessage({ role: "user", content: "visible question", timestamp: 2 });
		const h = makeRenderCtx(journal.buildSessionContext({ transcript: true, compactionHistoryLimit: 1 }));
		Object.defineProperty(h.ctx, kind === "focused" ? "focusedAgentId" : "collabGuest", {
			configurable: true,
			value: kind === "focused" ? "Worker" : {},
		});
		await h.helpers.renderInitialMessages();
		expect(h.text()).toContain("1 earlier message hidden");
		expect(h.text()).not.toContain("/tree");
		expect(h.text()).toContain("visible question");
	});

	it("restores the previous exchange on a rewind to a terminal compaction instead of leaving just a divider", async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.collapseCompacted": false, "display.compactionHistoryLimit": 1 },
		});
		const manager = SessionManager.inMemory();
		const first = manager.appendMessage({ role: "user", content: "First request", timestamp: 1 });
		manager.appendMessage(assistant([{ type: "text", text: "First answer" }]));
		const marker = manager.appendCompaction("summary", undefined, first, 9000);
		manager.appendMessage({ role: "user", content: "Second request", timestamp: 2 });
		manager.appendMessage(assistant([{ type: "text", text: "Second answer" }]));
		const h = makeRenderCtx(transcriptWith());
		h.transcriptSpy.mockImplementation(options => manager.buildSessionContext({ transcript: true, ...options }));
		await h.helpers.renderInitialMessages();
		expect(h.text()).toContain("Second request");
		expect(h.text()).not.toContain("First request");
		const second = h.helpers.transcriptMessages().find(m => m.role === "user");
		if (!second) throw new Error("Missing rewind target");
		manager.branch(marker);
		if (!h.helpers.truncateTranscriptFromMessage(second))
			await h.helpers.renderInitialMessages({ clearTerminalHistory: true });
		const text = h.text();
		expect(text).toContain("First request");
		expect(text).toContain("First answer");
		expect(text).not.toContain("Second request");
	});

	it("renders the collapsed live display transcript, never the LLM context, without clearing scrollback", async () => {
		const transcript = transcriptWith();
		const harness = makeRenderCtx(transcript);
		const llmContextSpy = spyOn(harness.ctx.viewSession.sessionManager as SessionManager, "buildSessionContext");
		const renderSpy = spyOn(harness.ctx, "renderSessionContextIncrementally");

		await harness.helpers.renderInitialMessages();

		expect(harness.transcriptSpy).toHaveBeenCalledWith(expect.objectContaining({ collapseCompactedHistory: true }));
		expect(llmContextSpy).not.toHaveBeenCalled();
		expect(renderSpy).toHaveBeenCalledWith(transcript, { updateFooter: true });
		expect(harness.commits()).toEqual([false]);
	});

	it("keeps a delegated request across a cut while replaying only the voice rows inside the window", async () => {
		resetSettingsForTest();
		await Settings.init({
			inMemory: true,
			overrides: { "display.collapseCompacted": false, "display.compactionHistoryLimit": 1 },
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "Previous typed prompt", timestamp: 1 });
		manager.appendMessage(assistant([{ type: "text", text: "Previous answer" }]));
		manager.appendCustomEntry(LIVE_TRANSCRIPT_ENTRY_TYPE, { role: "user", text: "Earlier speech" });
		const request = manager.appendCustomMessageEntry(LIVE_DELEGATION_MESSAGE_TYPE, "Inspect session", true);
		manager.appendMessage(
			assistant([{ type: "text", text: "Hidden work" }], {
				stopReason: "toolUse",
				usage: { ...ZERO_USAGE, input: 30, output: 2, totalTokens: 32 },
			}),
		);
		manager.appendCompaction("summary", undefined, request, 9000);
		manager.appendCustomEntry(LIVE_TRANSCRIPT_ENTRY_TYPE, { role: "user", text: "Visible speech" });
		manager.appendCustomEntry(LIVE_TRANSCRIPT_ENTRY_TYPE, { role: "assistant", text: "Spoken reply" });
		manager.appendMessage(
			assistant([{ type: "text", text: "Finished work" }], {
				usage: { ...ZERO_USAGE, input: 10, output: 3, totalTokens: 13 },
			}),
		);
		const harness = makeRenderCtx(options => manager.buildSessionContext({ transcript: true, ...options }), {
			sessionManager: manager,
		});
		await harness.helpers.renderInitialMessages();
		const rows = renderTranscript(harness.ctx);
		const markers = ["Delegated to agent · Inspect session", "Visible speech", "Spoken reply", "Finished work"];
		expect(rows.flatMap(row => markers.filter(marker => row.includes(marker)))).toEqual(markers);
		expect(harness.text()).not.toMatch(/Previous typed prompt|Earlier speech|Hidden work/);
		expect(count(harness.text(), "45 tok this turn")).toBe(1);
		expect(JSON.stringify(manager.buildSessionContext().messages)).not.toMatch(
			/Earlier speech|Visible speech|Spoken reply/,
		);
	});

	it("replays old voice turns in journal order and leaves the coding turn and context intact", async () => {
		using dir = TempDir.createSync("omp-live-replay-");
		const at = 1_767_225_600_000;
		const timestamp = new Date(at).toISOString();
		const cwd = dir.path();
		const typed = "Typed question";
		const spoken = "Spoken question";
		const request = "Check the last release";
		const working = "Checking the release";
		const voice = "I'll check *that*.";
		const answer = "The release is ready";
		function speech(id: string, parentId: string, data: unknown, time = timestamp) {
			return { type: "custom", id, parentId, timestamp: time, customType: LIVE_TRANSCRIPT_ENTRY_TYPE, data };
		}
		function message(id: string, parentId: string | null, message: AgentMessage) {
			return { type: "message", id, parentId, timestamp, message };
		}
		const file = await writeJsonl(path.join(cwd, "session.jsonl"), [
			{ type: "session", version: 3, id: "voice-replay", timestamp, cwd },
			message("typed", null, { role: "user", content: typed, timestamp: at }),
			speech("spoken", "typed", { role: "user", text: spoken }),
			{
				type: "custom_message",
				id: "delegation",
				parentId: "spoken",
				timestamp,
				customType: LIVE_DELEGATION_MESSAGE_TYPE,
				content: request,
				display: true,
				attribution: "agent",
			},
			speech("sibling", "delegation", { role: "user", text: "Off-branch speech" }),
			message(
				"work",
				"delegation",
				assistant(
					[
						{ type: "text", text: working },
						{ type: "toolCall", id: "check", name: "bash", arguments: { command: "true" } },
					],
					{ timestamp: at + 1000, usage: { ...ZERO_USAGE, input: 30, output: 2, totalTokens: 32 } },
				),
			),
			speech("malformed", "work", { role: "toolResult", text: "Malformed speech" }),
			speech("blank", "malformed", { role: "user", text: " \t" }),
			// Its time sorts before the question; its journal position is after the delegation.
			speech("reply", "blank", { role: "assistant", text: voice }, new Date(at - 1000).toISOString()),
			message("result", "reply", toolResult("check", "bash", "ok", { timestamp: at + 3000 })),
			message(
				"answer",
				"result",
				assistant([{ type: "text", text: answer }], {
					timestamp: at + 4000,
					completedAt: at + 6000,
					usage: { ...ZERO_USAGE, input: 10, output: 3, totalTokens: 13 },
				}),
			),
		]);
		const manager = await SessionManager.open(file, cwd, undefined, { suppressBreadcrumb: true });
		try {
			const harness = makeRenderCtx(options => boundary.buildTranscriptSessionContext(options), {
				sessionManager: manager,
			});
			const boundary: SessionProviderBoundary = new SessionProviderBoundary({
				agent: harness.ctx.session.agent,
				sessionManager: manager,
				settings: harness.ctx.settings,
				model: () => undefined,
				localProtocolOptions: () => ({}),
				imageDescriptions: undefined,
				transformContext: messages => messages,
				convertToLlm,
				onPayload: undefined,
				onResponse: undefined,
				onSseEvent: undefined,
				obfuscator: () => undefined,
				runToolCallIds: () => new Set(),
			});
			const roles: AgentMessage["role"][] = ["user", "custom", "assistant", "toolResult", "assistant"];
			const agentContext = boundary.buildDisplaySessionContext().messages;
			expect(agentContext.map(message => message.role)).toEqual(roles);
			expect(boundary.buildTranscriptSessionContext().messages.map(message => message.role)).toEqual(roles);
			const providerInput = JSON.stringify(await boundary.convertMessagesToLlm(agentContext, undefined));
			expect(providerInput).toContain(request);
			expect(providerInput).not.toContain(spoken);
			expect(providerInput).not.toContain(voice);

			const markers = [typed, spoken, `Delegated to agent · ${request}`, working, voice, answer];
			for (let draw = 0; draw < 2; draw++) {
				await harness.helpers.renderInitialMessages();
				const rows = renderTranscript(harness.ctx);
				expect(rows.flatMap(row => markers.filter(marker => row.includes(marker)))).toEqual(markers);
				expect(rows.join("\n")).not.toMatch(/Off-branch speech|Malformed speech/);
				expect(count(rows.join("\n"), "45 tok this turn")).toBe(1);
				expect(harness.ctx.lastAssistantUsage?.input).toBe(10);
			}

			const env = staticEnvironment(loadThemeSync("dark"));
			const painted = harness.ctx.shell.transcript
				.blocks()
				.flatMap(block => paintNode(env, block.node, 90).rows)
				.join("\n");
			const [userInk] = env.theme().style("customMessageLabel em", spoken).split(spoken);
			expect(painted).toContain(`${userInk}${spoken}`);
			expect(painted).toContain(env.theme().style("accent em", voice));

			manager.appendResetBoundary();
			await harness.helpers.renderInitialMessages();
			expect(harness.text()).not.toContain(spoken);
			expect(harness.text()).not.toContain(voice);
		} finally {
			await manager.close();
		}
	});

	it("shows only the brief intent on a settled shell card restored from raw arguments", async () => {
		const args = { command: "ls -la", i: "Listing files: Which files have changed?" };
		const text = (await rendered([toolCall("ls", "bash", args), toolResult("ls", "bash", "index.ts")])).text();
		expect(text).toContain("Listing files");
		expect(text).not.toContain("Which files have changed?");
		expect(args.i).toBe("Listing files: Which files have changed?");
	});

	it("renders Cursor exec-channel tool results inside their tool cards", async () => {
		// Synthesized toolCall blocks own their results instead of orphan `⎿` lines.
		const text = (
			await rendered([
				assistant(
					[
						{ type: "text", text: "Reading and listing:" },
						{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "src/foo.ts" } },
						{ type: "toolCall", id: "tc-bash", name: "bash", arguments: { command: "ls -1" } },
					],
					{ api: "cursor-agent", provider: "cursor", model: "cursor-composer-2.5" },
				),
				toolResult("tc-read", "read", "READ_RESULT_MARKER content of foo.ts"),
				toolResult("tc-bash", "bash", "BASH_RESULT_MARKER file1\nfile2"),
			])
		).text();
		expect(text).toContain("Reading and listing:");
		expect(text).toContain("ls -1");
		expect(text).toContain("BASH_RESULT_MARKER");
		// The read preview is gated off here; the path only shows once the result attaches.
		expect(text).toContain("Read src/foo.ts");
	});

	it("keeps the queued-message bar after a mid-turn rebuild such as rewind (#13680)", async () => {
		const harness = makeRenderCtx(transcriptWith());
		spyOn(harness.ctx.viewSession, "getQueuedMessages").mockReturnValue({
			steering: ["steer now"],
			followUp: ["queued one", "queued two"],
			liveSteered: 0,
		});
		await harness.helpers.renderInitialMessages({ clearTerminalHistory: true });

		expect(harness.ctx.hud.queue.groups()).toEqual([
			{ kind: "steering", messages: [legacyTextToRichText("steer now")] },
			{ kind: "follow-up", messages: [legacyTextToRichText("queued one"), legacyTextToRichText("queued two")] },
		]);
	});

	it("never adds past user messages to the prompt history", async () => {
		const harness = makeRenderCtx(
			transcriptWith([
				{ role: "user", content: "first user prompt", timestamp: 1 },
				assistant([{ type: "text", text: "reply" }]),
			]),
		);
		const addToHistory = spyOn(harness.ctx.composer, "addToHistory");
		await harness.helpers.renderInitialMessages();
		expect(addToHistory).not.toHaveBeenCalled();
	});

	it("decodes streamed write content from partialJson, not the provider's stale parsed arguments", async () => {
		// The provider re-parses `arguments` only every few bytes, so the parsed snapshot lags the raw buffer.
		const staleContent = "line one of the streamed write";
		const harness = await rendered([
			assistant([
				{
					type: "toolCall",
					id: "write-mid",
					name: "write",
					arguments: { path: "/tmp/mid.ts", content: staleContent },
					[kStreamingPartialJson]: `{"path":"/tmp/mid.ts","content":"${staleContent}\\nGROWN_TAIL_SENTINEL`,
				},
			]),
		]);
		expect(harness.text()).toContain("GROWN_TAIL_SENTINEL");
	});
});

describe("InteractiveMode history changes during replay", () => {
	const h = useModeHarness({
		sessionManager: dir => SessionManager.inMemory(dir),
		session: () => ({ settings: Settings.instance }),
	});

	it("commits just the new focus window when the limit changes between chunks", async () => {
		const { mode, session } = h;
		cfgDisplayCollapseCompacted.set(session.settings, false);
		await mode.init({ suppressWelcomeIntro: true });
		const journal = session.sessionManager;
		const first = journal.appendMessage({ role: "user", content: "OLD_PROMPT", timestamp: 1 });
		for (const prompt of users("OLDER_", 96)) journal.appendMessage(prompt);
		journal.appendCompaction("summary", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "LATEST_PROMPT", timestamp: 2 });
		const render = mode.renderSessionContextIncrementally.bind(mode);
		let changed = false;
		mode.renderSessionContextIncrementally = (context, options) =>
			render(context, options, () => {
				if (changed) return;
				changed = true;
				cfgDisplayCompactionHistoryLimit.set(session.settings, 1);
			});
		const committed: string[][] = [];
		await mode.renderInitialMessages({
			focus: true,
			onCommit: context => committed.push(context.messages.map(message => message.role)),
		});
		expect(committed).toEqual([["compactionSummary", "user"]]);
		const text = transcriptText(mode.shell);
		expect(text).not.toMatch(/OLD_PROMPT|OLDER_/);
		expect(count(text, "LATEST_PROMPT")).toBe(1);
		expect(text.match(/\b97\b.*\/tree/g)).toHaveLength(1);
	});

	async function startWithEarlierReply() {
		const { mode, session } = h;
		cfgDisplayCollapseCompacted.set(session.settings, false);
		cfgDisplayCompactionHistoryLimit.set(session.settings, 1);
		await mode.init({ suppressWelcomeIntro: true });
		const journal = session.sessionManager;
		const first = journal.appendMessage({ role: "user", content: "OLD_PROMPT", timestamp: 1 });
		journal.appendMessage(assistant([{ type: "text", text: "[Earlier reply](earlier.md)" }]));
		journal.appendCompaction("summary", undefined, first, 9000);
		journal.appendMessage({ role: "user", content: "Next request", timestamp: 2 });
		journal.appendMessage(assistant([{ type: "text", text: "[Latest reply](latest.md)" }]));
	}

	const visibleLinks = () =>
		h.mode.shell.transcript.blocks().flatMap(block => {
			const entry = h.mode.transcriptEntry(block);
			return entry?.kind === "assistant" ? [...entry.view.linkTargets().values()] : [];
		});

	it("resolves newly visible links when the window expands during link resolution", async () => {
		await startWithEarlierReply();
		const { mode, session } = h;
		mode.resolveAssistantMessageLinkHrefs = async hrefs => {
			cfgDisplayCompactionHistoryLimit.set(session.settings, 0);
			return new Map(hrefs.map(href => [href, `file:///test/${href}`]));
		};
		await mode.renderInitialMessages({ preserveExistingChat: true });
		expect(visibleLinks()).toEqual(["file:///test/earlier.md", "file:///test/latest.md"]);
	});

	it("leaves transient rows in place when only the inactive limit changes", async () => {
		const { mode, session } = h;
		cfgDisplayCollapseCompacted.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		await mode.renderInitialMessages();
		mode.showStatus("TRANSIENT_STATUS");
		expect(transcriptText(mode.shell)).toContain("TRANSIENT_STATUS");
		cfgDisplayCompactionHistoryLimit.set(session.settings, 3);
		await h.term.settle();
		expect(transcriptText(mode.shell)).toContain("TRANSIENT_STATUS");
	});

	it("keeps a prompt submitted while the newly expanded history resolves a link", async () => {
		await startWithEarlierReply();
		const { mode, session, term } = h;
		await mode.renderInitialMessages();
		mode.resolveAssistantMessageLinkHrefs = async () => {
			mode.startPendingSubmission({ text: "NEW_SUBMISSION" });
			return new Map([["earlier.md", "file:///test/earlier.md"]]);
		};
		cfgDisplayCompactionHistoryLimit.set(session.settings, 0);
		await term.settle();
		const text = transcriptText(mode.shell);
		expect(text).toContain("OLD_PROMPT");
		expect(visibleLinks()).toContain("file:///test/earlier.md");
		expect(count(text, "NEW_SUBMISSION")).toBe(1);
		expect(mode.cancelPendingSubmission()).toBe(true);
		expect(transcriptText(mode.shell)).not.toContain("NEW_SUBMISSION");
	});
});

describe("UiHelpers.renderInitialMessages — responsiveness", () => {
	/** Chunk boundaries an idle rebuild yields to the event loop at. */
	async function countRebuildChunks(messages: AgentMessage[]): Promise<number> {
		const transcript = transcriptWith(messages);
		let chunks = 0;
		await makeRenderCtx(transcript).helpers.renderSessionContextIncrementally(
			transcript,
			{ updateFooter: true },
			() => {
				chunks++;
			},
		);
		return chunks;
	}

	it("splits a large plain transcript, or a large parallel read-result batch, across event-loop turns", async () => {
		expect(await countRebuildChunks(users("message ", 256))).toBeGreaterThan(0);
		// Grouped `read` results replay through an early `continue` that must still yield.
		const reads = Array.from({ length: 128 }, (_, index) => `read-${index}`);
		const batch: AgentMessage[] = [
			assistant(
				reads.map(id => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `src/${id}.ts` } })),
			),
			...reads.map(id => toolResult(id, "read", `contents ${id}`)),
		];
		expect(await countRebuildChunks(batch)).toBeGreaterThan(0);
	});

	it("keeps the complete transcript visible until an incremental replacement is ready", async () => {
		const harness = makeRenderCtx(transcriptWith(users("replacement ", 256)));
		harness.helpers.addMessageToChat({ role: "user", content: "VISIBLE_OLD_TRANSCRIPT", timestamp: -1 });

		const replay = harness.helpers.renderInitialMessages({ clearTerminalHistory: true });
		expect(harness.text()).toContain("VISIBLE_OLD_TRANSCRIPT");
		expect(harness.text()).not.toContain("replacement 0");
		expect(harness.commitSpy).not.toHaveBeenCalled();

		await replay;
		expect(harness.text()).not.toContain("VISIBLE_OLD_TRANSCRIPT");
		expect(harness.text()).toContain("replacement 255");
		expect(harness.commits()).toEqual([true]);
	});

	it("commits only the latest replay when a second one starts mid-replay", async () => {
		// Leaving a focused subagent mid-replay starts the main session's replay on top of it.
		let current = transcriptWith(users("SUBAGENT-", 320));
		const harness = makeRenderCtx(current);
		harness.transcriptSpy.mockImplementation(() => current);
		const firstChunk = Promise.withResolvers<void>();
		const renderIncrementally = harness.ctx.renderSessionContextIncrementally;
		harness.ctx.renderSessionContextIncrementally = (context, options) =>
			renderIncrementally(context, options, () => firstChunk.resolve());

		const subagentReplay = harness.helpers.renderInitialMessages({ clearTerminalHistory: true });
		await firstChunk.promise;
		current = transcriptWith(users("MAIN-", 3));
		await Promise.all([subagentReplay, harness.helpers.renderInitialMessages({ clearTerminalHistory: true })]);

		expect(harness.text()).not.toContain("SUBAGENT-");
		expect(harness.text().match(/MAIN-\d+/g)).toEqual(["MAIN-0", "MAIN-1", "MAIN-2"]);
		expect(harness.commits()).toEqual([true]);
		expect(harness.ctx.initialChatRendered).toBeTrue();
	});

	it("reopens live display when a replay fails before it starts rebuilding", async () => {
		const harness = makeRenderCtx(transcriptWith());
		harness.transcriptSpy.mockImplementation(() => {
			throw new Error("transcript unavailable");
		});
		harness.ctx.initialChatRendered = true;

		await expect(harness.helpers.renderInitialMessages()).rejects.toThrow("transcript unavailable");
		expect(harness.ctx.initialChatRendered).toBeTrue();
	});

	it.each([
		{
			name: "terminates when entries are persisted during every pass (#7811)",
			lengthAt: (call: number) => call + 1,
			passes: 5,
		},
		{
			name: "replays once more when a single entry lands mid-replay",
			lengthAt: (call: number) => (call === 0 ? 0 : 1),
			passes: 2,
		},
	])("replay convergence $name", async ({ lengthAt, passes }) => {
		const harness = makeRenderCtx(transcriptWith());
		let call = 0;
		spyOn(harness.ctx.viewSession.sessionManager, "getEntriesView").mockImplementation(
			() => Array.from({ length: lengthAt(call++) }, () => ({ type: "message" })) as never,
		);
		await harness.helpers.renderInitialMessages();
		expect(harness.transcriptSpy).toHaveBeenCalledTimes(passes);
		expect(harness.ctx.initialChatRendered).toBeTrue();
	});
});

describe("UiHelpers.renderInitialMessages — image replay", () => {
	const evalDetails = {
		language: "python",
		cells: [{ index: 0, code: "print(image)", output: "image 1: 1x1", status: "complete" }],
	};
	const readImage = (id: string, file: string) => [
		toolCall(id, "read", { path: file }),
		toolResult(id, "read", [{ type: "text", text: `Read image: ${file}` }, pngImage]),
	];

	it("restores eval and manual Bash image blocks onto rebuilt output", async () => {
		const text = (
			await rendered([
				toolCall("eval-image", "eval", { language: "py", code: "print(image)" }),
				toolResult("eval-image", "eval", [{ type: "text", text: "(1 image; no text output)" }, pngImage], {
					details: evalDetails,
				}),
				{
					role: "bashExecution",
					command: "emit-image",
					output: "generated",
					exitCode: 0,
					cancelled: false,
					truncated: false,
					images: [pngImage],
					timestamp: 3,
				},
			])
		).text();
		expect(count(text, IMAGE_LABEL)).toBe(2);
		expect(text).toContain("image 1: 1x1");
		expect(text).toContain("$ emit-image");
	});

	it("does not show read images while terminal images are off", async () => {
		expect((await rendered(readImage("read-hidden", "hidden.png"), { showImages: false })).text()).not.toContain(
			IMAGE_LABEL,
		);
	});

	it("preserves tool-result images while tool activity is hidden so revealing it can replay the image", async () => {
		const harness = await rendered(readImage("read-tool-hidden", "tool-hidden.png"), { toolActivity: "hidden" });
		expect(harness.text()).not.toContain(IMAGE_LABEL);
		harness.showTools();
		expect(harness.text()).toContain(IMAGE_LABEL);
	});

	it("replays reopened session image blocks through the cold-start rebuild path", async () => {
		using tempDir = TempDir.createSync("pi-render-initial-image-replay-");
		const session = SessionManager.create(tempDir.path(), tempDir.path());
		for (const message of [
			...readImage("read-reopened", "reopened.png"),
			toolCall("eval-reopened", "eval", { language: "py", code: "print(image)" }),
			toolResult(
				"eval-reopened",
				"eval",
				[{ type: "text", text: "(displayed 1 image; no text output)" }, pngImage],
				{
					details: evalDetails,
				},
			),
		]) {
			session.appendMessage(message as Message);
		}
		await session.flush();
		const reloaded = await SessionManager.open(session.getSessionFile()!);
		const harness = makeRenderCtx(reloaded.buildSessionContext({ transcript: true }));

		await harness.helpers.renderInitialMessages({ clearTerminalHistory: true });

		expect(count(harness.text(), IMAGE_LABEL)).toBe(2);
		expect(harness.text()).toContain("reopened.png");
		expect(harness.commits()).toEqual([true]);
	});
});

describe("UiHelpers.renderInitialMessages — hidden tool activity", () => {
	it("hides replayed tool cards without discarding them from the persisted transcript", async () => {
		const messages = [
			assistant([
				{ type: "text", text: "NARRATION_MARKER" },
				{ type: "toolCall", id: "probe", name: "contract_probe", arguments: { value: "TOOL_ARG_MARKER" } },
			]),
			toolResult("probe", "contract_probe", "TOOL_RESULT_MARKER"),
			assistant([{ type: "text", text: "FINAL_MARKER" }], { timestamp: 3 }),
		];
		const hidden = (await rendered(messages, { toolActivity: "hidden" })).text();
		expect(hidden).toContain("NARRATION_MARKER");
		expect(hidden).toContain("FINAL_MARKER");
		expect(hidden).not.toContain("TOOL_ARG_MARKER");
		expect(hidden).not.toContain("TOOL_RESULT_MARKER");

		const visible = (await rendered(messages)).text();
		expect(visible).toContain("TOOL_ARG_MARKER");
		expect(visible).toContain("TOOL_RESULT_MARKER");
	});

	it("hides and restores persisted internal activity blocks and the stripped-tool-calls placeholder", async () => {
		const custom = (customType: string, timestamp: number, extra: Record<string, unknown>): AgentMessage =>
			({ role: "custom", customType, content: "", display: true, timestamp, ...extra }) as AgentMessage;
		const stripped: AgentMessage & StrippedToolCallsMarker = {
			...assistant([{ type: "text", text: "narration" }], { timestamp: 4 }),
			strippedToolCalls: 2,
		};
		const harness = await rendered(
			[
				custom("async-result", 1, { details: { jobId: "ASYNC_JOB_MARKER", type: "bash", label: "async marker" } }),
				custom("lsp-late-diagnostic", 2, {
					details: {
						files: [
							{
								path: "/tmp/internal.ts",
								summary: "1 error(s)",
								errored: true,
								messages: ["internal.ts:1:1 [error] [typescript] LATE_DIAGNOSTIC_MARKER (2322)"],
							},
						],
					},
				}),
				custom("launch-completion", 3, { content: "LAUNCH_COMPLETION_MARKER" }),
				stripped,
			],
			{ toolActivity: "hidden" },
		);
		const markers = [
			"ASYNC_JOB_MARKER",
			"LATE_DIAGNOSTIC_MARKER",
			"LAUNCH_COMPLETION_MARKER",
			"2 tool calls elided — no result on this branch",
		];
		for (const marker of markers) expect(harness.text()).not.toContain(marker);

		// A live reveal restores them without a transcript rebuild.
		harness.showTools();
		for (const marker of markers) expect(harness.text()).toContain(marker);
	});

	it("keeps normal warnings visible and hides warnings tied to tool activity", () => {
		const hidden = makeRenderCtx(transcriptWith(), { toolActivity: "hidden" });
		hidden.helpers.showWarning("NORMAL_WARNING_MARKER");
		hidden.helpers.showWarning("TODO_WARNING_MARKER", { hideWithToolActivity: true });
		expect(hidden.text()).toContain("NORMAL_WARNING_MARKER");
		expect(hidden.text()).not.toContain("TODO_WARNING_MARKER");

		hidden.showTools();
		expect(hidden.text()).toContain("TODO_WARNING_MARKER");
	});
});

describe("UiHelpers.renderSessionContext — error-stop tool calls", () => {
	it("keeps the synthetic assistant error result instead of replaying a later tool result", async () => {
		const text = (
			await rendered([
				assistant(
					[{ type: "toolCall", id: "error-tool", name: "eval", arguments: { language: "py", code: "boom()" } }],
					{
						stopReason: "error",
						errorMessage: "synthetic assistant stop error",
					},
				),
				toolResult("error-tool", "eval", "LATE_TOOL_RESULT", {
					details: { __synthetic: true, source: "assistant_stop_error", executed: false },
					isError: true,
				}),
			])
		).text();
		expect(text).toContain("synthetic assistant stop error");
		expect(text).not.toContain("LATE_TOOL_RESULT");
	});

	it("shows the real results of an aborted Cursor turn and keeps the error on a call that never ran", async () => {
		const text = (
			await rendered([
				assistant(
					[
						{ type: "toolCall", id: "read", name: "read", arguments: { path: "/tmp/file.txt" } },
						{ type: "toolCall", id: "grep", name: "grep", arguments: { pattern: "foo" } },
						{ type: "toolCall", id: "cut", name: "grep", arguments: { pattern: "bar" } },
					],
					{
						api: "cursor-agent",
						provider: "cursor",
						model: "composer-2.5",
						stopReason: "aborted",
						errorMessage: "Deadline exceeded",
					},
				),
				toolResult("read", "read", "read output saved before the abort"),
				toolResult("grep", "grep", "grep output saved before the abort"),
				toolResult("cut", "grep", "placeholder for the call that never ran", {
					details: { __synthetic: true, source: "assistant_stop_aborted", executed: false },
					isError: true,
				}),
			])
		).text();
		expect(text).toContain(`${currentTheme().symbols.symbol("status.success")} Read /tmp/file.txt`);
		expect(text).toContain("grep output saved before the abort");
		expect(text).not.toContain("placeholder for the call that never ran");
		expect(count(text, "Deadline exceeded")).toBe(1);
	});
});

describe("UiHelpers.renderInitialMessages — extension sendMessage(display:true)", () => {
	/** A context whose session persists `sendCustomMessage` like AgentSession's non-streaming `nextTurn` path. */
	async function createExtensionDisplayHarness(seedCount = 0) {
		let actions: ExtensionActions | undefined;
		const fakeRunner = {
			initialize: (a: ExtensionActions) => {
				actions = a;
			},
			onError: () => {},
			emit: async () => undefined,
			getMessageRenderer: () => undefined,
			getAssistantThinkingRenderers: () => undefined,
			getAssistantTextRenderers: () => [],
			getComposerShapes: () => [],
		};
		const sessionManager = SessionManager.inMemory();
		for (let index = 0; index < seedCount; index++) {
			sessionManager.appendCustomMessageEntry(
				"display-probe",
				[{ type: "text", text: `SEED_${index}_END` }],
				true,
				undefined,
				"agent",
			);
		}
		const messages: AgentMessage[] = [];
		const ctx = createInteractiveModeContext({
			sessionManager,
			initialChatRendered: false,
			setToolUIContext: vi.fn(),
			session: {
				messages,
				extensionRunner: fakeRunner as unknown as ExtensionRunner,
				buildTranscriptSessionContext: () => sessionManager.buildSessionContext(),
				sendCustomMessage: async payload => {
					const msg = normalizeCustomMessagePayload(payload);
					sessionManager.appendCustomMessageEntry(msg.customType, msg.content, msg.display, undefined, "agent");
					messages.push({ role: "custom", ...msg, attribution: "agent", timestamp: Date.now() });
					return true;
				},
			},
		});
		const helpers = new UiHelpers(ctx);
		ctx.renderSessionContext = (context, options) => helpers.renderSessionContext(context, options);
		ctx.renderSessionContextIncrementally = (context, options, renderChunk) =>
			helpers.renderSessionContextIncrementally(context, options, renderChunk);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		ctx.rebuildChatFromMessages = () => {
			ctx.shell.transcript.clear();
			helpers.renderSessionContext(sessionManager.buildSessionContext());
		};
		await new ExtensionUiController(ctx).initHooksAndCustomTools();
		return {
			ctx,
			helpers,
			send: (marker: string) =>
				actions!.sendMessage(
					{
						customType: "display-probe",
						content: [{ type: "text", text: marker }],
						display: true,
						attribution: "agent",
					},
					{ deliverAs: "nextTurn" },
				),
			text: () => renderTranscript(ctx).join("\n"),
		};
	}

	/** Lets the `.then(applyCustomMessageDisplay)` chain queued by `actions.sendMessage` run. */
	async function drainMicrotasks(): Promise<void> {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	it.each([
		{ name: "before", sendFirst: true },
		{ name: "after", sendFirst: false },
	])("renders a message sent $name the initial transcript render exactly once", async ({ sendFirst }) => {
		const harness = await createExtensionDisplayHarness();
		// Mirror main.ts: after `mode.init()` the host renders the initial transcript, preserving prior chat.
		if (sendFirst) {
			harness.send("DISPLAY_MARKER");
			await drainMicrotasks();
		}
		await harness.helpers.renderInitialMessages({ preserveExistingChat: true });
		if (!sendFirst) {
			harness.send("DISPLAY_MARKER");
			await drainMicrotasks();
		}
		expect(count(harness.text(), "DISPLAY_MARKER")).toBe(1);
	});

	it.each([
		{ name: "the initial", initial: true },
		{ name: "a later", initial: false },
	])("defers display rebuilds that arrive during $name incremental replay", async ({ initial }) => {
		const harness = await createExtensionDisplayHarness(128);
		if (!initial) await harness.helpers.renderInitialMessages({ clearTerminalHistory: true });

		const replay = harness.helpers.renderInitialMessages({
			preserveExistingChat: initial,
			clearTerminalHistory: true,
		});
		expect(harness.ctx.initialChatRendered).toBe(false);
		harness.send("LATE_MESSAGE_END");
		await replay;

		const text = harness.text();
		expect(count(text, "SEED_127_END")).toBe(1);
		expect(count(text, "LATE_MESSAGE_END")).toBe(1);
		expect(text.indexOf("SEED_127_END")).toBeLessThan(text.indexOf("LATE_MESSAGE_END"));
	});
});
