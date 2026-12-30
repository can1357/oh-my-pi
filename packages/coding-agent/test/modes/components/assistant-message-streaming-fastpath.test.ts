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
	reduceMotion?: boolean;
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
		{ columns: 100, rows: 80, theme: DARK, reduceMotion: () => flags.reduceMotion ?? false },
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

describe("headline-only thinking in a terminal", () => {
	/** The words painted bold, in order. */
	const bold = (live: Block) =>
		[...live.rows().matchAll(/\x1b\[1m(.*?)\x1b\[(?:22|0)?m/g)].map(([, run]) => Bun.stripANSI(run!)).filter(Boolean);
	/** The painted text rows, trimmed, blank ones kept between them. */
	const lines = (live: Block) =>
		live
			.plain()
			.trim()
			.split("\n")
			.map(row => row.trim());

	it("runs the headlines of adjacent items together as one paragraph", () => {
		const live = block();
		try {
			live.message.set(
				msg([
					thought("**Locating v1.0.7 support**\n\n**Reviewing QUIC semantics.**\n\n<!-- -->"),
					thought("**Checking `ReadHandshake` states**"),
					said("Answer"),
				]),
			);
			expect(lines(live)).toEqual([
				"Locating v1.0.7 support... Reviewing QUIC semantics... Checking ReadHandshake states...",
				"",
				"Answer",
			]);
		} finally {
			live.term.dispose();
		}
	});

	it.each([
		["the answer starts", said("Answer")],
		["a tool call arrives", { type: "toolCall", id: "call_1", name: "read", arguments: {} } as const],
	])("keeps only the current headline bold, dots included, until %s", (_, next) => {
		const live = block({ transient: true });
		const thoughts = [thought("**Reading files**\n\n**Checking `lease` tests**"), thought("**Fixing locks**")];
		try {
			live.message.set(msg(thoughts));
			live.rows();
			live.term.tick(740);
			expect(lines(live)).toEqual(["Reading files... Checking lease tests... Fixing locks."]);
			expect(bold(live).join("")).toBe("Fixing locks.");
			live.message.set(msg([...thoughts, next]));
			expect(lines(live)[0]).toBe("Reading files... Checking lease tests... Fixing locks...");
			expect(bold(live)).toEqual([]);
		} finally {
			live.term.dispose();
		}
	});

	it.each(["1. Reading files", "# Heading fix", "- Dashes", "> Quotes", "<div> layout", "2) Second"])(
		"does not read a settled headline as a Markdown block: %s",
		title => {
			const live = block();
			try {
				live.message.set(msg([thought(`**${title}**\n\n**Checking tests**`)]));
				expect(lines(live)).toEqual([`${title}... Checking tests...`]);
			} finally {
				live.term.dispose();
			}
		},
	);

	it.each([
		["a body under its title", "**Weighing options**\n\nThe cache is cold.", "The cache is cold."],
		["a sentence opening in bold", "**Note** that the cache is cold.", "Note that the cache is cold."],
		["a bold list", "**First**\n- item", "- item"],
	])("keeps %s as written, apart from its neighbours' headlines", (_, thinking, body) => {
		const live = block();
		try {
			live.message.set(msg([thought("**Reading files**"), thought(thinking)]));
			const rows = lines(live);
			expect(rows.slice(0, 2)).toEqual(["Reading files...", ""]);
			expect(rows.at(-1)).toBe(body);
			expect(rows.slice(1).join("\n")).not.toContain("...");
		} finally {
			live.term.dispose();
		}
	});

	it("types each title in place at every cut, then splits off a title whose body arrives", () => {
		const live = block({ transient: true });
		const second = "**Checking tests**";
		try {
			for (let end = 1; end <= second.length; end++) {
				live.message.set(msg([thought("**Reading files**"), thought(second.slice(0, end))]));
				const typed = second.slice(2, end).replace(/\*+$/, "").trim();
				expect(lines(live)).toEqual([typed ? `Reading files... ${typed}` : "Reading files"]);
			}
			live.message.set(msg([thought("**Reading files**"), thought(`${second}\n\nThey fail.`)]));
			expect(lines(live)).toEqual(["Reading files...", "", "Checking tests", "", "They fail."]);
		} finally {
			live.term.dispose();
		}
	});

	it("does not take a title for a headline while its received body waits to be revealed", () => {
		const live = block({ transient: true });
		const revealing = { ...thought("**Checking tests**"), rawThinking: "**Checking tests**\n\nThey fail." };
		try {
			live.message.set(msg([thought("**Reading files**"), revealing]));
			expect(lines(live)).toEqual(["Reading files...", "", "Checking tests"]);
		} finally {
			live.term.dispose();
		}
	});

	it("paces the idle dots by the measured time between titles and settles on the ellipsis", () => {
		const live = block({ transient: true });
		const show = (...titles: string[]) => {
			live.message.set(msg([thought(titles.map(title => `**${title}**`).join("\n\n"))]));
			return lines(live)[0];
		};
		const after = (ms: number) => {
			live.term.tick(ms);
			return lines(live)[0];
		};
		try {
			// Nothing measured yet: a third of 2.2s per step.
			expect(show("One")).toBe("One");
			expect([after(740), after(740), after(740), after(740)]).toEqual(["One.", "One..", "One...", "One."]);
			// 3040ms after the first: the mean becomes 2620ms, so the first dot waits for 874ms.
			after(80);
			expect(show("One", "Two")).toBe("One... Two");
			expect([after(860), after(20)]).toEqual(["One... Two", "One... Two."]);
			live.transient.set(false);
			expect(lines(live)[0]).toBe("One... Two...");
		} finally {
			live.term.dispose();
		}
	});

	it("keeps the current headline's words on their rows while its dots cycle at the edge", () => {
		// Around these widths "lock" fits its row with fewer dots than three.
		for (let columns = 26; columns <= 36; columns++) {
			const live = block({ transient: true });
			try {
				live.term.resize(columns, 20);
				live.message.set(msg([thought("**Reading files**\n\n**Fixing lock**")]));
				const layouts = new Set<string>();
				for (let beat = 0; beat < 4; beat++) {
					layouts.add(lines(live).join("\n").replace(/\.+$/, ""));
					live.term.tick(740);
				}
				expect([columns, layouts.size]).toEqual([columns, 1]);
			} finally {
				live.term.dispose();
			}
		}
	});

	it("draws a still ellipsis under reduced motion", () => {
		const live = block({ transient: true, reduceMotion: true });
		try {
			live.message.set(msg([thought("**Reading files**")]));
			expect(lines(live)).toEqual(["Reading files..."]);
			live.term.tick(900);
			expect(lines(live)).toEqual(["Reading files..."]);
		} finally {
			live.term.dispose();
		}
	});
});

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
