import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type BashToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/bash";
import { SearchMentalModelsTool } from "@oh-my-pi/pi-coding-agent/tools/memory-search-mental-models";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { printRows } from "../../src/ui/print-rows";
import { ToolBlock } from "../../src/ui/transcript/tool-block";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { type ToolTextInput, toolCall } from "../helpers/tool-text";

/** Escape sequences a stored model or a failing server could use to repaint, retitle or rewrite the terminal. */
const CLEAR_SCREEN = "\x1b[2J";
const HYPERLINK = "\x1b]8;;http://evil.test\x07";
const BACKGROUND = "\x1b[48;5;196m";
const HOSTILE_NAME = `Pref${CLEAR_SCREEN}${HYPERLINK}erences`;
const HOSTILE_ID = "mm-1\r\n9. [1.00] Forged (mm-9)";
const HOSTILE_SNIPPET = `Prefers ${BACKGROUND}Bun\x1b[0m\rOVERWRITE\x07\nSecond line`;
const HOSTILE_QUERY = `bun${CLEAR_SCREEN}`;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/;

/** A transcript card's rows (escapes kept) and its native tree as JSON. */
interface DrawnCard {
	rows: string;
	native: string;
}

function card(input: ToolTextInput): DrawnCard {
	const call = toolCall({ expanded: true, ...input });
	const rows = printRows(() => ToolBlock({ call }), 120).join("\n");
	const native = createRoot(dispose => {
		const node = ToolBlock({ call });
		if (!isUiNode(node)) throw new Error("expected one tool node");
		const tree = JSON.stringify(describeTree(node, corpusEnvironment("dark"), 120));
		dispose();
		return tree;
	});
	return { rows, native };
}

/** Asserts that none of the hostile payloads reached `output` as a live sequence or control character. */
function expectNoHostileOutput(output: string): void {
	for (const payload of [CLEAR_SCREEN, "\x1b]8;;http://evil.test", BACKGROUND, "\x07", "\r"]) {
		expect(output).not.toContain(payload);
		expect(output).not.toContain(JSON.stringify(payload).slice(1, -1));
	}
}

const textOf = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) => result.content[0]?.text ?? "";

let state: HindsightSessionState | undefined;

function searchTool(): SearchMentalModelsTool {
	const session = {
		cwd: "/tmp",
		hasUI: false,
		settings: Settings.isolated({ "memory.backend": "hindsight", "hindsight.apiUrl": "http://localhost:8888" }),
		getHindsightSessionState: () => state,
	} as unknown as ToolSession;
	return SearchMentalModelsTool.createIf(session)!;
}

beforeEach(() => {
	state = new HindsightSessionState({
		sessionId: "presentation-session",
		client: new HindsightApi({ baseUrl: "http://localhost:8888" }),
		bankId: "test-bank",
		config: { ...loadHindsightConfig(Settings.isolated()), scoping: "global", globalScope: false },
		session: {
			sessionId: "presentation-session",
			sessionManager: { getEntries: () => [] } as never,
			emitNotice: () => {},
			getHindsightSessionState: () => state,
		} as never,
		banksSet: new Set(),
		lastRetainedTurn: 0,
		hasRecalledForFirstTurn: false,
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	state?.dispose();
	state = undefined;
});

/** Mounted in a bash run: the card a `search_mental_models` command shows inside `bash`. */
function mountedCard(input: {
	args: Record<string, unknown>;
	output?: string;
	exitCode: number;
	inner: unknown;
}): DrawnCard {
	const content = input.output ? [{ type: "text" as const, text: input.output }] : [];
	const result: { content: typeof content; details: BashToolDetails; isError?: boolean } = {
		content,
		details: {
			toolCommands: [
				{
					tool: "search_mental_models",
					mode: "execute",
					exitCode: input.exitCode,
					args: input.args,
					inner: input.inner,
				},
			],
		},
	};
	return card({ name: "bash", args: { command: "search_mental_models --query x" }, result });
}

describe("search_mental_models presentation", () => {
	it("returns server names, ids and snippets as sanitized text with one heading per model", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(() =>
				Response.json({
					results: [{ id: HOSTILE_ID, name: HOSTILE_NAME, snippet: HOSTILE_SNIPPET, score: 0.9 }],
					total: 1,
				}),
			),
		);
		const found = await searchTool().execute("call", { query: "bun" });
		const text = textOf(found);
		// Newlines separate lines; every other control character is gone.
		expect(text.replace(/\n/g, "")).not.toMatch(CONTROL);
		expect(text).toContain("Preferences");
		expect(text).toContain("Prefers Bun");
		expect(text).toContain("Second line");
		// The id's embedded newline must not forge a second entry.
		expect(text.split("\n").filter(line => /^\d+\. \[/.test(line))).toHaveLength(1);
		expect(found.details).toEqual({ count: 1 });
	});

	it("draws hostile results as plain text at top level and inside a mounted bash run", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(() =>
				Response.json({
					results: [{ id: HOSTILE_ID, name: HOSTILE_NAME, snippet: HOSTILE_SNIPPET, score: 0.9 }],
					total: 1,
				}),
			),
		);
		const found = await searchTool().execute("call", { query: HOSTILE_QUERY });
		const args = { query: HOSTILE_QUERY };

		const topLevel = card({ name: "search_mental_models", args, result: found });
		const mounted = mountedCard({ args, output: textOf(found), exitCode: 0, inner: found.details });
		for (const drawn of [topLevel, mounted]) {
			for (const output of [drawn.rows, drawn.native]) expectNoHostileOutput(output);
			expect(Bun.stripANSI(drawn.rows)).toContain("1 found");
		}
		expect(Bun.stripANSI(topLevel.rows)).toContain("Preferences");
	});

	it("sanitizes hostile text that reaches the presenter unsanitized (older results, other mounts)", () => {
		const hostile = {
			content: [
				{
					type: "text",
					text: `Found 1 mental model:\n\n1. [0.90] ${HOSTILE_NAME} (${HOSTILE_ID})\n${HOSTILE_SNIPPET}`,
				},
			],
			details: { count: 1 },
		};
		const args = { query: HOSTILE_QUERY };
		const topLevel = card({ name: "search_mental_models", args, result: hostile });
		// The bash card's own shell output is raw by design; the nested card must still draw plain rows.
		const mounted = mountedCard({ args, output: hostile.content[0]!.text, exitCode: 0, inner: hostile.details });
		expectNoHostileOutput(topLevel.rows);
		expectNoHostileOutput(topLevel.native);
		expectNoHostileOutput(mounted.rows);
		expect(Bun.stripANSI(topLevel.rows)).toContain("Preferences");
	});

	it("draws a backend error with hostile detail as sanitized text at top level and mounted", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(() =>
				Response.json({ detail: `boom${CLEAR_SCREEN}${HYPERLINK}\r${BACKGROUND}bang` }, { status: 500 }),
			),
		);
		const failure = await searchTool()
			.execute("call", { query: "x" })
			.then(
				() => undefined,
				(error: unknown) => error as Error,
			);
		expect(failure).toBeInstanceOf(Error);
		const message = failure!.message;
		expectNoHostileOutput(message);
		expect(message).toContain("boom");
		expect(message).toContain("bang");
		const args = { query: HOSTILE_QUERY };

		const topLevel = card({
			name: "search_mental_models",
			args,
			result: { content: [{ type: "text", text: message }], isError: true },
		});
		const mounted = mountedCard({ args, output: message, exitCode: 1, inner: undefined });
		for (const drawn of [topLevel, mounted]) {
			for (const output of [drawn.rows, drawn.native]) expectNoHostileOutput(output);
			const plain = Bun.stripANSI(drawn.rows);
			expect(plain).toContain("boom");
			expect(plain).toContain("bang");
		}

		// An error that reaches the presenter unsanitized is still drawn as plain text.
		const raw = `search failed: boom${CLEAR_SCREEN}${HYPERLINK}\r${BACKGROUND}bang`;
		const unsanitized = card({
			name: "search_mental_models",
			args,
			result: { content: [{ type: "text", text: raw }], isError: true },
		});
		for (const output of [unsanitized.rows, unsanitized.native]) expectNoHostileOutput(output);
		expect(Bun.stripANSI(unsanitized.rows)).toContain("boom");
		expect(Bun.stripANSI(mountedCard({ args, output: raw, exitCode: 1, inner: undefined }).rows)).toContain("boom");
		expectNoHostileOutput(mountedCard({ args, output: raw, exitCode: 1, inner: undefined }).rows);
	});

	it("shows an empty search as no matches, not as an error", () => {
		const result = { content: [{ type: "text", text: "No mental models matched." }], details: { count: 0 } };
		const topLevel = card({ name: "search_mental_models", args: { query: "none" }, result });
		const mounted = mountedCard({
			args: { query: "none" },
			output: result.content[0]!.text,
			exitCode: 0,
			inner: result.details,
		});
		for (const drawn of [topLevel, mounted]) {
			expect(Bun.stripANSI(drawn.rows)).toContain("no matches");
		}
	});
});
