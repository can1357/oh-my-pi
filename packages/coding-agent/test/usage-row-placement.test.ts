/**
 * Regression coverage for per-turn usage placement across transcript rebuilds.
 * Read-only turns keep their metrics inside the compact read group; other
 * assistant turns retain a standalone row below their visible content/tools,
 * which natively gives way to the turn's last tool card when nothing shows
 * after it: Tern folds a run of cards that no row splits. The thinking before
 * the calls moves into the first card for the same reason.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STEP_SUMMARY_PURPOSE } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import type { ToolView } from "@oh-my-pi/pi-coding-agent/ui/tools/contract";
import { STEP_SUMMARY_MARKER } from "@oh-my-pi/pi-coding-agent/utils/caption";
import { createRoot, nativeRendering, setNativeRenderingForTest, signal, UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { DEFAULT_USAGE_ITEMS, USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

// 4242 → "4.2K": distinctive enough not to collide with a read group's render.
const USAGE_INPUT = 4242;
const USAGE_LABEL = "4.2K";
// Fixed local wall-clock time so the rendered stamp is deterministic across time zones.
// Single-digit month/day/hour/minute/second exercise the formatter's zero-padding.
const USAGE_TS = new Date(2026, 0, 2, 3, 4, 5).getTime();
const USAGE_TS_LABEL = "2026-01-02 03:04:05";
const SECOND_USAGE_TS = new Date(2026, 0, 2, 3, 4, 6).getTime();
const SECOND_USAGE_TS_LABEL = "2026-01-02 03:04:06";

type Assistant = Extract<AgentMessage, { role: "assistant" }>;

/** Whether `text` holds a request usage row: the turn footer also counts tokens, so its line is skipped. */
function hasUsageRow(text: string): boolean {
	return text.split("\n").some(line => line.includes(USAGE_LABEL) && !line.includes("this turn"));
}

function assistant(content: Assistant["content"], input = USAGE_INPUT, timestamp = USAGE_TS): Assistant {
	const message = createAssistantMessage("done");
	return { ...message, content, timestamp, usage: { ...message.usage, input, output: 7, totalTokens: input + 7 } };
}

function readTurn(id = "r1", path = "src/foo.ts", input = USAGE_INPUT, timestamp = USAGE_TS): AgentMessage[] {
	return [
		assistant([{ type: "toolCall", id, name: "read", arguments: { path } }], input, timestamp),
		{
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: "line1\nline2" }],
			timestamp,
			isError: false,
		},
	];
}

function makeHarness(
	showTokenUsage: boolean,
	settings: Readonly<Record<string, unknown>> = {},
): {
	ctx: InteractiveModeContext;
	helpers: UiHelpers;
} {
	const ctx = createInteractiveModeContext({
		// Streamed text lands as it arrives, as in Tern: no typing reveal paces it out over frames.
		settings: Settings.isolated({
			"display.usage.items": showTokenUsage ? [...USAGE_ITEMS] : [...DEFAULT_USAGE_ITEMS],
			"display.smoothStreaming": false,
			...settings,
		}),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	return { ctx, helpers };
}

function replay(messages: AgentMessage[], showTokenUsage = true) {
	const { ctx, helpers } = makeHarness(showTokenUsage);
	helpers.renderSessionContext({ messages } as SessionContext);
	return blockTexts(ctx);
}

/** The transcript's blocks, each painted on its own as plain rows. */
function blockTexts(ctx: InteractiveModeContext): string[] {
	return ctx.shell.transcript.blocks().map(block =>
		createTestTerminal(() => ({ main: [block.node] }), {
			columns: 120,
			rows: 200,
		})
			.screen()
			.join("\n"),
	);
}

/** The wire props of a native node these tests read. */
interface NativeProps {
	readonly role?: string;
	readonly collapsed?: boolean;
	readonly title?: string;
	readonly text?: string;
	readonly spans?: readonly { readonly t: string }[];
}

function propsOf(node: UiNode): NativeProps {
	// Unchecked: the transcript's components wrote these props.
	return node.props() as NativeProps;
}

/** Every node under `node` (itself included) with native role `role`. */
function withRole(node: UiNode, role: string): UiNode[] {
	return [...(propsOf(node).role === role ? [node] : []), ...node.children().flatMap(child => withRole(child, role))];
}

/** The text `node` and the nodes under it show natively. */
function shown(node: UiNode): string {
	const { text, spans } = propsOf(node);
	return [text ?? "", ...(spans ?? []).map(span => span.t), ...node.children().map(shown)].join(" ");
}

describe("UiHelpers.renderSessionContext token-usage row placement", () => {
	it("interleaves consecutive read-only turns with their paths in one group", () => {
		const blocks = replay([...readTurn(), ...readTurn("r2", "src/bar.ts", 2121, SECOND_USAGE_TS)]);
		const groups = blocks.filter(text => text.includes("src/foo.ts"));
		expect(groups).toHaveLength(1);
		expect(blocks.filter(hasUsageRow)).toEqual(groups);
		const lines = groups[0]!.split("\n");
		const fooIndex = lines.findIndex(line => line.includes("src/foo.ts"));
		const firstUsageIndex = lines.findIndex(line => line.includes(USAGE_TS_LABEL));
		const barIndex = lines.findIndex(line => line.includes("src/bar.ts"));
		const secondUsageIndex = lines.findIndex(line => line.includes(SECOND_USAGE_TS_LABEL));
		expect(fooIndex).toBeLessThan(firstUsageIndex);
		expect(firstUsageIndex).toBeLessThan(barIndex);
		expect(barIndex).toBeLessThan(secondUsageIndex);
	});

	it("renders no usage row when showTokenUsage is off", () => {
		const blocks = replay(readTurn(), false);
		expect(blocks.some(hasUsageRow)).toBe(false);
		// Last block is the read group, not a usage row.
		expect(blocks.at(-1)).toContain("src/foo.ts");
	});

	it("keeps a standalone usage row, with the turn's local timestamp, below a non-read turn", () => {
		const blocks = replay([assistant([{ type: "text", text: "done" }])]);
		expect(blocks[0]).toContain("done");
		expect(blocks.at(-1)).toContain(USAGE_TS_LABEL);
		expect(hasUsageRow(blocks.at(-1) ?? "")).toBe(true);
		expect(blocks.at(-1)).not.toContain("done");
	});
});

describe("a turn of thinking then tool calls", () => {
	const THINKING = "Plan the two commands.";
	const assistant = {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: THINKING },
			{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "echo one" } },
			{ type: "toolCall", id: "b2", name: "bash", arguments: { command: "echo two" } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage: {
			input: USAGE_INPUT,
			output: 7,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: USAGE_INPUT + 7,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: USAGE_TS,
	} as unknown as AssistantMessage;
	const results = ["b1", "b2"].map(
		toolCallId =>
			({
				role: "toolResult",
				toolCallId,
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: USAGE_TS,
			}) as unknown as AgentMessage,
	);

	let restoreNative = false;
	beforeEach(async () => {
		resetSettingsForTest();
		// The live controller reads which usage items to show from the global settings.
		await Settings.init({ inMemory: true, overrides: { "display.usage.items": [...USAGE_ITEMS] } });
		restoreNative = nativeRendering();
		setNativeRenderingForTest(true);
	});
	afterEach(() => {
		setNativeRenderingForTest(restoreNative);
		resetSettingsForTest();
	});

	/** A turn that runs a command, then reads a file into the shared read group. */
	const mixed = {
		...assistant,
		content: [
			{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "echo one" } },
			{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/foo.ts" } },
		],
	} as unknown as AssistantMessage;
	const mixedResults = [results[0]!, ...readTurn("r1").slice(1)];
	const PROSE = "Now the other file.";
	/** The same turn with prose between its first read and a second. */
	const interleaved = {
		...assistant,
		content: [
			...mixed.content,
			{ type: "text", text: PROSE },
			{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/bar.ts" } },
		],
	} as unknown as AssistantMessage;
	const interleavedResults = [...mixedResults, ...readTurn("r2", "src/bar.ts").slice(1)];
	const PROMPT = { role: "user", content: "ship it?", timestamp: USAGE_TS } as unknown as AgentMessage;
	/** The turn opening its answer with a reaction to the prompt: the emoji leaves the reply's prose. */
	const reacting = {
		...assistant,
		content: [assistant.content[0], { type: "text", text: "🚀" }, ...assistant.content.slice(1)],
	} as unknown as AssistantMessage;
	/** The turn's calls, then an image. */
	const picturing = {
		...assistant,
		content: [
			...assistant.content.slice(1),
			{
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				mimeType: "image/png",
			},
		],
	} as unknown as AssistantMessage;

	/** The turn as it streamed (Tern drawing a frame of its first block) or as a rebuild replays it. */
	async function render(
		mode: "live" | "session",
		turn = assistant,
		replies = results,
		options: { readonly prompt?: AgentMessage; readonly settings?: Readonly<Record<string, unknown>> } = {},
	): Promise<InteractiveModeContext> {
		const { ctx, helpers } = makeHarness(true, options.settings);
		const prompt = options.prompt ? [options.prompt] : [];
		if (mode === "session") {
			helpers.renderSessionContext({ messages: [...prompt, turn, ...replies] } as SessionContext);
			return ctx;
		}
		for (const message of prompt) ctx.addMessageToChat(message);
		const controller = new EventController(ctx);
		const send = (type: "message_start" | "message_update" | "message_end", message: AssistantMessage) =>
			controller.handleEvent({ type, message } as unknown as AgentSessionEvent);
		await send("message_start", { ...turn, content: [] });
		await send("message_update", { ...turn, content: turn.content.slice(0, 1) });
		// A frame drawn while the first block streams: a thought shows in the reply before any card.
		const frame = ctx.shell.transcript.nativeNodes().map(shown).join("\n");
		const first = turn.content[0];
		if (first?.type === "thinking") expect(frame).toContain(first.thinking);
		await send("message_update", turn);
		await send("message_end", turn);
		return ctx;
	}

	it.each(["live", "session"] as const)(
		"closes the last card with the usage natively, with no row between cards (%s)",
		async mode => {
			const ctx = await render(mode);
			const nodes = ctx.shell.transcript.nativeNodes();
			// A row of its own after the cards would split their run.
			expect(nodes.flatMap(node => withRole(node, "omp.usage.turn"))).toEqual([]);
			const [first, second] = nodes.filter(node => node.kind === "tool");
			expect(withRole(first!, "omp.usage")).toEqual([]);
			const usage = second!.children().at(-1)!;
			// The quiet line the standalone row draws natively, its full time in the tooltip.
			expect(usage.kind).toBe("row");
			expect(propsOf(usage)).toMatchObject({ role: "omp.usage", title: USAGE_TS_LABEL });
			expect(shown(usage)).toContain(`in ${USAGE_LABEL}`);
			// Not the terminal's metric strip, which spells the full time out.
			expect(shown(usage)).not.toContain(USAGE_TS_LABEL);

			// The terminal keeps the standalone row below the cards.
			setNativeRenderingForTest(false);
			expect(blockTexts(ctx).at(-1)).toContain(USAGE_TS_LABEL);
		},
	);

	it.each(["live", "session"] as const)(
		"hosts the thinking when the reply's only prose before the calls is a reaction to the prompt (%s)",
		async mode => {
			const ctx = await render(mode, reacting, results, { prompt: PROMPT });
			const nodes = ctx.shell.transcript.nativeNodes();
			// The emoji went onto the prompt: the reply draws only its thinking, which the first card hosts.
			expect(nodes.filter(node => propsOf(node).role === "omp.assistant")).toEqual([]);
			const card = nodes.find(node => node.kind === "tool")!;
			expect(propsOf(card.children()[0]!).role).toBe("omp.thinking");
		},
	);

	it.each(["live", "session"] as const)(
		"closes the last card with the usage when the image after it is not drawn (%s)",
		async mode => {
			const ctx = await render(mode, picturing, results, { settings: { "terminal.showImages": false } });
			const nodes = ctx.shell.transcript.nativeNodes();
			expect(nodes.flatMap(node => withRole(node, "omp.usage.turn"))).toEqual([]);
			const last = nodes.filter(node => node.kind === "tool").at(-1)!;
			expect(propsOf(last.children().at(-1)!).role).toBe("omp.usage");
		},
	);

	it.each(["live", "session"] as const)(
		"closes a turn that ends on grouped reads with the usage in the read group (%s)",
		async mode => {
			const ctx = await render(mode, mixed, mixedResults);
			const nodes = ctx.shell.transcript.nativeNodes();
			// No row after the read group splits the run, and the card before it holds none.
			expect(nodes.flatMap(node => withRole(node, "omp.usage.turn"))).toEqual([]);
			const card = nodes.find(node => propsOf(node).role === "omp.tool.bash")!;
			const group = nodes.find(node => propsOf(node).role === "omp.tool.read")!;
			expect(withRole(card, "omp.usage")).toEqual([]);
			expect(withRole(group, "omp.usage").map(shown).join("\n")).toContain(USAGE_LABEL);
		},
	);

	it.each(["live", "session"] as const)(
		"keeps the usage row below prose between a turn's grouped reads (%s)",
		async mode => {
			const ctx = await render(mode, interleaved, interleavedResults);
			const nodes = ctx.shell.transcript.nativeNodes();
			// The read before the prose shares the replayed group, drawn above it: the group holds no usage.
			expect(nodes.flatMap(node => withRole(node, "omp.usage"))).toEqual([]);
			const prose = nodes.findIndex(node => shown(node).includes(PROSE));
			expect(prose).toBeGreaterThanOrEqual(0);
			expect(nodes.findIndex(node => withRole(node, "omp.usage.turn").length > 0)).toBeGreaterThan(prose);
		},
	);

	it.each(["live", "session"] as const)(
		"draws the thinking natively first in the first card, not in the reply's column (%s)",
		async mode => {
			const ctx = await render(mode);
			const nodes = ctx.shell.transcript.nativeNodes();
			// The reply's column draws nothing else, so Tern gets none that would split the run of cards.
			expect(nodes.filter(node => propsOf(node).role === "omp.assistant")).toEqual([]);
			const [first, second] = nodes.filter(node => node.kind === "tool");
			const section = first!.children()[0]!;
			expect(section.kind).toBe("section");
			expect(section.props()).toMatchObject({ role: "omp.thinking", collapsible: true });
			// Its streamed duration came along with it.
			if (mode === "live") expect(section.props()).toMatchObject({ took: expect.any(Number) });
			expect(shown(section)).toContain(THINKING);
			expect(second!.children().filter(child => propsOf(child).role?.startsWith("omp.thinking"))).toEqual([]);

			// The terminal keeps the thinking in the reply, above the cards.
			setNativeRenderingForTest(false);
			const kinds = ctx.shell.transcript.blocks().map(block => ctx.transcriptEntry(block)?.kind);
			expect(kinds.slice(0, 3)).toEqual(["assistant", "tool", "tool"]);
			expect(
				blockTexts(ctx)
					.map(text => text.includes(THINKING))
					.slice(0, 3),
			).toEqual([true, false, false]);
		},
	);

	it("gives the thinking and the usage back to their own blocks while the cards do not show in full", async () => {
		const ctx = await render("session");
		const section = ctx.shell.transcript.nativeNodes()[0]!.children()[0]!;
		for (const activity of ["hidden", "concise"] as const) {
			ctx.toolActivity = activity;
			const nodes = ctx.shell.transcript.nativeNodes();
			// The same section, back in the reply's column.
			const reply = nodes.find(node => propsOf(node).role === "omp.assistant");
			expect(reply?.children()).toHaveLength(1);
			expect(reply?.children()[0]).toBe(section);
			expect(nodes.flatMap(node => withRole(node, "omp.usage.turn"))).toHaveLength(1);
			expect(nodes.flatMap(node => withRole(node, "omp.usage"))).toEqual([]);

			ctx.toolActivity = "detailed";
			expect(ctx.shell.transcript.nativeNodes()[0]!.children()[0]).toBe(section);
		}
	});

	it("folds a hosted thinking section on a Tern toggle, not the card hosting it", async () => {
		const ctx = await render("session");
		const [card] = ctx.shell.transcript.nativeNodes();
		const section = card!.children()[0]!;
		expect(propsOf(card!).collapsed).toBe(true);
		expect(propsOf(section).collapsed).toBe(true);

		expect(bubbleEvent(pathTo([card!], section), { type: "toggle", key: "k0", collapsed: false })).toBe(true);
		expect(propsOf(section).collapsed).toBe(false);
		expect(propsOf(card!).collapsed).toBe(true);
	});
});

describe("a folded card hosting its turn's thinking and usage natively", () => {
	let restoreNative = false;
	beforeEach(() => {
		restoreNative = nativeRendering();
		setNativeRenderingForTest(true);
	});
	afterEach(() => setNativeRenderingForTest(restoreNative));

	it.each([
		[{ lines: 3 }, true, false],
		[{ tail: 3 }, false, true],
		["none", false, false],
		["children", true, true],
	] as const)("with preview %p hosts the thinking: %p, draws the usage: %p", (preview, thinking, usage) => {
		// A settled call (folded) whose view clamps its body by `preview`.
		const call = new ToolCall({
			id: "c1",
			name: "probe",
			presenter: { call: (): ToolView => ({ body: new UiNode("text", { text: "output" }), preview }) },
		});
		call.updateResult({ content: [{ type: "text", text: "output" }] }, false);
		const hosted = signal(false);
		call.hostThinking({ nodes: () => [], setHosted: hosted.set });
		const drawn = call.attachUsage({
			usage: { input: USAGE_INPUT, output: 7, cacheRead: 0, cacheWrite: 0 },
			items: new Set(USAGE_ITEMS),
		});
		createRoot(dispose => {
			ToolBlock({ call });
			// Only what the folded preview keeps stays in the card: the rest keeps its own block.
			expect([hosted(), drawn()]).toEqual([thinking, usage]);
			// Unfolded, the card shows its whole body.
			call.toggle(false);
			expect([hosted(), drawn()]).toEqual([true, true]);
			dispose();
		});
		// A card that goes away gives both back.
		expect([hosted(), drawn()]).toEqual([false, false]);
	});
});

describe("UiHelpers.renderSessionContext step captions", () => {
	const bashTurn: Message[] = [
		assistant([{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "bun check" } }]),
		{
			role: "toolResult",
			toolCallId: "b1",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			timestamp: USAGE_TS,
			isError: false,
		},
	];

	const CAPTION = "Ran the build checks";

	/** A session holding a prompt, then `bashTurn`, with the step's caption saved. */
	function sessionWithCaption(): SessionManager {
		const sessionManager = SessionManager.inMemory(process.cwd());
		sessionManager.appendMessage({ role: "user", content: "run the checks", timestamp: 1 });
		for (const message of bashTurn) sessionManager.appendMessage(message);
		journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" })?.(
			createAssistantMessage(CAPTION),
		);
		return sessionManager;
	}

	/** The usage row of `bashTurn` as rebuilt from `sessionManager`'s selected branch. */
	function rebuiltUsageRow(sessionManager: SessionManager, stepSummaries: boolean): string | undefined {
		const ctx = createInteractiveModeContext({
			sessionManager,
			settings: Settings.isolated({
				"display.usage.items": [...USAGE_ITEMS],
				"display.stepSummaries": stepSummaries,
			}),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		helpers.renderSessionContext({ messages: bashTurn } as SessionContext);
		return blockTexts(ctx).find(hasUsageRow);
	}

	it("shows the caption saved for a step on its rebuilt usage row", () => {
		const row = rebuiltUsageRow(sessionWithCaption(), true);
		expect(row).toContain(`${STEP_SUMMARY_MARKER} ${CAPTION}`);
		expect(row).toContain(USAGE_TS_LABEL);
	});

	it("leaves the usage row bare while display.stepSummaries is off", () => {
		const row = rebuiltUsageRow(sessionWithCaption(), false);
		expect(row).toContain(USAGE_TS_LABEL);
		expect(row).not.toContain(CAPTION);
	});
});
