/**
 * Contract tests for the esc-esc rewind selector's target construction and
 * navigation: Up steps through rendered items in transcript order, Left jumps
 * to the previous user turn, entries that render nothing (hidden notices) are
 * never selectable, and componentless tool results fold into the turn that
 * rendered their call so rewinding a turn keeps its tool output.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { KeybindingsManager, setKeybindings } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { BranchVariantPath } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/rewind-selector";
import { ColdStore, isCold } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { BashExecutionMessage } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { RewindSelector } from "../src/ui/overlays/pickers/rewind-selector";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const ENTER = "\r";

function entry(id: string, parentId: string | null, message: AgentMessage): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2024-01-01T00:00:00Z",
		message,
	};
}

function userMessage(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function assistantWithBashCall(callId: string): AgentMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text: "Running a command." },
			{
				type: "toolCall",
				id: callId,
				name: "bash",
				arguments: { command: "ls" },
			},
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	} as unknown as AgentMessage;
}

function bashResult(callId: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "bash",
		content: [{ type: "text", text: "file.txt" }],
		isError: false,
		timestamp: 3,
	} as unknown as AgentMessage;
}

/** A `!` command the user ran: a transcript entry that is no rewind point. */
function bashExecution(index: number): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: `echo ${index}`,
		output: String(index),
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 10 + index,
	};
}

/** u1 → a1(bash call) → tr1 → hidden notice → u2. */
function makeEntries(): SessionMessageEntry[] {
	return [
		entry("u1", null, userMessage("first prompt")),
		entry("a1", "u1", assistantWithBashCall("call-1")),
		entry("tr1", "a1", bashResult("call-1")),
		entry("notice", "tr1", {
			role: "custom",
			customType: "test-notice",
			content: "invisible",
			display: false,
			timestamp: 4,
		} as unknown as AgentMessage),
		entry("u2", "notice", userMessage("second prompt")),
	];
}

/** The replay cap's cut falls on a tool result: the tail starts after it, and its exchange loads whole with the rest. */
function longEntriesWithBoundaryTool(): SessionMessageEntry[] {
	const entries: SessionMessageEntry[] = [];
	for (let index = 0; index < 40; index++) {
		entries.push(entry(`u${index}`, entries.at(-1)?.id ?? null, userMessage(`prompt ${index}`)));
	}
	entries.push(entry("a39", "u39", assistantWithBashCall("boundary-call")));
	entries.push(entry("t39", "a39", bashResult("boundary-call")));
	for (let index = 40; index <= 638; index++) {
		entries.push(entry(`u${index}`, entries.at(-1)!.id, userMessage(`prompt ${index}`)));
	}
	return entries;
}

const alternateU2 = (entryId: string): BranchVariantPath[] =>
	entryId === "u2" ? [{ rootId: "u2b", entries: [entry("u2b", "a2", userMessage("alternate prompt"))] }] : [];

describe("RewindSelector", () => {
	const mounted: LayerTerminal[] = [];
	beforeEach(async () => {
		await Settings.init({ inMemory: true, cwd: process.cwd() });
		setKeybindings(KeybindingsManager.inMemory());
	});
	afterEach(() => {
		for (const selector of mounted.splice(0)) selector.dispose();
		setKeybindings(KeybindingsManager.inMemory());
		resetSettingsForTest();
	});

	function mount(
		options: {
			entries?: SessionMessageEntry[];
			siblingPaths?: (entryId: string) => BranchVariantPath[];
			onCancel?: () => void;
		} = {},
	) {
		const selected: string[] = [];
		const selector = mountLayer(
			() =>
				RewindSelector({
					entries: options.entries ?? makeEntries(),
					siblingPaths: options.siblingPaths,
					onSelect: id => selected.push(id),
					onCancel: options.onCancel ?? (() => {}),
				}),
			{ columns: 120, rows: 40, fullscreen: true },
		);
		mounted.push(selector);
		selector.render(120);
		const screen = () => Bun.stripANSI(selector.render(120).join("\n"));
		const press = (...keys: string[]) => {
			for (const key of keys) {
				selector.handleInput(key);
				selector.render(120);
			}
		};
		return { selector, selected, screen, press };
	}

	it.each([
		// u2 first; the assistant turn is one step and the display:false notice is never a stop.
		{
			label: "starts on the newest rendered item and Up steps in transcript order past hidden notices",
			keys: [ENTER, UP, UP, ENTER],
			selected: ["u2", "u1"],
		},
		// The assistant turn's rewind point is its trailing tool result, so the bash output survives.
		{
			label: "folds componentless tool results into the turn that rendered their call",
			keys: [UP, ENTER],
			selected: ["tr1"],
		},
		{
			label: "jumps between user turns with Left while Down returns in transcript order",
			keys: [LEFT, ENTER, DOWN, ENTER],
			selected: ["u1", "tr1"],
		},
		{
			label: "slides into a sibling branch with Right and back with Left",
			keys: [RIGHT, ENTER, LEFT, ENTER],
			selected: ["u2b", "u2"],
			siblings: true,
		},
		// Up has nowhere to go inside the one-turn alternate column: it lands on the reply above the fork.
		{
			label: "returns to the current path above the fork when Up leaves a sibling branch's top",
			keys: [RIGHT, UP, ENTER],
			selected: ["tr1"],
			siblings: true,
		},
		// The rendered bash card is searchable: "ls" matches only the bash turn.
		{
			label: "f filters the transcript to matching items and Enter rewinds to one",
			keys: ["f", ..."ls", ENTER],
			selected: ["tr1"],
		},
		// "prompt" keeps u1 and u2; one Up skips the assistant turn between them.
		{ label: "Up steps only through filtered matches", keys: ["f", ..."prompt", UP, ENTER], selected: ["u1"] },
	])("$label", ({ keys, selected, siblings }) => {
		const rewind = mount({ siblingPaths: siblings ? alternateU2 : undefined });
		rewind.press(...keys);
		expect(rewind.selected).toEqual([...selected]);
	});

	it("opens on the cancelled prompt, not the empty reply its interrupt left", () => {
		const interrupted = {
			...assistantWithBashCall("unused"),
			content: [],
			stopReason: "aborted",
			errorMessage: "Interrupted by user",
		} as unknown as AgentMessage;
		const rewind = mount({ entries: [...makeEntries(), entry("a2", "u2", interrupted)] });
		// Up from the prompt reaches the reply above it; Down never lands on the empty turn.
		rewind.press(ENTER, UP, DOWN, DOWN, ENTER);
		expect(rewind.selected).toEqual(["u2", "u2"]);
	});

	it("outlines exactly the selected block with dotted verticals", () => {
		const { selector } = mount();
		const lines = selector.render(80).map(line => Bun.stripANSI(line));
		const boxed = lines.filter(line => line.startsWith("┆")).join("\n");
		// The initial selection is the newest prompt; the older prompt stays outside the outline.
		expect(boxed).toContain("second prompt");
		expect(boxed).not.toContain("first prompt");
		expect(lines.join("\n")).toContain("first prompt");
	});

	it("finds a stowed tool result above the replay tail and rewinds to the result without warming it", () => {
		const entries = longEntriesWithBoundaryTool();
		const result = entries.find(entry => entry.id === "t39")!.message;
		const output = `${"file.txt\n".repeat(300)}needle`;
		Object.assign(result, { content: [{ type: "text", text: output }], details: { exitCode: 0, output } });
		const store = ColdStore.open(os.tmpdir())!;
		store.stow(result, "content");
		store.stow(result, "details");

		const { press, screen, selected } = mount({ entries });
		press("f", "ls needle", "\x0f"); // Expand the matching tool card.
		expect(screen()).toContain("1/1");
		press(ENTER);
		expect(selected).toEqual(["t39"]);
		expect(Object.getOwnPropertyDescriptor(result, "content")?.get).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(result, "details")?.get).toBeDefined();
	});

	it("reads each stowed turn once however the filter changes, and leaves it stowed", () => {
		const entries = [
			entry("u1", null, userMessage("profile.txt ".repeat(220))),
			entry("u2", "u1", userMessage("unrelated ".repeat(220))),
		];
		const store = ColdStore.open(os.tmpdir())!;
		for (const { message } of entries) store.stow(message, "content");
		const { press, screen, selected } = mount({ entries });
		press("f");
		const reads = [0, 0];
		for (const [index, { message }] of entries.entries()) {
			const load = Object.getOwnPropertyDescriptor(message, "content")!.get!;
			Object.defineProperty(message, "content", {
				get() {
					reads[index]!++;
					return load.call(message);
				},
			});
		}

		press("f");
		expect(reads).toEqual([1, 1]);
		press("ile");
		expect(screen()).toContain("no matches");
		// Punctuation changes the whole-word query into a substring of profile.txt.
		press(".", "txt");
		expect(screen()).toContain("1/1");
		press("x");
		expect(screen()).toContain("no matches");
		press("\x7f", ENTER);
		expect(selected).toEqual(["u1"]);
		expect(reads).toEqual([1, 1]);
		for (const { message } of entries) expect(isCold(message, "content")).toBe(true);
	});

	it("reuses search text for a resident turn as the filter changes", () => {
		const entries = makeEntries();
		const message = entries[0]!.message;
		let reads = 0;
		Object.defineProperty(message, "content", {
			get() {
				reads++;
				return "first prompt";
			},
		});
		const { press, screen } = mount({ entries });
		press("f", "s");
		expect(screen()).toContain("no matches");
		const afterSearch = reads;
		press("econd");
		expect(screen()).toContain("1/1");
		expect(reads).toBe(afterSearch);
	});

	it("keeps only items containing every filter word as a whole word", () => {
		const { screen, press, selected } = mount();
		// A word prefix is not a match.
		press("f", ..."prom");
		expect(screen()).toContain("no matches");
		// Both words must appear: "second" rules out u1 even though it has "prompt".
		press(..."pt second");
		expect(screen()).toContain("1/1");
		press(ENTER);
		expect(selected).toEqual(["u2"]);
	});

	it("matches words in scripts without spaces as substrings", () => {
		const { screen, press, selected } = mount({
			entries: [
				entry("u1", null, userMessage("first prompt")),
				entry("u2", "u1", userMessage("打开文件后输出你好世界")),
				entry("u3", "u2", userMessage("third prompt")),
			],
		});
		press("f", ..."你好");
		expect(screen()).toContain("1/1");
		press(ENTER);
		expect(selected).toEqual(["u2"]);
	});

	it("Esc leaves the filter with the match kept instead of closing the selector", () => {
		let cancelled = false;
		const { screen, press, selected } = mount({
			onCancel: () => {
				cancelled = true;
			},
		});
		press("f", ..."first", "\x1b");
		expect(cancelled).toBe(false);
		// Full transcript is back; the filtered selection survives.
		expect(screen()).toContain("second prompt");
		press(ENTER);
		expect(selected).toEqual(["u1"]);
	});

	describe("past the startup tail", () => {
		it("steps into earlier history without splitting the cutoff tool exchange", () => {
			const entries = longEntriesWithBoundaryTool();
			const { selector, selected, screen } = mount({ entries });
			// The tail skips the cut-off tool result and starts at u40 (599 targets): the 599th step
			// loads the earlier history and the 600th reaches u39.
			for (let index = 0; index < 600; index++) selector.handleInput(UP);
			selector.handleInput(ENTER);
			// Left steps to the previous user turn.
			selector.handleInput(LEFT);
			selector.render(120);
			selector.handleInput(ENTER);
			// The cutoff turn keeps its folded tool result after the reload.
			selector.handleInput(DOWN);
			selector.handleInput(DOWN);
			expect(screen()).toContain("file.txt");
			selector.handleInput(ENTER);
			for (let index = entries.length; index > 0; index--) selector.handleInput(UP);
			selector.handleInput(ENTER);

			expect(selected).toEqual(["u39", "u38", "t39", "u0"]);
		});

		it("filters the whole branch, not just the startup tail", () => {
			const { press, selected } = mount({ entries: longEntriesWithBoundaryTool() });
			press("f", "prompt 0", ENTER);
			expect(selected).toEqual(["u0"]);
		});

		it("keeps the startup tail while the filter has no query, and steps above it into the earlier history", () => {
			const { selector, press, screen, selected } = mount({ entries: longEntriesWithBoundaryTool() });
			press("f");
			// Opening the filter replays nothing more: it counts the tail's 599 turns, not the branch's 640.
			expect(screen()).toContain("599/599");
			// The 599th step loads the earlier history and lands on the exchange above the tail.
			for (let index = 0; index < 599; index++) selector.handleInput(UP);
			selector.handleInput(ENTER);
			expect(selected).toEqual(["t39"]);
		});

		it("opens a tail of `!` commands on the newest reply above it", () => {
			// The terminal look draws prompts and replies only: a tail of 600 commands once opened on
			// `1/0`, with nothing for Enter to rewind to.
			const entries = [
				entry("u0", null, userMessage("first prompt")),
				entry("a0", "u0", assistantWithBashCall("call-0")),
				entry("t0", "a0", bashResult("call-0")),
			];
			for (let index = 0; index < 700; index++)
				entries.push(entry(`b${index}`, entries.at(-1)!.id, bashExecution(index)));
			const { press, screen, selected } = mount({ entries });
			expect(screen()).toContain("1/1");
			expect(screen()).toContain("earlier turns");
			press(ENTER, UP, ENTER);
			expect(selected).toEqual(["t0", "u0"]);
		});

		it("keeps the selected sibling entry and main anchor when `a` loads earlier history", () => {
			const { press, selected } = mount({
				entries: longEntriesWithBoundaryTool(),
				siblingPaths: entryId =>
					entryId === "u638"
						? [
								{
									rootId: "b0",
									entries: [
										entry("b0", "u637", userMessage("alternate start")),
										entry("b1", "b0", userMessage("alternate continuation")),
									],
								},
							]
						: [],
			});
			press(RIGHT, DOWN, "a", ENTER, LEFT, ENTER);
			expect(selected).toEqual(["b1", "u638"]);
		});
	});
});
