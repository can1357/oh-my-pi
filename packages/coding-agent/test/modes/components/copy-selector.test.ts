/**
 * Contract tests for the transcript-based `/copy` picker: Enter copies the
 * outlined turn's text, Tab descends into its inner blocks (fenced code,
 * commands, tool output) and Enter copies the outlined block verbatim,
 * Left/Esc ascend before Esc cancels, turns without prose fall back to
 * their blocks, Left/Right jump between user turns, and `f` filters.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	getKeybindings,
	KeybindingsManager,
	setKeybindings,
} from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CopyPickSource } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/copy-selector";
import { ColdStore } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { CopySelector } from "../../../src/ui/overlays/pickers/copy-selector";
import { TurnViews } from "../../../src/ui/overlays/pickers/transcript-turns";
import { mountOverlay } from "../../helpers/overlay-terminal";
import { nodeText } from "../../helpers/transcript-text";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const CODE = "const answer = 42;\nconsole.log(answer);";
const LINK = "https://github.com/can1357/oh-my-pi/pull/10503";
const LINK_LABEL = "link · the PR";
const ASSISTANT_TEXT = `Here is the fix:\n\`\`\`ts\n${CODE}\n\`\`\`\nDone. See [the PR](${LINK}).`;

const entry = (id: string, parentId: string | null, message: AgentMessage): SessionMessageEntry => ({
	type: "message",
	id,
	parentId,
	timestamp: "2024-01-01T00:00:00Z",
	message,
});

const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") =>
	assistantMessage(content, { stopReason, timestamp: 2 });

type Content = AssistantMessage["content"][number];
const text = (value: string): Content => ({ type: "text", text: value });
const call = (id: string, name: string, args: Record<string, unknown>): Content => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const result = (toolCallId: string, toolName: string, value: string) =>
	({
		role: "toolResult",
		toolCallId,
		toolName,
		content: [text(value)],
		isError: false,
		timestamp: 3,
	}) as AgentMessage;

/** One turn: `user` prompt → an assistant message of `content` → a result per `[callId, tool, text]`. */
function turn(prompt: string, content: Content[], results: [string, string, string][]): SessionMessageEntry[] {
	return [
		entry("u", null, { role: "user", content: prompt, timestamp: 1 }),
		entry("a", "u", reply(content, results.length > 0 ? "toolUse" : "stop")),
		...results.map(([id, tool, value]) => entry(`t-${id}`, "a", result(id, tool, value))),
	];
}

const bashTurn = (assistant: Content[] = [text(ASSISTANT_TEXT)]) =>
	turn(
		"fix the logging",
		[...assistant, call("call-1", "bash", { command: "bun test" })],
		[["call-1", "bash", "12 pass"]],
	);

type Pick = { content: string; label: string };

/** Mount the picker over `entries`, press `keys`, and return what it picked, opened and cancelled. */
function pickWith(
	entries: SessionMessageEntry[],
	keys: string[],
	options: { open?: boolean; onCancel?: () => void } = {},
) {
	const picks: Pick[] = [];
	const sources: CopyPickSource[] = [];
	const opens: Pick[] = [];
	const term = mountOverlay(
		() =>
			CopySelector({
				entries,
				onPick: (content, label, source) => {
					picks.push({ content, label });
					sources.push(source);
				},
				onOpen: options.open ? (href, label) => opens.push({ content: href, label }) : undefined,
				onCancel: options.onCancel ?? (() => {}),
			}),
		{ columns: 100, rows: 40 },
	);
	try {
		for (const key of keys) term.press(key);
	} finally {
		term.dispose();
	}
	return { picks, sources, opens };
}

/** `count` user turns, oldest first, chained by parent id. */
const promptChain = (count: number) =>
	Array.from({ length: count }, (_, i) =>
		entry(`u${i}`, i === 0 ? null : `u${i - 1}`, { role: "user", content: `prompt ${i}`, timestamp: i }),
	);

/**
 * One prompt, then 700 bash calls with their results: a final turn far longer than the replay cap.
 * `answer` closes the run with a reply, which moves the replay cap's cut onto a tool result.
 */
function longFinalTurn(answer?: string): SessionMessageEntry[] {
	const entries = [entry("u1", null, { role: "user", content: "run the sweep", timestamp: 1 })];
	for (let i = 0; i < 700; i++) {
		entries.push(
			entry(`a${i}`, entries.at(-1)!.id, reply([call(`call-${i}`, "bash", { command: `step ${i}` })], "toolUse")),
		);
		entries.push(entry(`t${i}`, entries.at(-1)!.id, result(`call-${i}`, "bash", `output ${i}`)));
	}
	if (answer) entries.push(entry("answer", entries.at(-1)!.id, reply([text(answer)])));
	return entries;
}

/** The picker over `entries` painted statically at 100 columns. */
function paintPicker(entries: SessionMessageEntry[], symbolPreset?: "ascii" | "unicode"): string {
	return createRoot(dispose => {
		try {
			const picker = CopySelector({ entries, onPick() {}, onCancel() {} });
			if (!isUiNode(picker)) throw new Error("expected one picker node");
			return paintNode(staticEnvironment(loadThemeSync("dark", { symbolPreset })), picker, 100).rows.join("\n");
		} finally {
			dispose();
		}
	});
}

describe("copy selector", () => {
	const previousKeybindings = getKeybindings();
	beforeEach(async () => {
		await Settings.init({ inMemory: true, cwd: process.cwd() });
	});
	afterEach(() => {
		resetSettingsForTest();
		setKeybindings(previousKeybindings);
	});

	it("paints and copies stowed prompts, commands and output without loading them into the journal", () => {
		const prompt = "run this check ".repeat(180);
		const prose = "Checking the output. ".repeat(120);
		const output = "one line of output\n".repeat(180).trim();
		const entries = turn(
			prompt,
			[text(prose), call("call", "bash", { command: "bun test" })],
			[["call", "bash", output]],
		);
		const store = ColdStore.open(os.tmpdir())!;
		const result = entries[2]!.message;
		Object.assign(result, { details: { exitCode: 0, output } });
		store.stow(result, "details");
		for (const { message } of entries) store.stow(message, "content");

		expect(paintPicker(entries, "unicode")).toContain("⇥ blocks");
		const { picks, sources } = pickWith(entries, ["enter", "tab", "enter", "down", "enter", "left", "up", "enter"]);
		expect(picks).toEqual([
			{ content: prose.trim(), label: "assistant message" },
			{ content: "bun test", label: "bash command" },
			{ content: output, label: "bash result" },
			{ content: prompt, label: "user message" },
		]);
		expect(sources[2]!.entry).toBe(entries[2]!);
		for (const { message } of entries) expect(Object.getOwnPropertyDescriptor(message, "content")?.get).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(result, "details")?.get).toBeDefined();
	});

	it("shares the selected stowed reply across block extraction and repeated copies", () => {
		const prose = ASSISTANT_TEXT.repeat(30);
		const assistant = reply([text(prose)]);
		const source = entry("a", null, assistant);
		const store = ColdStore.open(os.tmpdir())!;
		store.stow(assistant, "content");
		const load = Object.getOwnPropertyDescriptor(assistant, "content")!.get!;
		const read = vi.fn(() => load.call(assistant));
		Object.defineProperty(assistant, "content", { get: read });
		const picks: string[] = [];
		const term = mountOverlay(() =>
			CopySelector({
				entries: [source, entry("b", "a", reply([text("Next turn")]))],
				onPick(content, _label, pick) {
					expect(pick.entry).toBe(source);
					picks.push(content);
				},
				onCancel() {},
			}),
		);
		try {
			// Exclude the initial timeline scan and transcript paint. Measure selecting this turn.
			read.mockClear();
			for (const key of ["up", "enter", "enter", "tab", "enter"]) term.press(key);
			expect(picks).toEqual([prose, prose, CODE]);
			expect(read).toHaveBeenCalledTimes(1);
		} finally {
			term.dispose();
		}
	});

	it("loads a stowed eval call once for the tool card and the reply painted after its result", () => {
		const code = "print(42)\n".repeat(250);
		const assistant = reply([text("Checking totals."), call("eval", "eval", { language: "py", code })], "toolUse");
		const output = result("eval", "eval", `${"42\n".repeat(750)}all done`);
		const store = ColdStore.open(os.tmpdir())!;
		store.stow(assistant, "content");
		store.stow(output, "content");
		const load = Object.getOwnPropertyDescriptor(assistant, "content")!.get!;
		const read = vi.fn(() => load.call(assistant));
		Object.defineProperty(assistant, "content", { get: read });

		const painted = createRoot(dispose => {
			try {
				const blocks = new TurnViews().blocks("a", [assistant, output]);
				return blocks.map(block => nodeText(block)).join("\n");
			} finally {
				dispose();
			}
		});
		expect(painted).toContain("Checking totals.");
		expect(painted).toContain("all done");
		expect(read).toHaveBeenCalledTimes(1);
		expect(Object.getOwnPropertyDescriptor(assistant, "content")?.get).toBe(read);
		expect(Object.getOwnPropertyDescriptor(output, "content")?.get).toBeDefined();
	});

	it("keeps a result stowed when compaction stows it after the picker painted it", () => {
		const assistant = reply([text("Running."), call("bash", "bash", { command: "bun test" })], "toolUse");
		const output = result("bash", "bash", `${"one line of output\n".repeat(180)}all done`);
		Object.assign(output, { details: { exitCode: 0, output: "one line of output\n".repeat(180) } });
		const views = new TurnViews();
		createRoot(dispose => {
			try {
				views.blocks("a", [assistant, output]);
				const store = ColdStore.open(os.tmpdir())!;
				store.stow(output, "content");
				store.stow(output, "details");
				views.toggleExpanded();
				const painted = views
					.blocks("a", [assistant, output])
					.map(block => nodeText(block))
					.join("\n");
				expect(painted).toContain("all done");
			} finally {
				dispose();
			}
		});
		expect(Object.getOwnPropertyDescriptor(output, "content")?.get).toBeDefined();
		expect(Object.getOwnPropertyDescriptor(output, "details")?.get).toBeDefined();
	});

	it("paints the bound expand key in the painter's symbol preset", () => {
		setKeybindings(KeybindingsManager.inMemory({ "app.tools.expand": "up" }));
		expect(paintPicker(bashTurn(), "ascii")).toContain("Up expand");
		expect(paintPicker(bashTurn(), "unicode")).toContain("↑ expand");
	});

	it("keeps whole-turn picks exact and ties them to the native transcript entries", () => {
		const entries = bashTurn();
		const { picks, sources } = pickWith(entries, ["enter", "up", "enter"]);
		expect(picks).toEqual([
			{ content: ASSISTANT_TEXT, label: "assistant message" },
			{ content: "fix the logging", label: "user message" },
		]);
		expect(sources).toEqual([{ entry: entries[1] }, { entry: entries[0] }]);
	});

	it("lists no row for an assistant turn with nothing to copy, such as a cancelled reply with only thinking", () => {
		const prompt = "refactor the parser";
		const entries = [
			...bashTurn(),
			entry("u2", "t-call-1", { role: "user", content: prompt, timestamp: 4 }),
			entry("a2", "u2", reply([{ type: "thinking", thinking: "let me look at the parser first" }], "aborted")),
		];
		const { picks } = pickWith(entries, ["enter", "up", "enter"]);
		expect(picks).toEqual([
			{ content: prompt, label: "user message" },
			{ content: ASSISTANT_TEXT, label: "assistant message" },
		]);
	});

	it("lists no row for a hidden context message, such as the reminder a resume adds", () => {
		const hidden = { role: "custom", customType: "reminder", content: "<system-reminder>", timestamp: 4 } as const;
		const entries = [...bashTurn(), entry("c", "t-call-1", { ...hidden, display: false })];
		expect(pickWith(entries, ["enter"]).picks).toEqual([{ content: ASSISTANT_TEXT, label: "assistant message" }]);
		const shown = [...bashTurn(), entry("c", "t-call-1", { ...hidden, display: true })];
		expect(pickWith(shown, ["enter"]).picks).toEqual([{ content: "<system-reminder>", label: "message" }]);
	});

	it("keeps block content and metadata exact while retaining each block's source entry", () => {
		const quote = "quoted first line\nquoted second line";
		const entries = bashTurn([text(`${ASSISTANT_TEXT}\n> ${quote.replace("\n", "\n> ")}`)]);
		const [, assistant, toolResult] = entries;
		const { picks, sources } = pickWith(entries, ["tab", ...Array(4).fill(["enter", "down"]).flat(), "enter"]);
		const blocks = [
			{ content: CODE, label: "ts code", entry: assistant, language: "ts", kind: "code" },
			{ content: quote, label: "quote", entry: assistant, kind: "quote" },
			{ content: LINK, label: LINK_LABEL, entry: assistant, href: LINK },
			{ content: "bun test", label: "bash command", entry: assistant, language: "bash", kind: "command" },
			{ content: "12 pass", label: "bash result", entry: toolResult },
		];
		expect(picks).toEqual(blocks.map(({ content, label }) => ({ content, label })));
		const received: unknown[] = sources;
		expect(received).toEqual(blocks.map(block => ({ entry: block.entry, block })));
	});

	it("folds grouped reads into the assistant turn so Enter copies the yield", () => {
		const yieldText = "The write landed; here is the yield.";
		const entries = turn(
			"write then read",
			[
				text(yieldText),
				call("write-1", "write", { path: "/tmp/out.ts", content: "export const x = 1;\n" }),
				call("read-a", "read", { path: "/tmp/a.ts" }),
				call("read-b", "read", { path: "/tmp/b.ts" }),
			],
			[
				["write-1", "write", "Wrote /tmp/out.ts"],
				["read-a", "read", "export const a = 1;"],
				["read-b", "read", "export const b = 2;"],
			],
		);
		expect(pickWith(entries, ["enter"]).picks).toEqual([{ content: yieldText, label: "assistant message" }]);
	});

	it.each([
		[
			"assistant text blocks around a call concatenated verbatim",
			turn("fix", [text("hello "), call("call-1", "bash", { command: "bun test" }), text("world")], []),
			"hello world",
		],
	])("copies %s", (_, entries, expected) => {
		expect(pickWith(entries, ["enter"]).picks).toEqual([{ content: expected, label: "assistant message" }]);
	});

	it("lists the turn's links as blocks after code; Enter copies the URL, o opens it", () => {
		// Blocks: ts code, link, bash command, bash result; o on a non-link block is ignored.
		const { picks, opens } = pickWith(bashTurn(), ["tab", "down", "enter", "o", "down", "o"], { open: true });
		expect(picks).toEqual([{ content: LINK, label: LINK_LABEL }]);
		expect(opens).toEqual([{ content: LINK, label: LINK_LABEL }]);
		expect(pickWith(bashTurn(), ["tab", "down", "o"]).picks).toEqual([]);
	});

	it("Esc ascends from the block view before it cancels the picker", () => {
		const onCancel = vi.fn();
		// Post-ascend Enter copies the whole turn again; the second Esc cancels.
		const { picks } = pickWith(bashTurn(), ["tab", "escape", "enter", "escape"], { onCancel });
		expect(picks).toEqual([{ content: ASSISTANT_TEXT, label: "assistant message" }]);
		expect(onCancel).toHaveBeenCalledTimes(1);
		onCancel.mockClear();
		pickWith(bashTurn(), ["tab", "escape"], { onCancel });
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("Left and Right jump between user turns, skipping replies", () => {
		const entries = [
			...bashTurn(),
			entry("u2", "t-call-1", { role: "user", content: "second prompt", timestamp: 4 }),
			entry("a2", "u2", reply([text("second reply")])),
		];
		const { picks } = pickWith(entries, ["left", "enter", "left", "enter", "right", "enter"]);
		expect(picks.map(pick => pick.content)).toEqual(["second prompt", "fix the logging", "second prompt"]);
	});

	it("filters the whole session, picks only matches, and Esc shows all before it cancels", () => {
		const onCancel = vi.fn();
		const seven = ["f", ..."prompt", "space", "7"];
		// Prompt 7 lies far above the replayed tail; whole words keep 70 and 897 out.
		expect(pickWith(promptChain(900), [...seven, "up", "enter"], { onCancel }).picks).toEqual([
			{ content: "prompt 7", label: "user message" },
		]);
		// No match picks nothing; Esc closes the filter with the outline where it was.
		const { picks } = pickWith(promptChain(3), ["f", ..."zebra", "enter", "tab", "escape", "enter"], { onCancel });
		expect(picks).toEqual([{ content: "prompt 2", label: "user message" }]);
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("rests on the match nearest where typing began, not where a half-typed word led", () => {
		const entries = ["target old", "targ", "target new", "latest"].map((content, i) =>
			entry(`u${i}`, i === 0 ? null : `u${i - 1}`, { role: "user", content, timestamp: i }),
		);
		const picked = (keys: string[]) => pickWith(entries, keys).picks.map(pick => pick.content);
		expect(picked(["f", ..."target", "enter"])).toEqual(["target new"]);
		// A step moves on: what is typed next rests from the turn stepped to.
		expect(picked(["f", ..."target", "up", "space", "enter"])).toEqual(["target old"]);
	});

	it("types the picker's own letter keys into an open filter", () => {
		const entries = [
			entry("u1", null, { role: "user", content: "bake a loaf", timestamp: 1 }),
			entry("u2", "u1", { role: "user", content: "something else", timestamp: 2 }),
		];
		// Were `o`, `a` or `f` to act instead, the query would match no turn.
		expect(pickWith(entries, ["f", ..."loaf", "enter"]).picks.map(pick => pick.content)).toEqual(["bake a loaf"]);
	});

	it.each([
		["tui.select.cancel", 1],
		["app.tools.expand", 0],
	] as const)("Tab bound to %s keeps that action instead of opening blocks", (action, cancels) => {
		setKeybindings(KeybindingsManager.inMemory({ [action]: "tab" }));
		const onCancel = vi.fn();
		const { picks } = pickWith(bashTurn(), ["tab", "enter"], { onCancel });
		expect(picks.map(pick => pick.content)).toEqual([ASSISTANT_TEXT]);
		expect(onCancel).toHaveBeenCalledTimes(cancels);
	});

	it("steps only matching turns and descends into a match's blocks, returning to the filter", () => {
		const entries = [
			...bashTurn(),
			entry("u2", "t-call-1", { role: "user", content: "unrelated", timestamp: 4 }),
			entry("a2", "u2", reply([text("also logging")])),
		];
		// "bun" is only in the first reply's command.
		const { picks } = pickWith(entries, ["f", ..."bun", "tab", "enter", "escape", "enter"]);
		expect(picks.map(pick => pick.content)).toEqual([CODE, ASSISTANT_TEXT]);
		const stepped = pickWith(entries, ["f", ..."logging", "up", "enter"]);
		expect(stepped.picks.map(pick => pick.content)).toEqual(["fix the logging"]);
	});

	it.each([
		// The reload must keep the outlined turn, not fall back to the last target of the fuller transcript.
		["`a` loads the earlier turns, keeping the outlined one", ["up", "up", "a", "enter"], "prompt 897"],
		["Up steps past the oldest replayed turn", [...Array(900).fill("up"), "enter"], "prompt 0"],
	])("replays only the recent tail of a long branch until %s", (_, keys, expected) => {
		expect(pickWith(promptChain(900), keys).picks).toEqual([{ content: expected, label: "user message" }]);
	});

	it("keeps a copyable target when the final turn is longer than the replay cap", () => {
		// The tail opens on a call inside the run, so the newest call still copies with its output.
		const { picks } = pickWith(longFinalTurn(), ["enter"]);
		expect(picks).toHaveLength(1);
		expect(picks[0]!.content).toContain("output 699");
	});

	it("opens a final turn longer than the replay cap on its recent calls, not the whole branch", () => {
		// The cut lands on a tool result whose call is cut off: the tail starts at the next call
		// (a blind cut would list the orphan result as a 301st turn).
		const screen = paintPicker(longFinalTurn("swept"));
		expect(screen).toContain("300/300");
		expect(screen).toContain("a earlier turns");
	});
});
