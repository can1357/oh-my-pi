import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type Signal, signal } from "@oh-my-pi/pi-tui";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/messages";
import { AssistantMessageBlock } from "../../../src/ui/transcript/messages/assistant-message";
import { assistantMessage } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});
afterEach(() => resetSettingsForTest());

const DARK = loadThemeSync("dark");
type Content = AssistantMessage["content"];
const msg = (content: Content, extra: Partial<AssistantMessage> = {}) =>
	assistantMessage(content, { model: "m", ...extra });

interface Flags {
	hideThinking?: boolean;
	transient?: boolean;
}

interface Block {
	term: TestTerminal;
	message: Signal<AssistantMessage | undefined>;
	transient: Signal<boolean>;
	hideThinking: Signal<boolean>;
	/** Paint and return the rows, escapes kept. */
	rows(): string;
	plain(): string;
}

/** An assistant block on a terminal, its reply and display flags movable. */
function block(flags: Flags = {}): Block {
	const message = signal<AssistantMessage | undefined>(undefined);
	const transient = signal(flags.transient ?? false);
	const hideThinking = signal(flags.hideThinking ?? false);
	const term = createTestTerminal(
		() => ({ main: AssistantMessageBlock({ model: { message, transient, hideThinking } }) }),
		{ columns: 100, rows: 80, theme: DARK },
	);
	const rows = () => {
		term.render();
		return term.rows().join("\n");
	};
	return { term, message, transient, hideThinking, rows, plain: () => Bun.stripANSI(rows()) };
}

/** `m` drawn by a brand-new block. */
function freshRender(m: AssistantMessage, flags: Flags = {}): string {
	const fresh = block(flags);
	try {
		fresh.message.set(m);
		return fresh.rows();
	} finally {
		fresh.term.dispose();
	}
}

/** Feed `steps` to one block, expecting each paint to equal a fresh block's; then run `after` on it. */
function expectFollowsFresh(steps: AssistantMessage[], flags: Flags = {}, after?: (live: Block) => void) {
	const live = block(flags);
	try {
		for (const step of steps) {
			live.message.set(step);
			expect(live.rows()).toBe(freshRender(step, flags));
		}
		after?.(live);
	} finally {
		live.term.dispose();
	}
}

const thought = (thinking: string) => ({ type: "thinking", thinking }) as const;
const said = (text: string) => ({ type: "text", text }) as const;

// Contract: a block that follows a streaming reply through every update MUST draw
// exactly what a fresh block draws for the same reply — at every step. If they
// ever diverge, the live transcript silently shows something the reply is not.
describe("assistant message block across streaming updates", () => {
	const thinking = "Reasoning about the **problem** with `code` and a list:\n- a\n- b";
	const growing = [
		"He",
		"Hello, ",
		"Hello, world.",
		"Hello, world.\n\n## Heading\n\nSome `inline` and **bold** text.",
		"Hello, world.\n\n## Heading\n\nSome `inline` and **bold** text.\n\n```ts\nconst x = 1;\n```",
	];
	it.each([
		["a growing thinking + text stream", growing.map(text => msg([thought(thinking), said(text)]))],
		[
			// A redactedThinking block appears at index 0, pushing thinking->1, text->2.
			"a redactedThinking block shifting indices",
			[
				msg([thought("step one details here"), said("answer one")]),
				msg([{ type: "redactedThinking", data: "opaque-blob" }, thought("step two"), said("answer two is longer")]),
			],
		],
		[
			"an error trailer appearing after streamed text",
			[
				msg([said("partial answer in progress")]),
				msg([said("partial answer in progress")], { stopReason: "error", errorMessage: "upstream 502" }),
			],
		],
		[
			"an empty trailing block gaining content",
			[msg([thought("thinking out loud"), said("")]), msg([thought("thinking out loud"), said("now an answer")])],
		],
	])("matches a fresh render across %s", (_, steps) => expectFollowsFresh(steps));

	it("matches a cold paint at recorded reveal frames with completed thinking and prose siblings", () => {
		// Text and frame boundaries captured from an actual terminal stream.
		const source = [
			"The Unix shell began as a pragmatic answer to a narrow problem: how to let a user talk to a machine that ran one program at a time.",
			'In the earliest days at Bell Labs, the "shell" was the Thompson shell, written by Ken Thompson for the PDP-7 and later distributed with Version 6 and Version 7 Unix.',
			"It was a small program that read a line, split it into a command and arguments, and executed it.",
			"It had redirection with `<` and `>`, pipes, and a few built-ins like `cd`.",
		].join(" ");
		const frames = [20, 73, 119, 169, 213, 250, 294, 332, 376, 413, 458].map(end =>
			msg([
				thought("A completed **thinking** block."),
				said("An earlier `prose` block."),
				said(source.slice(0, end)),
			]),
		);
		expectFollowsFresh(frames, { transient: true }, live => {
			live.transient.set(false);
			expect(live.rows()).toBe(freshRender(live.message()!));
		});
	});

	it("matches fresh live output across hidden thinking emptiness transitions and reveal", () => {
		// A comment is raw-nonempty but display-empty; whitespace is canonically empty.
		// Neither transition may leave the live pulse missing or stale.
		const steps = ["", "<!-- -->", " \n", "Latest canonical reasoning"].map(t =>
			msg([said("Visible answer"), thought(t)]),
		);
		expectFollowsFresh(steps, { hideThinking: true, transient: true }, live => {
			live.hideThinking.set(false);
			expect(live.plain()).toContain("Latest canonical reasoning");
			expect(live.plain()).toContain("Visible answer");
		});
	});

	it("repairs Gemini's lone closing fence when the streamed turn becomes final", () => {
		const text = `=== PACED IP ROTATION SOAK RESULTS ===
Average Latency: 1,240 ms
\`\`\`

---

### Production Deployment Status

| Workload | Pod Status |
| :--- | :--- |
| google-scraper | **1/1 Running** |`;
		const live = block({ transient: true });
		try {
			live.message.set(msg([said(text)]));
			expect(live.plain()).toContain("| :--- | :--- |");
			live.transient.set(false);
			const finalized = live.plain();
			expect(finalized).not.toContain("| :--- | :--- |");
			expect(finalized).toContain("google-scraper");
			expect(finalized).toContain("1/1 Running");
		} finally {
			live.term.dispose();
		}
	});

	it("does not render dot-only reasoning placeholders", () => {
		const content: Content = [
			{ type: "thinking", thinking: ". . .", thinkingSignature: "reasoning_content" },
			said("answer"),
		];
		const rendered = Bun.stripANSI(freshRender(msg(content)));
		expect(rendered).toContain("answer");
		expect(rendered).not.toContain(". . .");
	});

	it("does not re-format an already-display thinking block (rawThinking set)", () => {
		// A display message's `thinking` is already formatted (the original under `rawThinking`):
		// the fenced content must not be stripped a second time.
		const content = [
			{ type: "thinking", thinking: "Visible\n```\nkeep me\n```", rawThinking: "raw" },
		] as unknown as Content;
		expect(Bun.stripANSI(freshRender(msg(content)))).toContain("keep me");
	});
});
